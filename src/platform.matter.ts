/* Copyright(C) 2021-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * Platform.Matter.ts: homebridge-august Matter platform.
 */
import type { MatterAccessory, MatterAPI, PlatformAccessory } from 'homebridge'
import type { Subscription } from 'rxjs'

import type { LockPosition } from './lock-state.js'
import type { device, devicesConfig, lockEvent } from './settings.js'

import August from 'august-yale'
import { timer } from 'rxjs'
import { exhaustMap } from 'rxjs/operators'

import { doorPosition, eventTime, isNews, lockPosition, statusTime } from './lock-state.js'
import { AugustPlatform } from './Platform.HAP.js'
import { toLogText } from './redact.js'
import { MAX_REFUSED_WAIT_MS, PLATFORM_NAME, PLUGIN_NAME } from './settings.js'

/** How often, and how many times, to look for a Matter lock after its registration. */
const EXISTS_CHECK_MS = 500
const EXISTS_CHECKS = 20

/** A lock ID the way the excluded ones are compared: a user can type it in another form. */
function normalizeLockId(lockId: unknown): string {
  return String(lockId ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, '')
}

/**
 * AugustMatterPlatform
 * Extends AugustPlatform to register August locks as Matter DoorLock accessories
 * instead of HAP accessories. Used when Homebridge Matter support is available,
 * enabled, and not disabled by the `disableMatter` config option.
 */
export class AugustMatterPlatform extends AugustPlatform {
  protected override shutdownPlatform(): void {
    super.shutdownPlatform()
    this.matterPollingSubscriptions.forEach(sub => sub.unsubscribe())
    this.matterPollingSubscriptions.clear()
    this.matterPubNubUnsubscribes.forEach(stop => stop())
    this.matterPubNubUnsubscribes.clear()
  }

  /**
   * Matter's BridgedDeviceBasicInformation.NodeLabel is constrained to 32 characters.
   * Homebridge sets the nodeLabel from the accessory displayName, so longer names make
   * the whole endpoint fail to register with "Behaviors have errors".
   */
  private clampMatterDisplayName(displayName: string): string {
    if (displayName.length <= 32) {
      return displayName
    }
    const clamped = displayName.slice(0, 32).trim()
    this.log.debug(`Display name "${displayName}" exceeds Matter's 32 character limit, using "${clamped}"`)
    return clamped
  }

  // Track restored Matter cached accessories
  public readonly matterAccessories: Map<string, MatterAccessory> = new Map()

  // HAP accessories staged for removal once their Matter lock exists.
  // Deferred to avoid leaving users with zero accessories if Matter init fails.
  private readonly pendingHapCleanup: Map<string, PlatformAccessory> = new Map()

  // The locks that August lists and that must not be shown, by the UUID of their HAP accessory
  private readonly notRegisteredHap: Set<string> = new Set()

  // The saved HAP accessories that the log already named as missing from August's list
  private readonly missingHintGiven: Set<string> = new Set()

  // PubNub unsubscribe functions keyed by accessory UUID.
  // Must be captured from August.subscribe() and called on lock removal to
  // prevent accumulating orphaned PubNub instances (equivalent of the fix in
  // lock.ts / PR #206 for the HAP path).
  private readonly matterPubNubUnsubscribes: Map<string, () => void> = new Map()

  // RxJS polling subscriptions keyed by accessory UUID. Must be tracked so
  // they can be unsubscribed when a lock is removed or re-registered, otherwise
  // the polling timer keeps firing forever even after the accessory is gone.
  private readonly matterPollingSubscriptions: Map<string, Subscription> = new Map()

  // What is known about each lock, keyed by accessory UUID, and when that is from
  // by the clock of August. The time is 0 when nothing is known, and then any poll
  // will do.
  private readonly matterStates: Map<string, { at: number, lockState: number }> = new Map()

  // Locks (accessory UUIDs) with a bridge that is offline
  private readonly matterBridgesOffline: Set<string> = new Set()

