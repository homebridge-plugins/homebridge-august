/* Copyright(C) 2021-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * Platform.HAP.ts: homebridge-august.
 */
import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory } from 'homebridge'

import type { AugustPlatformConfig, credentials, device, devicesConfig, options } from './settings.js'

import { readFileSync, writeFileSync } from 'node:fs'

import August from 'august-yale'

import { BACKOFF_SCHEDULE_MS, ConnectivityManager } from './connectivity-manager.js'
import { LockMechanism } from './devices/lock.js'
import { redactConfig, toLogText } from './redact.js'
import { MAX_REFUSED_WAIT_MS, MAX_TIMER_MS, PLATFORM_NAME, PLUGIN_NAME } from './settings.js'

/**
 * HomebridgePlatform
 * This class is the main constructor for your plugin, this is where you should
 * parse the user config and discover/register accessories with Homebridge.
 */
export class AugustPlatform implements DynamicPlatformPlugin {
  public accessories: PlatformAccessory[]
  public readonly api: API
  public readonly log: Logging
  public config!: AugustPlatformConfig

  platformConfig!: AugustPlatformConfig
  platformLogging!: options['logging']
  platformRefreshRate!: options['refreshRate']
  platformPushRate!: options['pushRate']
  platformUpdateRate!: options['updateRate']
  registeringDevice!: boolean
  version!: string

  // Set by discoverDevices() when a lock list actually came back from August
  protected discoveryReturnedDevices = false

  // When each lock was last polled, so a per-lock refresh rate can be honoured
  private readonly lastPolledAt = new Map<string, number>()

  // Locks that August refused to give the state of: how often in a row, and when to ask again
  private readonly refusedPolls = new Map<string, { count: number, waitUntil: number }>()

  // August API
  //
  // augustConfig is the current August client. The ConnectivityManager
  // owns the lifecycle and pushes new clients into this field via its
  // onClientChanged callback (set up in augustCredentials()), so existing
  // call sites that read this field directly continue to work. New code
  // should prefer this.connectivity.execute() so failures are classified
  // and the connectivity state machine stays in sync.
  augustConfig?: August

  // Connectivity is the single source of truth for the August client,
  // network health, and retry/backoff. Initialized lazily in
  // augustCredentials() — undefined until first use.
  connectivity?: ConnectivityManager

  // Track LockMechanism instances by lockId so they can be properly torn
  // down when the accessory is unregistered (releases PubNub subscriptions).
  private readonly lockMechanisms = new Map<string, LockMechanism>()

  // Platform-level poll timer. Replaces the per-lock rxjs intervals that
  // used to live on each LockMechanism. Iterating serially across all
  // registered locks means one timeout per cycle on a bad network rather
  // than N (one per lock) — and short-circuiting on the first failure
  // avoids hammering the API while it's clearly unreachable.
  private pollTimer?: ReturnType<typeof setTimeout>

  // Waiting to look for the locks again, after August could not be reached
  private discoveryRetryTimer?: ReturnType<typeof setTimeout>
  private discoveryRetries = 0
  private lastDiscoveryError?: string
  // Set once the first try to set up the locks is over, whether it worked or not
  private setupTried = false
  protected isShutDown = false

  // Cached normalized credentials for performance
  private normalizedCredentialsCache?: credentials

  constructor(
    log: Logging,
    config: AugustPlatformConfig,
    api: API,
  ) {
    // Initialize
    this.accessories = []
    this.api = api
    this.log = log

    // only load if configured
    if (!config) {
      return
    }

    // Plugin options into our config variables.
    this.config = {
      platform: 'August',
      name: config.name,
      credentials: config.credentials as credentials,
      options: config.options as object,
    }

    // Plugin Configuration
    this.getPlatformLogSettings()
    this.getPlatformRateSettings()
    this.getPlatformConfigSettings()
    this.getVersion()

    // Finish initializing the platform
    this.debugLog(`Finished initializing platform: ${config.name}`)

    // When this event is fired it means Homebridge has restored all cached accessories from disk.
    // Dynamic Platform plugins should only register new accessories after this event was fired,
    // in order to ensure they weren't added to homebridge already. This event can also be used
    // to start discovery of new accessories.
    // Stop the poll loop, the connectivity heartbeat and every lock's PubNub
    // subscription on the way out. ConnectivityManager has always had a
    // shutdown() for this and nothing ever called it, so its heartbeat and probe
    // timers kept running while the bridge was tearing down.
    this.api.on('shutdown', () => this.shutdownPlatform())

    this.api.on('didFinishLaunching', async () => {
      await this.debugLog('Executed didFinishLaunching callback')

      // Without an account there is nothing to connect to
      try {
        this.verifyConfig()
        await this.debugLog('Config OK')
      } catch (e: any) {
        await this.errorLog(`${e.message ?? e}. Add your August account in the plugin settings and restart Homebridge.`)
        await this.setupEnded()
        return
      }

      // run the method to discover / register your devices as accessories

      if (this.config.credentials?.isValidated === false || this.config.credentials?.isValidated === undefined) {
        await this.debugWarnLog(`Config Credentials: ${JSON.stringify(redactConfig(this.config.credentials))}`)
        try {
          await this.validated()
        } catch (e: any) {
          this.errorLog(`Validate: ${e.message ?? e}`)
        }
      } else {
        await this.debugWarnLog(`Config Credentials: ${JSON.stringify(redactConfig(this.config.credentials))}`)
        await this.startDevices('Validated')
      }
      await this.setupEnded()
    })
  }