  // Saved locks (accessory UUIDs) that could not be set up so far in this run
  private readonly matterNotSetUp: Set<string> = new Set()

  // The locks registered in this run, keyed by accessory UUID
  private readonly matterLocks: Map<string, device & devicesConfig> = new Map()

  /**
   * Called when homebridge restores cached HAP accessories from disk at startup.
   * HAP accessories are staged here and removed only once the Matter lock for
   * the same lock exists, so that if Matter init fails the user is not left with
   * zero accessories.
   */
  override async configureAccessory(accessory: PlatformAccessory): Promise<void> {
    this.log.debug(`Staging cached HAP accessory for deferred cleanup: ${accessory.displayName}`)
    this.guardRestoredAccessory(accessory)
    this.pendingHapCleanup.set(accessory.UUID, accessory)
  }

  /**
   * Called when homebridge restores cached Matter accessories from disk at startup.
   * Stores the restored accessory so we can update it later during device discovery.
   */
  configureMatterAccessory(accessory: MatterAccessory): void {
    this.log.debug(`Loading cached Matter accessory: ${accessory.displayName}`)
    this.matterAccessories.set(accessory.UUID, accessory)
  }

  /**
   * Homebridge puts a saved lock back with the state it had in the last run, which
   * can be Locked. A lock that was not set up, for example because August could not
   * be reached, is shown as not known and not reachable, until Lock() is called for it.
   */
  protected override async setupEnded(): Promise<void> {
    await super.setupEnded()
    const matterApi = this.api.matter
    if (!matterApi || this.isShutDown) {
      return
    }
    for (const [uuid, { displayName }] of this.matterAccessories) {
      if (this.matterLocks.has(uuid)) {
        continue
      }
      this.matterNotSetUp.add(uuid)
      this.forgetMatterState(uuid, matterApi)
      await this.pushMatterState(uuid, matterApi)
      await this.pushMatterReachable(displayName, uuid, matterApi)
    }
  }

  /**
   * Run device discovery, then sweep any staged HAP accessories that were not
   * handled during discovery.
   *
   * The normal deferred-cleanup flow handles a staged HAP accessory when Lock()
   * is called for its UUID: removed when the Matter lock exists, else kept. For a
   * lock that the user excluded, or that is missing from the answer of August,
   * Lock() is never called.
   */
  override async discoverDevices(): Promise<void> {
    await super.discoverDevices()
    await this.sweepUnhandledHapAccessories()
    await this.removeExcludedMatterLocks()
  }

  /** Tells if the user excluded a saved lock, by its ID or, as it can be saved without one, by its UUID. */
  private excludedLocks(uuids: { generate: (lockId: string) => string }): (uuid: string, lockId: unknown) => boolean {
    // An empty line in the settings is not a lock
    const excludeLockIds = (this.config.options?.excludeLockIds ?? []).filter(normalizeLockId)
    const excluded = new Set(excludeLockIds.map(normalizeLockId))
    const excludedUuids = new Set(excludeLockIds.map(lockId => uuids.generate(lockId)))
    return (uuid, lockId) => excludedUuids.has(uuid) || excluded.has(normalizeLockId(lockId))
  }

  /**
   * Remove the saved Matter locks that the user excluded, and no others. A lock that
   * is missing from the answer of August stays: it can be missing by accident, and a
   * removed lock loses its room and automations. See setupEnded() for what it shows.
   */
  private async removeExcludedMatterLocks(): Promise<void> {
    const matterApi = this.api.matter
    if (!matterApi) {
      return
    }
    const isExcluded = this.excludedLocks(matterApi.uuid)
    for (const [uuid, accessory] of [...this.matterAccessories]) {
      if (!isExcluded(uuid, accessory.context?.lockId)) {
        continue
      }
      await this.warnLog(`${accessory.displayName} is in "Exclude Lock IDs", so its Matter lock is removed.`)
      try {
        await this.tearDownMatterLock(uuid, accessory.displayName, matterApi)
      } catch (e: any) {
        await this.errorLog(`Matter: could not remove ${accessory.displayName}: ${e?.message ?? e}`)
      }
    }
  }

  /**
   * Remove the saved HomeKit locks that the user excluded or hid, and no others. A lock
   * that is missing from the answer of August stays: it can be missing by accident, and
   * a removed lock loses its room and automations. It shows No Response, see
   * guardRestoredAccessory(), and is still replaced once August lists it again.
   */
  private async sweepUnhandledHapAccessories(): Promise<void> {
    const isExcluded = this.excludedLocks(this.api.hap.uuid)
    for (const [uuid, accessory] of [...this.pendingHapCleanup]) {
      if (this.notRegisteredHap.has(uuid) || isExcluded(uuid, accessory.context?.lockId)) {
        await this.warnLog(`${accessory.displayName} is hidden or excluded, so its HomeKit lock is removed.`)
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
        this.pendingHapCleanup.delete(uuid)
      } else if (this.discoveryReturnedDevices && !this.missingHintGiven.has(uuid)) {
        this.missingHintGiven.add(uuid)
        await this.warnLog(`August does not list ${accessory.displayName} now. Its HomeKit lock stays, and shows No Response. `
          + 'If you no longer have this lock, remove it from the cached accessories in the Homebridge UI.')
      }
    }
  }

  /**
   * Register an August lock as a Matter DoorLock accessory.
   * Overrides the HAP-based Lock() method from AugustPlatform.
   */
  protected override async Lock(device: device & devicesConfig): Promise<void> {
    const matterApi = this.api.matter
    if (!matterApi) {
      await this.errorLog('Matter API is not available. Cannot register Matter accessory.')
      // There is no Matter lock to replace it, so the sweep must leave it alone
      this.pendingHapCleanup.delete(this.api.hap.uuid.generate(device.lockId))
      return
    }

    const uuid = matterApi.uuid.generate(device.lockId)

    // Determine whether the device should be registered. If not, clean up any stale Matter
    // accessory from a previous session and return early.
    const shouldRegister = await this.registerDevice(device)
    if (!shouldRegister) {
      // Tear down all per-lock state atomically. Whether there's a stale Matter
      // accessory from a previous session, a PubNub subscription, or a polling
      // subscription, they all need to go together when a lock is hidden or
      // removed from the account.
      await this.tearDownMatterLock(uuid, device.LockName, matterApi)
      this.notRegisteredHap.add(this.api.hap.uuid.generate(device.lockId))
      await this.debugErrorLog(
        `Unable to Register: ${device.LockName}, Lock ID: ${device.lockId} Check Config to see if is being Hidden.`,
      )
      return
    }

    const displayName = this.clampMatterDisplayName(device.configLockName
      ? await this.validateAndCleanDisplayName(device.configLockName, 'configLockName', device.configLockName)
      : await this.validateAndCleanDisplayName(device.LockName, 'LockName', device.LockName))

    const existingAccessory = this.matterAccessories.get(uuid)

    const accessory: MatterAccessory = {
      UUID: uuid,
      displayName,
      deviceType: matterApi.deviceTypes.DoorLock,
      serialNumber: device.SerialNumber || device.lockId,
      manufacturer: 'August Home Inc.',
      model: device.skuNumber || 'August Lock',
      firmwareRevision: device.currentFirmwareVersion || this.version || '0.0.0',
      hardwareRevision: device.currentFirmwareVersion || this.version || '0.0.0',
      context: {
        lockId: device.lockId,
      },
      clusters: {
        doorLock: {
          // Use DoorLock.LockState enum for type safety and readability:
          //   NotFullyLocked = 0 (unknown until first poll), Locked = 1, Unlocked = 2.
          // timer(0, ...) fires immediately so accurate state is pushed on the first poll tick.
          lockState: matterApi.types.DoorLock.LockState.NotFullyLocked,
          lockType: 0, // 0 = DeadBolt
          actuatorEnabled: true,
          operatingMode: 0, // 0 = Normal
        },
        // PowerSource (Battery feature) so the lock battery reaches Matter
        // controllers (e.g. Home Assistant), matching what the HAP Battery
        // service already exposes. Homebridge composes PowerSourceServer
        // .with('Battery') when batPercentRemaining/batChargeLevel are present.
        // Placeholder values until the first poll pushes real ones (below);
        // batPercentRemaining is Matter half-percent (0..200).
        powerSource: {
          status: 1, // PowerSourceStatus.Active
          order: 0,
          description: 'Battery',
          batReplaceability: 2, // UserReplaceable (AA cells)
          batReplacementNeeded: false,
          batChargeLevel: 0, // BatChargeLevel.Ok
          batPercentRemaining: 200, // 100% until first poll
        },
      },
      handlers: {
        doorLock: {
          lockDoor: () => this.runMatterCommand('lockDoor', device, uuid, displayName, matterApi),
          unlockDoor: () => this.runMatterCommand('unlockDoor', device, uuid, displayName, matterApi),
        },
      },
    }

    if (existingAccessory) {
      await this.infoLog(`Restoring existing Matter accessory from cache: ${displayName}, Lock ID: ${device.lockId}`)
    } else {
      await this.infoLog(`Adding new Matter accessory: ${displayName}, Lock ID: ${device.lockId}`)
    }

    // Register (or re-register to update handlers/context) with Homebridge Matter
    await matterApi.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
    this.matterAccessories.set(uuid, accessory)
    this.matterLocks.set(uuid, device)

    await this.removeReplacedHapAccessory(uuid, displayName, matterApi)

    // Homebridge gives a restored lock the state it had in the last run, which can
    // be Locked. Replace it with what August said a moment ago, or with unknown.
    this.forgetMatterState(uuid, matterApi)
    try {
      await this.applyMatterDetails({ ...device, LockStatus: device.LockStatus && { ...device.LockStatus } }, device, uuid, matterApi)
    } catch (e: any) {
      // The first poll does the same, and the other locks still have to be set up
      await this.debugLog(`Matter: could not push the first state of ${displayName}: ${e?.message ?? e}`)
    }
    // It was shown as not reachable, and Homebridge leaves that as it is
    if (this.matterNotSetUp.delete(uuid)) {
      await this.pushMatterReachable(displayName, uuid, matterApi)
    }

    // Subscribe to August real-time events for instant state updates
    await this.subscribeAugustMatter(device, uuid, matterApi)

    // Start polling for periodic status refresh (fires immediately at 0ms for accurate initial state)
    this.startMatterStatusPolling(device, uuid, matterApi)
  }