  /**
   * This function is invoked when homebridge restores cached accessories from disk at startup.
   * It should be used to setup event handlers for characteristics and update respective values.
   */
  async configureAccessory(accessory: PlatformAccessory): Promise<void> {
    await this.debugLog(`Loading accessory from cache: ${accessory.displayName}`)

    this.guardRestoredAccessory(accessory)

    // add the restored accessory to the accessories cache so we can track if it has already been registered
    this.accessories.push(accessory)
  }

  /**
   * The first try to set up the locks is over, whether it worked or not. A saved
   * lock that was not set up is from here on one that the plugin knows nothing about.
   */
  protected async setupEnded(): Promise<void> {
    this.setupTried = true
  }

  /**
   * Handlers for a restored lock, until LockMechanism replaces them with its own.
   * Without any, HomeKit accepts a lock command that nothing sends to the lock,
   * and shows the last known state as if it were current. That state is only
   * given out while the locks are being set up. A lock that still has these
   * handlers after that is one that the plugin knows nothing about.
   */
  protected guardRestoredAccessory(accessory: PlatformAccessory): void {
    const { Characteristic, HapStatusError, HAPStatus, Service } = this.api.hap
    const noResponse = () => new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    const lock = accessory.getService(Service.LockMechanism)
    const states = [
      lock?.getCharacteristic(Characteristic.LockCurrentState),
      lock?.getCharacteristic(Characteristic.LockTargetState),
      accessory.getService(Service.ContactSensor)?.getCharacteristic(Characteristic.ContactSensorState),
    ]
    for (const state of states) {
      state?.onGet(() => {
        if (this.setupTried) {
          throw noResponse()
        }
        return state.value
      })
    }
    lock?.getCharacteristic(Characteristic.LockTargetState).onSet(() => {
      throw noResponse()
    })
  }

  /**
   * Find the locks and start to poll them. When August cannot be reached, for
   * example because Homebridge started before the internet was back, try again
   * with growing waits.
   */
  private async startDevices(step: string): Promise<void> {
    try {
      await this.discoverDevices()
      this.discoveryRetries = 0
      this.lastDiscoveryError = undefined
      if (!this.isShutDown) {
        this.startPolling()
      }
    } catch (e: any) {
      const message = `${step}, Discover Devices: ${e.message ?? e}`
      if (this.isShutDown || !this.canRetryDiscovery(e)) {
        await this.errorLog(message)
        return
      }

      const wait = BACKOFF_SCHEDULE_MS[Math.min(this.discoveryRetries++, BACKOFF_SCHEDULE_MS.length - 1)]
      clearTimeout(this.discoveryRetryTimer)
      this.discoveryRetryTimer = setTimeout(() => void this.startDevices(step), wait)

      // The same error again only goes to the debug log, an outage can be long
      const text = `${message}. Trying again in ${wait / 1000} seconds.`
      if (message === this.lastDiscoveryError) {
        await this.debugLog(text)
      } else {
        this.lastDiscoveryError = message
        await this.errorLog(text)
      }
    }
  }

  /**
   * Only a failed request for the list of locks is tried again:
   * - once there is a list, some locks can be set up already
   * - after a 401 the account needs a new code, and each try would send one
   * - any other 4xx is a refusal, like a wrong password, that a retry repeats
   */
  private canRetryDiscovery(e: any): boolean {
    if (this.discoveryReturnedDevices || !this.config.credentials?.isValidated) {
      return false
    }
    const statusCode = e?.cause?.statusCode ?? 0
    return statusCode < 400 || statusCode >= 500 || statusCode === 408 || statusCode === 429
  }

  /**
   * Verify the config passed to the plugin is valid
   */
  verifyConfig(): void {
    if (!this.config.credentials) {
      throw new Error('Missing Credentials')
    } else {
      if (!this.config.credentials.augustId) {
        throw new Error('Missing August ID (E-mail/Phone Number)')
      }
      if (!this.config.credentials.password) {
        throw new Error('Missing August Password')
      }
    }
  }