  /**
   * Remove the HAP accessory of a lock, but only when its Matter lock is there.
   * Homebridge does not tell when it refused or dropped a registration, and a
   * lock that is removed for nothing loses its room and automations.
   */
  private async removeReplacedHapAccessory(uuid: string, displayName: string, matterApi: MatterAPI): Promise<void> {
    const accessory = this.pendingHapCleanup.get(uuid)
    if (!accessory) {
      return
    }
    // Removed below or kept, but no longer one for the sweep after discovery
    this.pendingHapCleanup.delete(uuid)
    if (await this.matterLockExists(uuid, matterApi)) {
      this.log.debug(`Removing HAP accessory, its Matter lock exists: ${accessory.displayName}`)
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
      return
    }
    await this.errorLog(`Homebridge did not add ${displayName} to Matter, so its HomeKit lock was not removed. `
      + 'To use the HomeKit lock again, turn on "Disable Matter" in the plugin settings and restart Homebridge.')
  }

  /** Before Homebridge 2.5 a registration can still be busy when the call returns, so look more than once. */
  private async matterLockExists(uuid: string, matterApi: MatterAPI): Promise<boolean> {
    for (let check = 1; check <= EXISTS_CHECKS; check++) {
      if (await matterApi.getAccessoryState(uuid, 'doorLock')) {
        return true
      }
      if (check < EXISTS_CHECKS) {
        await new Promise(resolve => setTimeout(resolve, EXISTS_CHECK_MS))
      }
    }
    return false
  }