  /**
   * This method looks to see if session is already Validate, if not then sends a validateCode and saves the installId.
   * After validateCode is saved to the config user must restart homebridge
   * this process then looks to see if session is already validated and if the validateCode in config;
   * if isValidated is false then it will validate iwth the validateCode and save isValidated as true in the config.json file
   * will also make the validateCode undefined
   */
  async validated() {
    if (!this.config.credentials?.installId) {
      this.config.credentials!.installId = this.api.hap.uuid.generate(`${this.config.credentials?.augustId}`)
    }
    await this.augustCredentials()
    if (!this.config.credentials?.isValidated && this.config.credentials?.validateCode) {
      const validateCode = this.config.credentials?.validateCode
      const normalizedCredentials = await this.normalizeCredentialsForApi(this.config.credentials!)
      const isValidated = await August.validate(normalizedCredentials, validateCode)
      // If validated successfully, set flag for future use, and you can now use the API
      this.config.credentials.isValidated = isValidated
      // Clear the cache since credentials have been updated
      this.clearNormalizedCredentialsCache()
      // load in the current config
      const { pluginConfig, currentConfig } = await this.pluginConfig()

      pluginConfig.credentials.isValidated = this.config.credentials?.isValidated
      if (this.config.credentials.isValidated) {
        pluginConfig.credentials.validateCode = undefined
      }

      await this.debugWarnLog(`isValidated: ${pluginConfig.credentials.isValidated}`)
      await this.debugWarnLog(`validateCode: ${pluginConfig.credentials.validateCode
        ? 'kept'
        : 'removed'}`)

      // save the config, ensuring we maintain pretty json
      writeFileSync(this.api.user.configPath(), JSON.stringify(currentConfig, null, 4))
      if (!isValidated) {
        this.debugErrorLog('Validate Code is Invalid, Please Check Your Code and Restart Homebridge.')
      } else {
        await this.startDevices('Validate')
        await this.debugWarnLog(`isValidated: ${this.config.credentials?.isValidated}`)
      }
    } else {
      // load in the current config
      const { pluginConfig, currentConfig } = await this.pluginConfig()
      // set the refresh token
      pluginConfig.credentials.installId = this.config.credentials?.installId
      // Clear the cache since credentials have been updated
      this.clearNormalizedCredentialsCache()

      await this.debugWarnLog(`installId: ${pluginConfig.credentials.installId
        ? 'set'
        : 'not set'}`)
      // save the config, ensuring we maintain pretty json
      writeFileSync(this.api.user.configPath(), JSON.stringify(currentConfig, null, 4))

      // A 6-digit code will be sent to your email or phone (depending on what you used for your augustId).
      // Need some way to get this code from the user.
      const normalizedCredentials = await this.normalizeCredentialsForApi(this.config.credentials!)
      try {
        await August.authorize(normalizedCredentials)
        await this.warnLog('A verification code has been requested and should arrive by email or text shortly. Input the code into the validateCode config and restart Homebridge.')
      } catch (e: any) {
        await this.errorLog(`Failed to request a verification code: ${e.message ?? e}. No code is on its way — resolve the error above and restart Homebridge to try again.`)
      }
    }
  }

  async augustCredentials() {
    if (!this.config.credentials) {
      throw new Error('Missing Credentials')
    } else if (this.augustConfig) {
      await this.debugLog('August API instance already initialized, skipping')
    } else {
      // The ConnectivityManager owns the August client and rebuilds it
      // automatically on auth failures and after probe-confirmed network
      // recovery. We hand it a credentials factory rather than a one-shot
      // value so rebuilds always pick up the latest normalized credentials,
      // and a callback so the platform's public augustConfig field stays
      // in sync with the manager's internal client.
      if (!this.connectivity) {
        this.connectivity = new ConnectivityManager(
          this.log,
          () => this.normalizeCredentialsForApi(this.config.credentials!),
          (client) => { this.augustConfig = client },
        )
        this.connectivity.onStateChange((next, prev) => {
          if (next === 'offline' || prev === 'offline') {
            void this.connectionChanged(next === 'offline')
          }
        })
      }
      await this.connectivity.init()
      await this.debugLog(`August Credentials: ${toLogText(this.augustConfig)}`)
    }
  }

  /**
   * August can no longer be reached, or it can be again. One failed request is
   * not enough for this, see ConnectivityManager. The Matter platform overrides it.
   */
  protected async connectionChanged(offline: boolean): Promise<void> {
    for (const lock of this.lockMechanisms.values()) {
      await lock.connectionChanged(offline)
    }
  }

  /**
   * Normalize credentials for August API compatibility
   * Handle country code variations that may cause 403 errors
   * Maps regional country codes to supported API endpoints
   */
  private async normalizeCredentialsForApi(credentials: credentials): Promise<credentials> {
    if (!credentials) {
      throw new Error('Credentials cannot be null or undefined')
    }

    const normalizedCredentials = { ...credentials }

    // Country code normalization mapping for API compatibility
    // Some regions don't have dedicated August API endpoints and need to use US servers
    const countryCodeMapping: Record<string, string> = {
      CA: 'US', // Canada -> United States (North American region)
      MX: 'US', // Mexico -> United States (North American region)
    }

    const originalCountryCode = credentials.countryCode?.toUpperCase()
    const normalizedCountryCode = originalCountryCode ? countryCodeMapping[originalCountryCode] : undefined

    // Check if user has disabled normalization via config
    const normalizationDisabled = this.config.options?.disableCountryCodeNormalization === true

    if (originalCountryCode && normalizedCountryCode && !normalizationDisabled) {
      await this.debugWarnLog(`Country code normalization: ${originalCountryCode} -> ${normalizedCountryCode} for API compatibility. `
        + 'To disable this behavior, set \'disableCountryCodeNormalization: true\' in options.')
      normalizedCredentials.countryCode = normalizedCountryCode
    } else if (originalCountryCode && normalizedCountryCode && normalizationDisabled) {
      await this.debugLog(`Country code normalization disabled by config. Using original country code: ${originalCountryCode}`)
    } else if (originalCountryCode && !normalizedCountryCode) {
      await this.debugLog(`Country code ${originalCountryCode} does not require normalization.`)
    }

    return normalizedCredentials
  }

  /**
   * Clear the normalized credentials cache
   * Should be called when credentials are updated
   */
  clearNormalizedCredentialsCache(): void {
    this.normalizedCredentialsCache = undefined
    this.debugLog('Cleared normalized credentials cache')
  }

  /**
   * Public method to get normalized credentials for use by device classes
   * Uses caching to avoid repeated normalization of the same credentials
   */
  async getNormalizedCredentials(): Promise<credentials> {
    if (!this.config.credentials) {
      throw new Error('Missing Credentials')
    }

    // Return cached credentials if available and credentials haven't changed
    if (this.normalizedCredentialsCache) {
      // Simple check to see if the original credentials have changed
      const currentCredsHash = JSON.stringify(this.config.credentials)
      const cachedCredsHash = JSON.stringify({ ...this.normalizedCredentialsCache, countryCode: this.config.credentials.countryCode })

      if (currentCredsHash === cachedCredsHash
        || (this.normalizedCredentialsCache.augustId === this.config.credentials.augustId
          && this.normalizedCredentialsCache.password === this.config.credentials.password
          && this.normalizedCredentialsCache.installId === this.config.credentials.installId)) {
        await this.debugLog('Using cached normalized credentials')
        return this.normalizedCredentialsCache
      }
    }

    // Generate new normalized credentials and cache them
    this.normalizedCredentialsCache = await this.normalizeCredentialsForApi(this.config.credentials)
    await this.debugLog('Generated and cached new normalized credentials')
    return this.normalizedCredentialsCache
  }

  /**
   * Start the platform-level poll cycle. Iterates registered locks
   * SERIALLY (not in parallel) and short-circuits on the first failure.
   *
   * Why serial:
   *   - One outstanding request at a time on a healthy network is cheap
   *     enough (most cycles complete in <1s for a handful of locks) and
   *     avoids racing the August API.
   *   - On a failing network, a parallel cycle would produce N timeouts
   *     ~simultaneously, which is exactly the log-spam pattern the
   *     ConnectivityManager exists to prevent. Serial means one timeout,
   *     classified once, and the rest of the cycle aborts.
   *
   * Why short-circuit on first failure:
   *   - If the first call fails with a network error, the manager has
   *     already entered 'degraded' state and scheduled a probe. The
   *     remaining N-1 calls would all hit the same dead network and
   *     produce identical errors. Aborting the cycle is the correct
   *     thing to do.
   *
   * Why skip when offline:
   *   - The manager's state machine is already managing recovery via
   *     scheduled probes. Polling on top of that just wastes API calls
   *     and risks rate limiting.
   */
  startPolling(): void {
    // Clamped in seconds, so the `refreshSeconds * 1000` below stays inside what
    // a Node timer can hold. Past the limit a timer does not throw - it quietly
    // drops to 1 ms, turning a slow poll into a flood of calls at the August API,
    // which is exactly what gets an account rate limited.
    const refreshSeconds = Math.min(this.platformRefreshRate ?? 30, MAX_TIMER_MS / 1000)
    if (refreshSeconds === 0) {
      this.debugLog('Polling disabled (platformRefreshRate = 0)')
      return
    }
    if (this.pollTimer) {
      // Idempotent: if discovery re-runs (e.g. after re-auth), don't
      // stack timers.
      this.debugLog('Polling already started — not restarting')
      return
    }

    const tick = async () => {
      try {
        if (!this.connectivity || this.connectivity.getState() === 'offline') {
          // Skip this cycle. The manager's probe will signal recovery.
          return
        }
        const now = Date.now()
        for (const lock of this.lockMechanisms.values()) {
          // Skip locks currently mid-push so we don't race the user's
          // explicit lock/unlock command with a stale poll result.
          if ((lock as any).lockUpdateInProgress) {
            continue
          }
          const lockId = (lock as any).device?.lockId
          if (!lockId) {
            continue
          }

          // Honour the lock's own refresh rate. It is offered per lock in the
          // settings, but this loop used to poll every lock at the platform rate
          // regardless - so setting a slower rate on one lock, or 0 to stop
          // polling a flaky one altogether, made no difference at all.
          const lockRefreshRate = (lock as any).deviceRefreshRate ?? refreshSeconds
          if (lockRefreshRate === 0) {
            continue
          }
          if (now - (this.lastPolledAt.get(lockId) ?? 0) < lockRefreshRate * 1000) {
            continue
          }
          if (now < (this.refusedPolls.get(lockId)?.waitUntil ?? 0)) {
            continue
          }
          this.lastPolledAt.set(lockId, now)

          // An error of one lock must not keep the locks after it from being polled
          const lockName = (lock as any).accessory?.displayName ?? lockId
          let details: unknown
          try {
            details = await this.connectivity.execute(
              `poll ${lockId}`,
              client => client.details(lockId),
            )
            this.refusedPolls.delete(lockId)
          } catch (e: any) {
            lock.refreshFailed()
            const count = (this.refusedPolls.get(lockId)?.count ?? 0) + 1
            const refreshMs = lockRefreshRate * 1000
            const wait = Math.min(refreshMs * 2 ** count, Math.max(refreshMs, MAX_REFUSED_WAIT_MS))
            this.refusedPolls.set(lockId, { count, waitUntil: Date.now() + wait })
            await this.warnLog(`Polling failed for ${lockName}: ${e?.message ?? e}. Trying again in ${wait / 1000} seconds.`)
            continue
          }
          if (details === undefined) {
            // execute() returned undefined because the call failed (or
            // the manager went offline between iterations). The state
            // machine has the situation; don't keep iterating.
            lock.refreshFailed()
            break
          }
          try {
            await lock.applyRefresh(details as any)
          } catch (e: any) {
            lock.refreshFailed()
            await this.errorLog(`Could not use the answer of August for ${lockName}: ${e?.message ?? e}`)
          }
        }
      } catch (e: any) {
        // Belt-and-suspenders. execute() should never throw for
        // network errors, but if anything leaks through we want the
        // poll loop to stay alive.
        await this.errorLog(`Polling tick failed: ${e?.message ?? e}`)
      } finally {
        this.pollTimer = setTimeout(tick, refreshSeconds * 1000)
      }
    }

    this.infoLog(`Starting platform poll loop (refreshRate=${refreshSeconds}s)`)
    this.pollTimer = setTimeout(tick, refreshSeconds * 1000)
  }