  /**
   * August can no longer be reached, or it can be again: show it on every lock.
   * A lock can have moved in between, so its state is read before it is shown.
   */
  protected override async connectionChanged(offline: boolean): Promise<void> {
    const matterApi = this.api.matter
    if (!matterApi) {
      return
    }
    if (offline) {
      for (const uuid of this.matterLocks.keys()) {
        this.forgetMatterState(uuid, matterApi)
      }
    }
    for (const [uuid, device] of this.matterLocks) {
      try {
        if (!offline) {
          await this.fetchAndUpdateMatterLockState(device, uuid, matterApi)
        }
      } catch (e: any) {
        await this.debugLog(`Matter: refresh after an outage failed for ${device.LockName}: ${e?.message ?? e}`)
      }
      if (!offline) {
        // Also when the read failed: then it is not known, and no longer Locked
        await this.pushMatterState(uuid, matterApi)
      }
      await this.pushMatterReachable(device.LockName, uuid, matterApi)
    }
  }

  /** Shows whether the state of a lock can be known right now. */
  private async pushMatterReachable(lockName: string, uuid: string, matterApi: MatterAPI): Promise<void> {
    // Read here, as the connection can have changed again in the meantime
    const reachable = this.connectivity?.getState() !== 'offline'
      && !this.matterBridgesOffline.has(uuid)
      && !this.matterNotSetUp.has(uuid)
    try {
      await matterApi.updateAccessoryState(uuid, 'bridgedDeviceBasicInformation', { reachable })
    } catch (e: any) {
      await this.debugLog(`Matter: could not show ${lockName} as ${reachable
        ? 'reachable'
        : 'not reachable'}: ${e?.message ?? e}`)
    }
  }

  /**
   * Records whether the bridge of a lock is offline. August then only has the
   * last state that the bridge sent, which can be long out of date. Coming back,
   * push the state first.
   */
  private async setMatterBridgeOffline(
    offline: boolean,
    device: device & devicesConfig,
    uuid: string,
    matterApi: MatterAPI,
  ): Promise<void> {
    if (offline === this.matterBridgesOffline.has(uuid)) {
      return
    }
    if (offline) {
      this.matterBridgesOffline.add(uuid)
      this.forgetMatterState(uuid, matterApi)
      await this.warnLog(`Matter: the bridge of ${device.LockName} is offline, showing the lock as not reachable until it reconnects`)
    } else {
      this.matterBridgesOffline.delete(uuid)
      await this.infoLog(`Matter: the bridge of ${device.LockName} is back online`)
    }
    await this.pushMatterReachable(device.LockName, uuid, matterApi)
  }

  /** From here on the lock can move without the plugin hearing of it. */
  private forgetMatterState(uuid: string, matterApi: MatterAPI): void {
    this.matterStates.set(uuid, { at: 0, lockState: matterApi.types.DoorLock.LockState.NotFullyLocked })
  }

  /** Push what is known about a lock. Homebridge does nothing when it already shows that. */
  private async pushMatterState(uuid: string, matterApi: MatterAPI): Promise<void> {
    const known = this.matterStates.get(uuid)
    if (!known) {
      return
    }
    const { lockState } = known
    try {
      await matterApi.updateAccessoryState(uuid, 'doorLock', { lockState })
      await this.debugLog(`Matter: Updated lockState to ${lockState} for ${this.matterLocks.get(uuid)?.LockName ?? uuid}`)
    } catch (e: any) {
      await this.errorLog(`Matter: updateAccessoryState failed: ${e.message ?? e}`)
    }
  }

  /**
   * Lock or unlock. This only ends without an error when August says that the lock
   * got there, as Homebridge then sets the lock to the state that was asked for.
   */
  private async runMatterCommand(
    command: 'lockDoor' | 'unlockDoor',
    device: device & devicesConfig,
    uuid: string,
    displayName: string,
    matterApi: MatterAPI,
  ): Promise<void> {
    const wanted = command === 'lockDoor'
      ? 'locked'
      : 'unlocked'
    let position: LockPosition
    try {
      await this.augustCredentials()
      if (!this.connectivity) {
        throw new Error('Connectivity not initialized')
      }
      const reply = await this.connectivity.execute(
        `Matter ${command} ${device.lockId}`,
        client => command === 'lockDoor'
          ? client.lock(device.lockId)
          : client.unlock(device.lockId),
        { throwOnOffline: true },
      )
      position = lockPosition(reply as Parameters<typeof lockPosition>[0]) ?? 'unknown'
    } catch (e: any) {
      if (/bridge is offline/i.test(e?.message ?? '')) {
        await this.setMatterBridgeOffline(true, device, uuid, matterApi)
      }
      throw this.commandError(command, displayName, e)
    }
    if (position === wanted) {
      await this.successLog(`Matter: ${command === 'lockDoor'
        ? 'Locked'
        : 'Unlocked'} ${displayName}`)
    }
    await this.pushCommandedState(uuid, matterApi, position)
    await this.setMatterBridgeOffline(false, device, uuid, matterApi)
    if (position !== wanted) {
      throw this.commandError(command, displayName, `August did not say that the lock is ${wanted}, but: ${position}`)
    }
  }

  /**
   * The error a failed command handler throws. Homebridge logs it, tells the
   * controller that the command failed and leaves lockState as it was, so it is
   * not logged here as well. Only the message goes along: Homebridge logs the
   * whole error object, and one from the August API can hold request details.
   */
  private commandError(command: string, displayName: string, e: any): Error {
    return new Error(`Matter: ${command} failed for ${displayName}: ${e?.message ?? e}`)
  }

  /**
   * Push the state a command led to. August has carried it out by now, so a
   * problem here must not report the command as failed.
   */
  private async pushCommandedState(uuid: string, matterApi: MatterAPI, position: LockPosition): Promise<void> {
    this.matterStates.set(uuid, {
      // From before the command: the first newer poll will do, but not one without a time
      at: this.matterStates.get(uuid)?.at || 1,
      lockState: this.mapLockState(position, matterApi),
    })
    await this.pushMatterState(uuid, matterApi)
  }

  /**
   * Subscribe to August real-time lock events and update the Matter DoorLock state.
   * Captures the unsubscribe function returned by August.subscribe() to allow proper
   * cleanup on lock removal (equivalent of the fix in lock.ts / PR #206 for HAP).
   */
  private async subscribeAugustMatter(
    device: device & devicesConfig,
    uuid: string,
    matterApi: MatterAPI,
  ): Promise<void> {
    try {
      await this.augustCredentials()
      if (this.config.credentials) {
        // Tear down any previous subscription for this lock before creating a new one
        // (defensive: makes this method safe to call on re-registration).
        const existingUnsubscribe = this.matterPubNubUnsubscribes.get(uuid)
        if (existingUnsubscribe) {
          try {
            existingUnsubscribe()
          } catch { /* ignore */ }
          this.matterPubNubUnsubscribes.delete(uuid)
        }
        const normalizedCredentials = await this.getNormalizedCredentials()
        const unsubscribe = await August.subscribe(normalizedCredentials, device.lockId, async (augustEvent: lockEvent, timetoken: string) => {
          await this.debugLog(`Matter AugustEvent: ${toLogText(augustEvent)}`)
          const position = lockPosition(augustEvent)
          if (position) {
            this.matterStates.set(uuid, {
              // While the lock moves, the first newer poll will do
              at: position === 'moving'
                ? this.matterStates.get(uuid)?.at ?? 0
                : eventTime(timetoken),
              lockState: this.mapLockState(position, matterApi),
            })
            await this.pushMatterState(uuid, matterApi)
          }
          // Only the bridge can have sent news about the lock or the door, so it is
          // back online. Another event can be about the bridge going offline.
          if (position || doorPosition(augustEvent)) {
            await this.setMatterBridgeOffline(false, device, uuid, matterApi)
          }
        })
        if (typeof unsubscribe === 'function') {
          this.matterPubNubUnsubscribes.set(uuid, unsubscribe)
        }
      }
    } catch (e: any) {
      await this.errorLog(`Matter: subscribeAugust failed: ${e.message ?? e}`)
    }
  }