  /** Stop the platform poll cycle. Called from shutdown paths. */
  stopPolling(): void {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = undefined
    }
  }

  async pluginConfig() {
    const currentConfig = JSON.parse(readFileSync(this.api.user.configPath(), 'utf8'))
    // check the platforms section is an array before we do array things on it
    if (!Array.isArray(currentConfig.platforms)) {
      throw new TypeError('Cannot find platforms array in config')
    }
    // find this plugins current config
    const pluginConfig = currentConfig.platforms.find((x: { platform: string }) => x.platform === PLATFORM_NAME)
    if (!pluginConfig) {
      throw new Error(`Cannot find config for ${PLATFORM_NAME} in platforms array`)
    }
    // check the .credentials is an object before doing object things with it
    // Note: typeof null === 'object' is true, so we need to explicitly check for null and undefined
    if (typeof pluginConfig.credentials !== 'object' || pluginConfig.credentials === null) {
      // Initialize credentials as an empty object if it doesn't exist or is null
      pluginConfig.credentials = {}
    }
    return { pluginConfig, currentConfig }
  }

  /**
   * This method is used to discover the your location and devices.
   */
  async discoverDevices() {
    // Whether this pass actually got a lock list back. The Matter platform uses
    // it to decide if it is safe to sweep cached accessories: a run that fell
    // into the re-authentication path returns normally having discovered
    // nothing, and that must not be read as "the account has no locks".
    this.discoveryReturnedDevices = false

    // August Locks
    try {
      // Ensure the August API instance is initialized before processing
      // devices. augustCredentials() is idempotent — safe to call if
      // already initialized (e.g. from the validated() path).
      await this.augustCredentials()

      const normalizedCredentials = await this.normalizeCredentialsForApi(this.config.credentials!)
      const devices = await August.details(normalizedCredentials, '')

      let deviceLists: any[]
      if (devices.length > 1) {
        deviceLists = devices
        await this.infoLog(`Total August Locks Found: ${deviceLists.length}`)
      } else {
        deviceLists = [devices]
        await this.infoLog(`Total August Locks Found: ${deviceLists.length}`)
      }

      // Filter out excluded lock IDs before processing
      const excludeLockIds = this.config.options?.excludeLockIds ?? []
      if (excludeLockIds.length > 0) {
        const normalizedExcludeIds = excludeLockIds.map(id => id.toUpperCase().replace(/[^A-Z0-9]+/g, ''))
        const beforeCount = deviceLists.length
        deviceLists = deviceLists.filter((device: any) => {
          const normalizedLockId = (device.lockId ?? device.LockId ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '')
          return !normalizedExcludeIds.includes(normalizedLockId)
        })
        const excludedCount = beforeCount - deviceLists.length
        if (excludedCount > 0) {
          await this.infoLog(`Excluded ${excludedCount} lock(s) via excludeLockIds config.`)
        }
        // Unregister cached accessories for excluded lock IDs
        for (const excludedId of excludeLockIds) {
          const uuid = this.api.hap.uuid.generate(excludedId)
          const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid)
          if (existingAccessory) {
            this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [existingAccessory])
            this.tearDownLockMechanism(excludedId)
            this.accessories = this.accessories.filter(accessory => accessory.UUID !== uuid)
            await this.warnLog(`Removing excluded accessory from cache: ${existingAccessory.displayName} (${excludedId})`)
          }
        }
      }

      this.discoveryReturnedDevices = deviceLists.length > 0

      if (!this.config.options?.devices) {
        await this.debugWarnLog(`August Platform Config Not Set: ${JSON.stringify(this.config.options?.devices)}`)
        const devices = deviceLists.map((v: any) => v)
        for (const device of devices) {
          if (device.configDeviceName) {
            device.deviceName = device.configDeviceName
          }
          await this.debugLog(`August Devices: ${toLogText(device)}`)
          await this.Lock(device)
        }
      } else if (this.config.options.devices) {
        await this.debugWarnLog(`August Platform Config Set: ${JSON.stringify(this.config.options?.devices)}`)
        const deviceConfigs = this.config.options?.devices

        const mergeBylockId = (a1: { lockId: string }[], a2: any[]) =>
          a1.map((itm: { lockId: string }) => ({
            ...a2.find(
              (item: { lockId: string }) =>
                item.lockId.toUpperCase().replace(/[^A-Z0-9]+/g, '') === itm.lockId.toUpperCase().replace(/[^A-Z0-9]+/g, '') && item,
            ),
            ...itm,
          }))
        const devices = mergeBylockId(deviceLists, deviceConfigs)
        await this.debugLog(`August Lock(s): ${toLogText(devices)}`)
        for (const device of devices) {
          if (device.configDeviceName) {
            device.deviceName = device.configDeviceName
          }
          await this.debugLog(`device: ${toLogText(device)}`)
          await this.Lock(device)
        }
      } else {
        await this.errorLog('August ID & Password Supplied, Issue with Auth.')
      }
    } catch (error: any) {
      // Handle 401 authentication errors specifically
      const errorMessage = error.message || String(error)
      if (errorMessage.includes('401') || errorMessage.toLowerCase().includes('unauthorized')) {
        await this.warnLog('Authentication session has expired or is invalid. Attempting re-authentication...')

        // Reset validation status to force re-authentication
        this.config.credentials!.isValidated = false

        // Update the config file to reflect the change
        try {
          const { pluginConfig, currentConfig } = await this.pluginConfig()
          pluginConfig.credentials.isValidated = false
          writeFileSync(this.api.user.configPath(), JSON.stringify(currentConfig, null, 4))
          await this.debugLog('Updated config file with isValidated: false to trigger re-authentication')
        } catch (configError: any) {
          await this.errorLog(`Failed to update config file: ${configError.message ?? configError}`)
        }

        // Attempt re-authentication
        try {
          await this.warnLog('Initiating re-authentication process. Please check for verification code if prompted.')
          await this.validated()
          // validated() will call discoverDevices() again if successful
        } catch (authError: any) {
          throw new Error(`Re-authentication failed: ${authError.message ?? authError}. Please check your credentials and try restarting Homebridge.`)
        }
      } else {
        // Re-throw other errors with more context
        throw new Error(`Failed to discover devices: ${errorMessage}`, { cause: error })
      }
    }
  }

  protected async Lock(device: device & devicesConfig) {
    const uuid = this.api.hap.uuid.generate(device.lockId)
    // see if an accessory with the same uuid has already been registered and restored from
    // the cached devices we stored in the `configureAccessory` method above
    const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid)

    if (existingAccessory) {
      // the accessory already exists
      if (await this.registerDevice(device)) {
        await this.infoLog(`Restoring existing accessory from cache: ${device.LockName}, Lock ID: ${device.lockId}`)

        // if you need to update the accessory.context then you should run `api.updatePlatformAccessories`. eg.:
        existingAccessory.context.device = device
        existingAccessory.displayName = device.configLockName
          ? await this.validateAndCleanDisplayName(device.configLockName, 'configLockName', device.configLockName)
          : await this.validateAndCleanDisplayName(device.LockName, 'LockName', device.LockName)
        existingAccessory.context.currentFirmwareVersion = device.currentFirmwareVersion
        existingAccessory.context.model = device.skuNumber
        existingAccessory.context.serialnumber = device.SerialNumber
        existingAccessory.context.lockId = device.lockId
        this.api.updatePlatformAccessories([existingAccessory])
        // create the accessory handler for the restored accessory
        // this is imported from `platformAccessory.ts`
        this.lockMechanisms.set(device.lockId, new LockMechanism(this, existingAccessory, device))
        await this.debugLog(`Lock: ${device.LockName} (${device.lockId}) uuid: ${existingAccessory.UUID}`)
      } else {
        await this.unregisterPlatformAccessories(existingAccessory, device)
      }
    } else if (await this.registerDevice(device)) {
      // create a new accessory

      const accessory = new this.api.platformAccessory(device.configLockName ?? device.LockName, uuid)

      // store a copy of the device object in the `accessory.context`
      // the `context` property can be used to store any data about the accessory you may need
      accessory.context.device = device
      accessory.displayName = device.configLockName
        ? await this.validateAndCleanDisplayName(device.configLockName, 'configLockName', device.configLockName)
        : await this.validateAndCleanDisplayName(device.LockName, 'LockName', device.LockName)
      accessory.context.currentFirmwareVersion = device.currentFirmwareVersion
      accessory.context.model = device.skuNumber
      accessory.context.serialnumber = device.SerialNumber
      accessory.context.lockId = device.lockId
      // the accessory does not yet exist, so we need to create it
      if (!device.external) {
        await this.infoLog(`Adding new accessory: ${device.LockName}, Lock ID: ${device.lockId}`)
      }
      // create the accessory handler for the newly create accessory
      // this is imported from `platformAccessory.ts`
      this.lockMechanisms.set(device.lockId, new LockMechanism(this, accessory, device))
      await this.debugLog(`Lock: ${device.LockName} (${device.lockId}) uuid:  ${accessory.UUID}`)

      // link the accessory to your platform
      await this.externalOrPlatform(device, accessory)
      this.accessories.push(accessory)
    } else {
      await this.debugErrorLog(`Unable to Register: ${device.LockName}, Lock ID: ${device.lockId} Check Config to see if is being Hidden.`)
    }
  }

  async registerDevice(device: device & devicesConfig) {
    if (!device.hide_device && !device.homeKitEnabled) {
      this.registeringDevice = true
      await this.debugLog(`Device: ${device.LockName} Enabled`)
    } else if (device.homeKitEnabled && device.overrideHomeKitEnabled) {
      this.registeringDevice = true
      await this.debugWarnLog(`Device: ${device.LockName} HomeKit Enabled: ${device.homeKitEnabled}, `
        + `Override HomeKit Enabled: ${device.overrideHomeKitEnabled}`)
    } else if (device.homeKitEnabled && !device.overrideHomeKitEnabled) {
      this.registeringDevice = false
      await this.debugErrorLog(`Device: ${device.LockName} HomeKit Enabled: `
        + `${device.homeKitEnabled}, device will not be registered. To enable, set overrideHomeKitEnabled to true.`)
    } else {
      this.registeringDevice = false
      await this.debugLog(`Device: ${device.LockName} is Hidden.`)
    }
    return this.registeringDevice
  }

  public async externalOrPlatform(device: device & devicesConfig, accessory: PlatformAccessory) {
    if (device.external) {
      await this.infoLog(`${accessory.displayName} External Accessory Mode: ${device.external}`)
      await this.externalAccessory(accessory)
    } else {
      await this.debugLog(`${accessory.displayName} External Accessory Mode: ${device.external}`)
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
    }
  }

  public async externalAccessory(accessory: PlatformAccessory) {
    this.api.publishExternalAccessories(PLUGIN_NAME, [accessory])
  }

  public async unregisterPlatformAccessories(existingAccessory: PlatformAccessory, device: device & devicesConfig) {
    // remove platform accessories when no longer present
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [existingAccessory])
    this.tearDownLockMechanism(device.lockId)
    await this.warnLog(`Removing existing accessory from cache: ${device.LockName}`)
  }

  /**
   * Tear down the LockMechanism for a given lockId, releasing its PubNub
   * subscription. Called when an accessory is unregistered (either via
   * explicit removal or excludeLockIds config).
   */
  /** Stop everything this platform started. The Matter platform extends this. */
  protected shutdownPlatform(): void {
    this.isShutDown = true
    clearTimeout(this.discoveryRetryTimer)
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = undefined
    }
    this.connectivity?.shutdown()
    for (const lockId of [
      ...this.lockMechanisms.keys(),
    ]) {
      this.tearDownLockMechanism(lockId)
    }
  }

  private tearDownLockMechanism(lockId: string): void {
    const lockMechanism = this.lockMechanisms.get(lockId)
    if (lockMechanism) {
      lockMechanism.tearDownPubNubSubscription()
      this.lockMechanisms.delete(lockId)
      this.refusedPolls.delete(lockId)
    }
  }

  async getPlatformLogSettings() {
    // `debugMode` was worked out here by looking for `-D` in the plugin's own
    // process arguments. That is right in the main Homebridge process and wrong
    // in a child bridge, which only receives `-D` when that bridge has its own
    // debug setting turned on - so with debug enabled globally the plugin
    // decided debug was off and printed nothing.
    //
    // Nothing needs deciding: 'debugMode' routes debug lines to Homebridge's
    // own debug logger, which prints them only when debug is actually on, in
    // either kind of process. An explicit `logging` in the config still wins.
    this.platformLogging = (this.config.options?.logging === 'debug' || this.config.options?.logging === 'standard'
      || this.config.options?.logging === 'none')
      ? this.config.options.logging
      : 'debugMode'
    // 'default' (what the config UI saves) is not one of the three above, so it
    // lands on 'debugMode' exactly as an empty or missing value does.
    const logging = this.config.options?.logging && this.config.options.logging !== 'default'
      ? 'Platform Config'
      : 'Default'
    await this.debugLog(`Using ${logging} Logging: ${this.platformLogging}`)
  }

  async getPlatformRateSettings() {
    // RefreshRate
    this.platformRefreshRate = this.config.options?.refreshRate ? this.config.options.refreshRate : undefined
    const refreshRate = this.config.options?.refreshRate ? 'Using Platform Config refreshRate' : 'Platform Config refreshRate Not Set'
    await this.debugLog(`${refreshRate}: ${this.platformRefreshRate}`)
    // UpdateRate
    this.platformUpdateRate = this.config.options?.updateRate ? this.config.options.updateRate : undefined
    const updateRate = this.config.options?.updateRate ? 'Using Platform Config updateRate' : 'Platform Config updateRate Not Set'
    await this.debugLog(`${updateRate}: ${this.platformUpdateRate}`)
    // PushRate
    this.platformPushRate = this.config.options?.pushRate ? this.config.options.pushRate : undefined
    const pushRate = this.config.options?.pushRate ? 'Using Platform Config pushRate' : 'Platform Config pushRate Not Set'
    await this.debugLog(`${pushRate}: ${this.platformPushRate}`)
  }

  async getPlatformConfigSettings() {
    if (this.config.options) {
      const platformConfig: AugustPlatformConfig = {
        platform: 'August',
      }
      platformConfig.logging = this.config.options.logging ? this.config.options.logging : undefined
      platformConfig.refreshRate = this.config.options.refreshRate ? this.config.options.refreshRate : undefined
      platformConfig.updateRate = this.config.options.updateRate ? this.config.options.updateRate : undefined
      platformConfig.pushRate = this.config.options.pushRate ? this.config.options.pushRate : undefined
      if (Object.entries(platformConfig).length !== 0) {
        await this.debugLog(`Platform Config: ${JSON.stringify(platformConfig)}`)
      }
      this.platformConfig = platformConfig
    }
  }

  /**
   * Asynchronously retrieves the version of the plugin from the package.json file.
   *
   * This method reads the package.json file located in the parent directory,
   * parses its content to extract the version, and logs the version using the debug logger.
   * The extracted version is then assigned to the `version` property of the class.
   *
   * @returns {Promise<void>} A promise that resolves when the version has been retrieved and logged.
   */
  async getVersion(): Promise<void> {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'))
    this.debugLog(`Plugin Version: ${version}`)
    this.version = version
  }

  /**
   * Validate and clean a string value for a Name Characteristic.
   * @param displayName - The display name of the accessory.
   * @param name - The name of the characteristic.
   * @param value - The value to be validated and cleaned.
   * @returns The cleaned string value.
   */
  async validateAndCleanDisplayName(displayName: string, name: string, value: string): Promise<string> {
    if (this.config.options?.allowInvalidCharacters) {
      return value
    } else {
      const validPattern = /^[\p{L}\p{N}][\p{L}\p{N} ']*[\p{L}\p{N}]$/u
      const invalidCharsPattern = /[^\p{L}\p{N} ']/gu
      const invalidStartEndPattern = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu

      if (typeof value === 'string' && !validPattern.test(value)) {
        this.warnLog(`WARNING: The accessory '${displayName}' has an invalid '${name}' characteristic ('${value}'). Please use only alphanumeric, space, and apostrophe characters. Ensure it starts and ends with an alphabetic or numeric character, and avoid emojis. This may prevent the accessory from being added in the Home App or cause unresponsiveness.`)

        // Remove invalid characters
        if (invalidCharsPattern.test(value)) {
          const before = value
          this.warnLog(`Removing invalid characters from '${name}' characteristic, if you feel this is incorrect,  please enable \'allowInvalidCharacter\' in the config to allow all characters`)
          value = value.replace(invalidCharsPattern, '')
          this.warnLog(`${name} Before: '${before}' After: '${value}'`)
        }

        // Ensure it starts and ends with an alphanumeric character
        if (invalidStartEndPattern.test(value)) {
          const before = value
          this.warnLog(`Removing invalid starting or ending characters from '${name}' characteristic, if you feel this is incorrect, please enable \'allowInvalidCharacter\' in the config to allow all characters`)
          value = value.replace(invalidStartEndPattern, '')
          this.warnLog(`${name} Before: '${before}' After: '${value}'`)
        }
      }

      return value
    }
  }

  /**
   * If device level logging is turned on, log to log.warn
   * Otherwise send debug logs to log.debug
   */
  async infoLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      this.log.info(String(...log))
    }
  }

  async successLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      this.log.success(String(...log))
    }
  }

  async debugSuccessLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      if (this.platformLogging === 'debugMode') {
        this.log.debug(String(...log))
      } else if (this.platformLogging === 'debug') {
        this.log.success('[DEBUG]', String(...log))
      }
    }
  }

  async warnLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      this.log.warn(String(...log))
    }
  }

  async debugWarnLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      if (this.platformLogging === 'debugMode') {
        this.log.debug(String(...log))
      } else if (this.platformLogging === 'debug') {
        this.log.warn('[DEBUG]', String(...log))
      }
    }
  }

  async errorLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      this.log.error(String(...log))
    }
  }

  async debugErrorLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      if (this.platformLogging === 'debugMode') {
        this.log.debug(String(...log))
      } else if (this.platformLogging === 'debug') {
        this.log.error('[DEBUG]', String(...log))
      }
    }
  }

  async debugLog(...log: any[]): Promise<void> {
    if (await this.enablingPlatformLogging()) {
      if (this.platformLogging === 'debugMode') {
        this.log.debug(String(...log))
      } else if (this.platformLogging === 'debug') {
        this.log.info('[DEBUG]', String(...log))
      }
    }
  }

  /**
   * ⚠️ True in a normal install, because 'debugMode' means "let Homebridge
   * decide" rather than "debug is on". Only ever gate 'log.debug' on this.
   *
   * Gating 'log.warn', 'log.error' or 'log.success' on it prints those lines to
   * everyone, since Homebridge shows those levels whatever its debug setting -
   * which is exactly what happened to three of the helpers above (#243).
   */
  async loggingIsDebug(): Promise<boolean> {
    return this.platformLogging === 'debugMode' || this.platformLogging === 'debug'
  }

  async enablingPlatformLogging(): Promise<boolean> {
    return this.platformLogging === 'debugMode' || this.platformLogging === 'debug' || this.platformLogging === 'standard'
  }
}