  /**
   * Map what August says about a lock to a Matter DoorLock.LockState enum value.
   * NotFullyLocked is the Matter state for a position that is not known.
   */
  private mapLockState(position: LockPosition, matterApi: MatterAPI): number {
    const { Locked, NotFullyLocked, Unlocked } = matterApi.types.DoorLock.LockState
    return position === 'locked'
      ? Locked
      : position === 'unlocked'
        ? Unlocked
        : NotFullyLocked
  }

  /**
   * Fetch the current lock status from the August API and update the Matter DoorLock state.
   *
   * Routed through the platform's ConnectivityManager: failures are
   * classified and the state machine handles retry/backoff/probe-driven
   * recovery. No manual session-refresh-and-retry block is needed here
   * — when the network is down, execute() returns undefined and the
   * next poll cycle will skip until the manager confirms recovery.
   */
  async fetchAndUpdateMatterLockState(
    device: device & devicesConfig,
    uuid: string,
    matterApi: MatterAPI,
  ): Promise<void> {
    if (!this.connectivity) {
      await this.debugLog('Matter: connectivity not initialized — skipping')
      return
    }
    const lockDetails = await this.connectivity.execute(
      `Matter poll ${device.lockId}`,
      client => client.details(device.lockId),
    )
    if (lockDetails === undefined) {
      // execute() returned undefined: either offline, or the call
      // failed and the manager has already taken care of state.
      return
    }
    await this.applyMatterDetails(lockDetails, device, uuid, matterApi)
  }

  /** Take over what August says in the details of a lock. */
  private async applyMatterDetails(
    details: any,
    device: device & devicesConfig,
    uuid: string,
    matterApi: MatterAPI,
  ): Promise<void> {
    // Battery -> PowerSource. August reports `battery` as a 0..1 fraction;
    // Matter batPercentRemaining is half-percent (0..200). Mirror the HAP
    // Battery service's <15% low threshold. The /locks/{id} detail carries
    // `battery` even when it has no LockStatus.state (lock state is driven by
    // PubNub events / a separate status call), so push the battery BEFORE the
    // lock-state guard below — otherwise a stateless detail response, which is
    // the norm for this endpoint, drops the battery update entirely.
    if (typeof details.battery === 'number') {
      const pct = Math.min(Math.max(details.battery, 0), 1)
      const low = pct < 0.15
      await matterApi.updateAccessoryState(uuid, 'powerSource', {
        batPercentRemaining: Math.round(pct * 200),
        batChargeLevel: pct < 0.10
          ? 2
          : low ? 1 : 0, // Critical / Warning / Ok
        batReplacementNeeded: low,
      })
      await this.debugLog(`Matter: Poll updated battery to ${Math.round(pct * 100)}% for ${device.LockName}`)
    }

    const bridgeStatus = details.Bridge?.status?.current
    if (bridgeStatus === 'offline') {
      await this.setMatterBridgeOffline(true, device, uuid, matterApi)
      return
    }
    const status = details.LockStatus
    if (status) {
      // The details have the state only as a text
      if (!status.state) {
        this.augustConfig?.addSimpleProps(status)
      }
      const at = statusTime(status)
      const position = lockPosition(status) ?? 'unknown'
      // August gives no time with the state of a lock that it cannot reach
      const lost = position === 'unknown' && Number.isNaN(at)
      const knownAt = this.matterStates.get(uuid)?.at ?? 0
      if (lost || isNews(at, knownAt)) {
        this.matterStates.set(uuid, {
          at: position === 'moving'
            ? knownAt
            : at || 0,
          lockState: this.mapLockState(position, matterApi),
        })
      }
    }
    await this.pushMatterState(uuid, matterApi)
    if (bridgeStatus === 'online') {
      await this.setMatterBridgeOffline(false, device, uuid, matterApi)
    }
  }

  /**
   * Poll the August API for lock status at the configured refresh rate and update the Matter
   * DoorLock state. Uses `timer(0, ...)` for an immediate first fetch (accurate initial state)
   * and `exhaustMap` to prevent overlapping concurrent requests.
   *
   * Idempotent: disposes any previous polling subscription for the same UUID
   * before starting a new one. The subscription is tracked in
   * matterPollingSubscriptions so it can be disposed on lock removal — otherwise
   * the timer keeps firing forever even after the accessory is gone.
   */
  private startMatterStatusPolling(
    device: device & devicesConfig,
    uuid: string,
    matterApi: MatterAPI,
  ): void {
    const refreshRate = this.platformRefreshRate ?? 30
    if (refreshRate === 0) {
      return
    }

    // Dispose any previous polling subscription for this UUID before starting a new one
    const existing = this.matterPollingSubscriptions.get(uuid)
    if (existing) {
      existing.unsubscribe()
      this.matterPollingSubscriptions.delete(uuid)
    }

    const refreshMs = refreshRate * 1000
    let refusals = 0
    let waitUntil = 0
    const subscription = timer(0, refreshMs)
      .pipe(
        exhaustMap(async () => {
          if (Date.now() < waitUntil) {
            return
          }
          // An error must not get out of here. It would end the polling of this lock
          // for good, and one that nothing handles takes the bridge down. August
          // rate-limits, so a 429 during startup with several locks is enough for one.
          // Asking again at once would only make August refuse for longer.
          try {
            await this.fetchAndUpdateMatterLockState(device, uuid, matterApi)
            refusals = 0
          } catch (e: any) {
            refusals++
            const wait = Math.min(refreshMs * 2 ** refusals, Math.max(refreshMs, MAX_REFUSED_WAIT_MS))
            waitUntil = Date.now() + wait
            this.log.warn(`Polling failed for ${device.LockName ?? uuid}: ${e?.message ?? e}. Trying again in ${wait / 1000} seconds.`)
          }
        }),
      )
      .subscribe()
    this.matterPollingSubscriptions.set(uuid, subscription)
  }

  /**
   * Release all resources associated with a given Matter lock UUID:
   * the registered Matter accessory, the PubNub subscription, and the
   * RxJS polling subscription. Safe to call when some or all of these
   * do not exist.
   */
  private async tearDownMatterLock(
    uuid: string,
    lockName: string,
    matterApi: MatterAPI,
  ): Promise<void> {
    // Polling subscription — must be disposed or the timer keeps firing
    const pollingSub = this.matterPollingSubscriptions.get(uuid)
    if (pollingSub) {
      pollingSub.unsubscribe()
      this.matterPollingSubscriptions.delete(uuid)
    }

    // PubNub subscription — calls the unsubscribe function returned by August.subscribe()
    const pubnubUnsubscribe = this.matterPubNubUnsubscribes.get(uuid)
    if (pubnubUnsubscribe) {
      try {
        pubnubUnsubscribe()
      } catch { /* best-effort */ }
      this.matterPubNubUnsubscribes.delete(uuid)
    }

    this.matterStates.delete(uuid)
    this.matterBridgesOffline.delete(uuid)
    this.matterNotSetUp.delete(uuid)
    this.matterLocks.delete(uuid)

    // Registered Matter accessory
    const staleAccessory = this.matterAccessories.get(uuid)
    if (staleAccessory) {
      await matterApi.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [staleAccessory])
      this.matterAccessories.delete(uuid)
      await this.warnLog(`Removing stale Matter accessory: ${lockName}`)
    }
  }
}
