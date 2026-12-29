import type { CharacteristicValue, HapStatusError, PlatformAccessory, Service } from 'homebridge'

import type { DoorPosition } from '../lock-state.js'
import type { AugustPlatform } from '../Platform.HAP.js'
import type { device, devicesConfig, lockDetails, lockEvent, lockStatus } from '../settings.js'

/* Copyright(C) 2021-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * lock.ts: homebridge-august.
 */
import August from 'august-yale'
import { Subject } from 'rxjs'
import { debounceTime, tap } from 'rxjs/operators'

import { doorPosition, eventTime, isNews, lockPosition, statusTime } from '../lock-state.js'
import { toLogText } from '../redact.js'
import { NO_DOORSENSE_WAIT_MS } from '../settings.js'
import { deviceBase } from './device.js'

/** How long setLockTargetState() waits for August before answering HomeKit. */
const SET_WAIT_MS = 8_000

/** How long after a HomeKit command to check that the lock reached the requested state. */
const CONFIRM_CHECK_MS = 30_000

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

/**
 * Platform Accessory
 * An instance of this class is created for each accessory your platform registers
 * Each accessory may expose multiple services of different service types.
 */
export class LockMechanism extends deviceBase {
  // Service
  private LockMechanism?: {
    Name: CharacteristicValue
    Service: Service
    LockTargetState: CharacteristicValue
    LockCurrentState: CharacteristicValue
  }

  private Battery: {
    Name: CharacteristicValue
    Service: Service
    BatteryLevel: CharacteristicValue
    StatusLowBattery: CharacteristicValue
    ChargingState: CharacteristicValue
  }

  private ContactSensor?: {
    Name: CharacteristicValue
    Service: Service
    // Undefined while it is not known, which HomeKit gets as No Response
    ContactSensorState?: CharacteristicValue
  }

  private doorHintGiven = false
  private noDoorSenseHintGiven = false

  // Lock Mechanism
  lockEvent!: lockEvent
  lockStatus!: lockStatus
  lockDetails!: lockDetails

  // Lock Updates
  lockUpdateInProgress: boolean
  doLockUpdate: any
  // Answers for setLockTargetState() calls waiting on the next pushChanges()
  private pendingLockUpdates: Array<(failed?: boolean) => void> = []
  // When the current HomeKit lock/unlock command arrived, for timing logs
  private commandStartedAt?: number
  private confirmTimer?: ReturnType<typeof setTimeout>
  // Set while August reports the lock's bridge offline. The lock and door
  // state then show as No Response in HomeKit, because August only has the
  // last state the bridge sent and it may be long out of date.
  bridgeOffline = false
  // When the known states of the lock and the door are from, by the clock of
  // August. 0 when nothing is known, and then any poll will do.
  private lockStateAt = 0
  private doorStateAt = 0
  // Since when every answer says that DoorSense is not set up, by performance.now():
  // the clock can jump, for example on a Raspberry Pi that has just started.
  private noDoorSenseSince?: number

  // PubNub subscription cleanup function. Captured from August.subscribe()
  // so the subscription can be properly torn down (both when the lock is
  // unregistered and before creating a replacement subscription).
  private pubnubUnsubscribe?: () => void

  constructor(
    readonly platform: AugustPlatform,
    accessory: PlatformAccessory,
    device: device & devicesConfig,
  ) {
    super(platform, accessory, device)

    // this is subject we use to track when we need to POST changes to the August API
    this.doLockUpdate = new Subject()
    this.lockUpdateInProgress = false

    // Initialize Lock Mechanism Service
    if (device.lock?.hide_lock) {
      // Look the service up on the accessory. This used to test `this.LockMechanism`,
      // a field nothing has assigned yet at this point in the constructor, so the
      // branch never ran: a previously added Lock Mechanism stayed in HomeKit for
      // good, frozen at its last value, and the option looked as though it worked.
      const existingService = accessory.getService(this.hap.Service.LockMechanism)
      if (existingService) {
        this.debugLog('Removing Lock Mechanism Service')
        accessory.removeService(existingService)
        accessory.context.LockMechanism = {}
      }
    } else {
      accessory.context.LockMechanism = accessory.context.LockMechanism ?? {}
      this.LockMechanism = {
        Name: accessory.displayName,
        Service: accessory.getService(this.hap.Service.LockMechanism) ?? accessory.addService(this.hap.Service.LockMechanism) as Service,
        LockTargetState: accessory.context.LockMechanismLockTargetState ?? this.hap.Characteristic.LockTargetState.SECURED,
        // Not the one of the last run, as the lock can have moved since
        LockCurrentState: this.hap.Characteristic.LockCurrentState.UNKNOWN,
      }
      accessory.context.LockMechanism = this.LockMechanism as object
      // Seed the context key for updateCharacteristic change detection. The current
      // state has none until it is known, so the first one is not logged as a change.
      accessory.context.LockMechanismLockTargetState ??= this.LockMechanism.LockTargetState
      // Initialize Lock Mechanism Characteristics
      this.LockMechanism.Service
        .setCharacteristic(this.hap.Characteristic.Name, this.LockMechanism.Name)
        .getCharacteristic(this.hap.Characteristic.LockTargetState)
        .onGet(() => {
          this.throwIfNoResponse()
          return this.LockMechanism!.LockTargetState
        })
        .onSet(this.setLockTargetState.bind(this))
      this.LockMechanism.Service
        .getCharacteristic(this.hap.Characteristic.LockCurrentState)
        .onGet(() => {
          this.throwIfNoResponse()
          return this.LockMechanism!.LockCurrentState
        })
    }
    // Initialize Contact Sensor Service
    if (device.lock?.hide_contactsensor) {
      // Same as the Lock Mechanism above: check the accessory, not a field that
      // has not been populated yet
      const existingService = accessory.getService(this.hap.Service.ContactSensor)
      if (existingService) {
        this.debugLog('Removing Contact Sensor Service')
        accessory.removeService(existingService)
        accessory.context.ContactSensor = {}
      }
    } else if (accessory.getService(this.hap.Service.ContactSensor) || device.external) {
      // Any other lock gets it once August tells about the door, as a lock can be
      // without DoorSense. A sensor that is there stays until August says that
      // DoorSense is not set up: removing it breaks automations. Homebridge does not
      // save an external lock, so for that one it cannot be seen if there was a sensor.
      this.ContactSensor = this.setUpContactSensor()
    }

    // Initialize Battery Service
    accessory.context.Battery = accessory.context.Battery ?? {}
    this.Battery = {
      Name: `${accessory.displayName} Battery`,
      Service: accessory.getService(this.hap.Service.Battery) ?? accessory.addService(this.hap.Service.Battery) as Service,
      BatteryLevel: accessory.context.BatteryBatteryLevel ?? 100,
      StatusLowBattery: accessory.context.BatteryStatusLowBattery ?? this.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL,
      ChargingState: accessory.context.ChargingState ?? this.hap.Characteristic.ChargingState.NOT_CHARGING,
    }
    accessory.context.Battery = this.Battery as object
    // Seed context keys for updateCharacteristic change detection
    accessory.context.BatteryBatteryLevel ??= this.Battery.BatteryLevel
    accessory.context.BatteryStatusLowBattery ??= this.Battery.StatusLowBattery
    // Initialize Battery Characteristics
    this.Battery.Service
      .setCharacteristic(this.hap.Characteristic.Name, this.Battery.Name)
      .setCharacteristic(this.hap.Characteristic.ChargingState, this.hap.Characteristic.ChargingState.NOT_CHARGEABLE)
      .getCharacteristic(this.hap.Characteristic.BatteryLevel)
      .onGet(() => {
        return this.Battery.BatteryLevel
      })

    this.Battery.Service
      .getCharacteristic(this.hap.Characteristic.StatusLowBattery)
      .onGet(() => {
        return this.Battery.StatusLowBattery
      })

    // Initial Device Refresh. Both of these are started and not awaited, so
    // without a catch a rejection - a 429 while August is rate-limiting several
    // locks during startup, or missing credentials - becomes an unhandled
    // rejection and node ends the process.
    this.firstRefresh().catch(async (e: any) => {
      await this.debugWarnLog(`Initial refresh failed: ${e?.message ?? e}`)
    })

    // Subscribe to august changes. PubNub subscriptions are independent of
    // the HTTP session and survive refreshAugustSession() — no resubscribe
    // needed. The August.subscribe() call uses its own internal August
    // instance dedicated to PubNub, separate from platform.augustConfig.
    this.subscribeAugust().catch(async (e: any) => {
      await this.debugWarnLog(`Could not subscribe to lock events: ${e?.message ?? e}`)
    })

    // Polling is now owned by the platform. AugustPlatform.startPolling()
    // iterates registered locks serially and short-circuits on the first
    // failure, so a network outage produces ONE timeout per cycle instead
    // of N (one per lock). The previous per-lock rxjs interval that lived
    // here was the source of the log-spam cascade after router restarts.

    // Watch for Lock change events
    // We put in a debounce of 100ms so we don't make duplicate calls
    if (!device.lock?.hide_lock) {
      let lastCommand = 0
      this.doLockUpdate
        .pipe(
          tap(() => {
            lastCommand++
            this.lockUpdateInProgress = true
          }),
          debounceTime(this.devicePushRate * 1000),
        )
        .subscribe(async () => {
          // A new command can come in while August is still busy with this one.
          // It gets its own answer, and its target state must stay as it is:
          // that is what will be sent to the lock.
          const command = lastCommand
          const waiting = this.pendingLockUpdates.splice(0)
          let sent = false
          try {
            sent = await this.pushChanges()
          } catch (e: any) {
            await this.statusCode('pushChanges', e)
            await this.errorLog(`doLockUpdate pushChanges: ${e.message ?? e}`)
          }
          if (command === lastCommand) {
            this.lockUpdateInProgress = false
            if (!sent) {
              await this.resetTargetState()
            }
          }
          for (const answer of waiting) {
            answer(!sent)
          }
        })
    }
  }

  private setUpContactSensor(): NonNullable<LockMechanism['ContactSensor']> {
    const { accessory } = this
    const sensor: NonNullable<LockMechanism['ContactSensor']> = {
      Name: `${accessory.displayName} Contact Sensor`,
      Service: accessory.getService(this.hap.Service.ContactSensor) ?? accessory.addService(this.hap.Service.ContactSensor) as Service,
    }
    accessory.context.ContactSensor = sensor as object
    sensor.Service
      .setCharacteristic(this.hap.Characteristic.Name, sensor.Name)
      .getCharacteristic(this.hap.Characteristic.ContactSensorState)
      .onGet(() => {
        this.throwIfNoResponse()
        if (sensor.ContactSensorState === undefined) {
          throw this.noResponseError()
        }
        return sensor.ContactSensorState
      })
    return sensor
  }

  /**
   * Keep track of how long August says that DoorSense is not set up. It can say so
   * for a short time only, and a removed sensor loses its automations. So anything
   * else, also an answer that failed, starts the count again.
   */
  private countNoDoorSense(saidSo: boolean): void {
    this.noDoorSenseSince = saidSo
      ? this.noDoorSenseSince ?? performance.now()
      : undefined
  }

  /** Called when August did not answer a request for the state of this lock. */
  refreshFailed(): void {
    this.countNoDoorSense(false)
  }

  /** Take the door sensor away. The next open or closed adds it again, see setDoorPosition(). */
  private async removeContactSensor(): Promise<void> {
    if (!this.ContactSensor) {
      return
    }
    this.accessory.removeService(this.ContactSensor.Service)
    this.accessory.context.ContactSensor = {}
    this.ContactSensor = undefined
    await this.infoLog('August has said for an hour that DoorSense is not set up for this lock, so its door sensor is removed from HomeKit.'
      + ' It comes back by itself once DoorSense is set up.')
  }

  /** Take over what August says about the door. The first time, this adds the sensor. */
  private setDoorPosition(position: Exclude<DoorPosition, 'none'>): void {
    if (this.device.lock?.hide_contactsensor) {
      return
    }
    if (position === 'unknown') {
      if (this.ContactSensor) {
        this.ContactSensor.ContactSensorState = undefined
      }
      return
    }
    this.ContactSensor ??= this.setUpContactSensor()
    this.ContactSensor.ContactSensorState = position === 'open'
      ? this.hap.Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
      : this.hap.Characteristic.ContactSensorState.CONTACT_DETECTED
  }

  /** Take over what August says about the lock. */
  private setLockPosition(position: 'locked' | 'unlocked' | 'unknown'): void {
    if (!this.LockMechanism) {
      return
    }
    const { SECURED, UNKNOWN, UNSECURED } = this.hap.Characteristic.LockCurrentState
    this.LockMechanism.LockCurrentState = { locked: SECURED, unlocked: UNSECURED, unknown: UNKNOWN }[position]
    // HomeKit has no unknown target
    if (position !== 'unknown' && !this.lockUpdateInProgress) {
      this.LockMechanism.LockTargetState = this.LockMechanism.LockCurrentState
    }
  }

  /** From here on the lock can move without the plugin hearing of it. */
  private forgetStates(): void {
    this.setLockPosition('unknown')
    this.setDoorPosition('unknown')
    this.lockStateAt = 0
    this.doorStateAt = 0
    this.countNoDoorSense(false)
  }

  /**
   * Parse the device status from the August api
   */
  async parseStatus(): Promise<void> {
    await this.debugLog('parseStatus')
    if (this.lockStatus && !this.bridgeOffline) {
      // The details have the state only as a text
      if (!this.lockStatus.state) {
        this.platform.augustConfig?.addSimpleProps(this.lockStatus)
      }
      if (this.lockStatus.state) {
        const at = statusTime(this.lockStatus)
        const lock = lockPosition(this.lockStatus) ?? 'unknown'
        // August gives no time with the state of a lock that it cannot reach
        const lost = lock === 'unknown' && Number.isNaN(at)
        const door = doorPosition(this.lockStatus)
        // Not when it is older than what is known. The time can stay the same, as it
        // is also the one of the lock.
        const isNoDoorSense = door === 'none' && lock !== 'unknown' && (isNews(at, this.doorStateAt)
          || at === this.doorStateAt || this.ContactSensor?.ContactSensorState === undefined)
        this.countNoDoorSense(isNoDoorSense)
        // Lock Mechanism
        if (lost || isNews(at, this.lockStateAt)) {
          if (lock === 'moving') {
            await this.warnLog(`LockCurrentState: ${this.LockMechanism?.LockCurrentState}, locking/unlocking parseStatus`
              + ` lockStatus: ${toLogText(this.lockStatus)}`)
          } else {
            this.setLockPosition(lock)
            this.lockStateAt = at || 0
            await this.debugLog(`LockCurrentState: ${this.LockMechanism?.LockCurrentState}`)
            await this.debugLog(`LockTargetState: ${this.LockMechanism?.LockTargetState}`)
          }
        }
        // Contact Sensor. An answer without the door does not change what is
        // known about it, unless August does not know the lock either.
        const isDoorNews = isNews(at, this.doorStateAt)
        if (door === 'none' && lock !== 'unknown') {
          // An event can have come in since the count above, and started it again
          if (isNoDoorSense && this.noDoorSenseSince !== undefined) {
            this.setDoorPosition('unknown')
            // So that any later news is taken over
            this.doorStateAt = 0
            if (performance.now() - this.noDoorSenseSince >= NO_DOORSENSE_WAIT_MS) {
              await this.removeContactSensor()
            } else {
              await this.giveNoDoorSenseHint()
            }
          }
        } else if (lost || (isDoorNews && (door || lock === 'unknown')) || this.doorStateAt === 0) {
          this.setDoorPosition(door === 'open' || door === 'closed'
            ? door
            : 'unknown')
          this.doorStateAt = (door && at) || 0
          await this.debugLog(`ContactSensorState: ${this.ContactSensor?.ContactSensorState}`)
          await this.giveDoorHint()
        }
      } else {
        this.countNoDoorSense(false)
        await this.debugWarnLog(`lockStatus state: ${toLogText(this.lockStatus)}`)
      }
    } else {
      this.countNoDoorSense(false)
    }
    if (this.lockDetails) {
      // BatteryLevel
      this.Battery.BatteryLevel = Math.min(Math.max(Number((this.lockDetails.battery * 100).toFixed()), 0), 100)
      await this.debugLog(`BatteryLevel: ${this.Battery.BatteryLevel}`)
      // StatusLowBattery
      this.Battery.StatusLowBattery = this.Battery.BatteryLevel < 15
        ? this.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_LOW
        : this.hap.Characteristic.StatusLowBattery.BATTERY_LEVEL_NORMAL
      await this.debugLog(`StatusLowBattery: ${this.Battery.StatusLowBattery}`)
      // Firmware Version
      if (this.accessory.context.currentFirmwareVersion !== this.lockDetails.currentFirmwareVersion) {
        await this.warnLog(`Firmware Version changed to Current Firmware Version: ${this.lockDetails.currentFirmwareVersion}`)
        this.accessory
          .getService(this.hap.Service.AccessoryInformation)!
          .setCharacteristic(this.hap.Characteristic.HardwareRevision, this.lockDetails.currentFirmwareVersion)
          .setCharacteristic(this.hap.Characteristic.FirmwareRevision, this.lockDetails.currentFirmwareVersion)
          .getCharacteristic(this.hap.Characteristic.FirmwareRevision)
          .updateValue(this.lockDetails.currentFirmwareVersion)
        this.accessory.context.currentFirmwareVersion = this.lockDetails.currentFirmwareVersion
      }
    }
  }

  /**
   * Parse the device status from an event of the August api
   *
   * @param at - When the event was sent, by the clock of August.
   */
  async parseEventStatus(at = Date.now()): Promise<void> {
    await this.debugLog('parseEventStatus')
    if (this.lockEvent) {
      if (this.lockEvent.state) {
        this.debugLog(`lockEvent: ${toLogText(this.lockEvent)}`)
        this.platform.augustConfig?.addSimpleProps(this.lockEvent)
        const lock = lockPosition(this.lockEvent)
        const door = doorPosition(this.lockEvent)
        if (door && door !== 'none') {
          this.countNoDoorSense(false)
        }
        // Only the bridge can have sent news about the lock or the door, so it is
        // back online. Another event can be about the bridge going offline.
        if (lock || door) {
          await this.setBridgeOffline(false, 'lock event received')
        }
        // Lock Mechanism
        if (lock === 'moving') {
          await this.debugLog(`is  ${this.lockEvent.state.unlocking
            ? 'Unlocking'
            : 'Locking'}, parseEventStatus`
            + ` lockEventState: ${JSON.stringify(this.lockEvent.state)}`)
          return
        }
        if (lock) {
          this.setLockPosition(lock)
          this.lockStateAt = at
          if (lock === 'unknown') {
            await this.warnLog(`LockCurrentState: ${this.LockMechanism?.LockCurrentState}, (UNKNOWN) parseEventStatus`
              + ` lockEvent: ${toLogText(this.lockEvent)}`)
          }
          await this.debugLog(`LockCurrentState: ${this.LockMechanism?.LockCurrentState}`)
          await this.debugLog(`LockTargetState: ${this.LockMechanism?.LockTargetState}`)
        }
        // Contact Sensor. An event that says nothing about the door changes nothing.
        // One that DoorSense is not set up leaves it to the next poll to say so.
        if (door) {
          this.setDoorPosition(door === 'none'
            ? 'unknown'
            : door)
          this.doorStateAt = at
          await this.debugLog(`ContactSensorState: ${this.ContactSensor?.ContactSensorState}`)
        }
      } else {
        await this.debugWarnLog(`lovckEvent state: ${toLogText(this.lockStatus)}`)
      }
    }
  }

  /** Tells once that the door sensor will go away. */
  private async giveNoDoorSenseHint(): Promise<void> {
    if (this.ContactSensor && !this.noDoorSenseHintGiven) {
      this.noDoorSenseHintGiven = true
      await this.infoLog('August says that DoorSense is not set up for this lock, so the door sensor shows No Response.'
        + ' If August keeps saying so for an hour, the sensor is removed from HomeKit, and its automations are lost.')
    }
  }

  /** Tells once why there is no door state. */
  private async giveDoorHint(): Promise<void> {
    if (this.ContactSensor && this.ContactSensor.ContactSensorState === undefined && !this.doorHintGiven) {
      this.doorHintGiven = true
      await this.infoLog('August does not say if the door is open or closed, so the door sensor shows No Response until it does.'
        + ' If this lock has no DoorSense, you can hide the sensor: turn on "Hide Lock\'s Contact Sensor" for it in the plugin settings.')
    }
  }

  /**
   * Shows what August said about the lock when the plugin looked for the locks,
   * a moment ago. That is all there is with a refresh rate of 0, or when the
   * request for the latest state fails.
   */
  private async firstRefresh(): Promise<void> {
    if (this.device.LockStatus) {
      await this.applyRefresh({
        ...this.device,
        LockStatus: { ...this.device.LockStatus },
      } as unknown as lockDetails)
    }
    await this.refreshStatus()
  }

  /**
   * Asks the August Home API for the latest device information.
   *
   * Used for the initial fetch in the constructor. Periodic polling is
   * driven by AugustPlatform.startPolling(), which calls applyRefresh()
   * directly with details fetched serially across all registered locks.
   *
   * On failure: returns silently. The ConnectivityManager has already
   * classified the error and (if it's a network error) put itself into
   * 'degraded' state — a probe is scheduled and the next poll cycle
   * will skip until the probe confirms recovery.
   */
  async refreshStatus(alsoWithoutPolls = false): Promise<void> {
    if (this.deviceRefreshRate === 0 && !alsoWithoutPolls) {
      await this.debugLog(`(refreshStatus) deviceRefreshRate: ${this.deviceRefreshRate}`)
      return
    }
    if (!this.platform.connectivity) {
      await this.debugLog('(refreshStatus) connectivity not initialized — skipping')
      return
    }
    const lockDetails = await this.platform.connectivity.execute(
      `refreshStatus ${this.accessory.displayName}`,
      client => client.details(this.device.lockId),
    ).catch((e: unknown) => {
      this.refreshFailed()
      throw e
    })
    if (lockDetails === undefined) {
      // Either offline, or the call failed. ConnectivityManager has the
      // state machine.
      this.refreshFailed()
      return
    }
    await this.applyRefresh(lockDetails as unknown as lockDetails)
  }

  /**
   * Apply a freshly-fetched lockDetails payload to HomeKit characteristics.
   *
   * Public so AugustPlatform.startPolling() can hand-off the result of
   * its serial details() call without going through refreshStatus()
   * (which would re-fetch).
   */
  async applyRefresh(lockDetails: lockDetails): Promise<void> {
    await this.debugSuccessLog(`(applyRefresh) lockDetails: ${toLogText(lockDetails)}`)
    this.lockDetails = lockDetails
    this.lockStatus = lockDetails.LockStatus
    const bridgeStatus = lockDetails.Bridge?.status?.current
    if (bridgeStatus === 'offline' || bridgeStatus === 'online') {
      await this.setBridgeOffline(bridgeStatus === 'offline', `August reports the bridge ${bridgeStatus}`)
    }
    await this.parseStatus()
    await this.updateHomeKitCharacteristics()
  }

  /**
   * Pushes the requested changes to the August API
   * @returns whether August carried out the command
   */
  async pushChanges(): Promise<boolean> {
    if (!this.LockMechanism) {
      await this.errorLog(`lockTargetState: ${JSON.stringify(this.LockMechanism)}`)
      return false
    }
    const targetState = this.LockMechanism.LockTargetState
    const currentState = this.LockMechanism.LockCurrentState
    // Send the command even when the lock already reports that state. The
    // reported state can be stale (an offline bridge leaves August with the
    // last state it heard), locking a locked lock is harmless, and sending
    // it either corrects the state or surfaces the real failure.
    if (targetState === currentState) {
      await this.infoLog(`HomeKit ${this.actionName(targetState)}: lock already reports ${this.stateName(currentState)}, sending anyway`)
    }

    await this.debugLog(`Making API call - Target: ${targetState}, Current: ${currentState}`)

    if (!this.platform.connectivity) {
      await this.errorLog('pushChanges: connectivity not initialized')
      return false
    }

    let sent = false
    const sentAt = Date.now()
    try {
      // throwOnOffline:true: user-initiated lock/unlock should fail
      // visibly to HomeKit when the network is down rather than
      // silently dropping the request. The ConnectivityManager
      // classifies the error and updates state, and we return false so
      // HomeKit sees a real failure.
      //
      // The manager handles auth/network failures internally
      // (rebuilds the client on auth, schedules a probe on network),
      // so the explicit retry block that used to live here is gone.
      // If the user retries the action, the manager will either be
      // recovered by then or still offline (and throw OfflineError
      // again).
      const result = await this.platform.connectivity.execute(
        `pushChanges ${this.device.lockId}`,
        async (client) => {
          if (targetState === this.hap.Characteristic.LockTargetState.UNSECURED) {
            return client.unlock(this.device.lockId)
          } else {
            return client.lock(this.device.lockId)
          }
        },
        { throwOnOffline: true },
      )
      sent = true
      const settled = await this.applyOperationResult(result)
      await this.setBridgeOffline(false, `${this.actionName(targetState).toLowerCase()} succeeded`)
      const info = result as { info?: { duration?: number }, retryCount?: number } | undefined
      const bridge = info?.info?.duration !== undefined
        ? `, bridge ${seconds(info.info.duration)}`
        : ''
      const retries = info?.retryCount
        ? `, ${info.retryCount} retries`
        : ''
      const timing = `(sent ${this.sinceCommand(sentAt)}, August replied after ${seconds(Date.now() - sentAt)}${bridge}${retries})`
      if (settled) {
        await this.successLog(`HomeKit ${this.actionName(targetState)}: ${this.stateName(this.LockMechanism.LockCurrentState)}`
          + ` ${this.sinceCommand()} ${timing}`)
      } else {
        await this.warnLog(`HomeKit ${this.actionName(targetState)}: August's reply had no lock state`
          + ` (${JSON.stringify((result as { status?: string } | undefined)?.status)}), waiting for its event ${timing}`)
      }
      await this.updateHomeKitCharacteristics()
    } catch (e: any) {
      if (/bridge is offline/i.test(e?.message ?? '')) {
        await this.setBridgeOffline(true, `${this.actionName(targetState).toLowerCase()} failed`)
      }
      await this.statusCode('pushChanges', e)
      await this.errorLog(`HomeKit ${this.actionName(targetState)} failed ${this.sinceCommand()}`
        + ` (August call took ${seconds(Date.now() - sentAt)}): ${e.message ?? e}`)
    }
    this.scheduleConfirmCheck(targetState)
    return sent
  }

  /**
   * After a failed command: set the target to the real state, so HomeKit does
   * not stay on Locking or Unlocking. This only changes what HomeKit shows,
   * nothing is sent to the lock.
   */
  private async resetTargetState(): Promise<void> {
    if (!this.LockMechanism) {
      return
    }
    const { SECURED, UNSECURED } = this.hap.Characteristic.LockCurrentState
    const { LockCurrentState } = this.LockMechanism
    if (LockCurrentState === SECURED || LockCurrentState === UNSECURED) {
      this.LockMechanism.LockTargetState = LockCurrentState
      await this.updateHomeKitCharacteristics()
    }
  }

  /**
   * Warns if the lock still isn't in the requested state CONFIRM_CHECK_MS
   * after a HomeKit command, which is how a missed or failed command shows up.
   */
  private scheduleConfirmCheck(targetState: CharacteristicValue): void {
    clearTimeout(this.confirmTimer)
    this.confirmTimer = setTimeout(() => {
      if (this.LockMechanism && this.LockMechanism.LockCurrentState !== targetState) {
        void this.warnLog(`HomeKit ${this.actionName(targetState)}: lock still reports`
          + ` ${this.stateName(this.LockMechanism.LockCurrentState)} ${seconds(CONFIRM_CHECK_MS)} after the request`)
      }
    }, CONFIRM_CHECK_MS)
  }

  /**
   * Records whether the lock's bridge is offline.
   */
  async setBridgeOffline(offline: boolean, reason: string): Promise<void> {
    if (offline === this.bridgeOffline) {
      return
    }
    this.bridgeOffline = offline
    // Coming back, the caller first takes over what it knows and then shows it
    if (offline) {
      this.forgetStates()
      this.showNoResponse()
      await this.warnLog(`Bridge offline (${reason}): showing the lock as No Response until it reconnects`)
    } else {
      await this.infoLog(`Bridge back online (${reason})`)
    }
  }

  /**
   * Called when August can no longer be reached, and when it can be again. The
   * lock can have moved in between, so its state is read before it is shown.
   */
  async connectionChanged(offline: boolean): Promise<void> {
    if (offline) {
      this.forgetStates()
      this.showNoResponse()
      return
    }
    if (!this.lockUpdateInProgress) {
      try {
        await this.refreshStatus(true)
      } catch (e: any) {
        await this.debugWarnLog(`Refresh after an outage failed: ${e?.message ?? e}`)
      }
    }
    await this.updateHomeKitCharacteristics()
  }

  /** Shows the lock and door as No Response in HomeKit. */
  private showNoResponse(): void {
    for (const [service, characteristic] of [
      [this.LockMechanism?.Service, this.hap.Characteristic.LockCurrentState],
      [this.LockMechanism?.Service, this.hap.Characteristic.LockTargetState],
      [this.ContactSensor?.Service, this.hap.Characteristic.ContactSensorState],
    ] as const) {
      service?.updateCharacteristic(characteristic, this.noResponseError())
    }
  }

  /** Whether the state of the lock cannot be known right now. */
  private get noResponse(): boolean {
    return this.bridgeOffline || this.platform.connectivity?.getState() === 'offline'
  }

  private noResponseError(): HapStatusError {
    return new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  }

  private throwIfNoResponse(): void {
    if (this.noResponse) {
      throw this.noResponseError()
    }
  }

  private actionName(targetState: CharacteristicValue): string {
    return targetState === this.hap.Characteristic.LockTargetState.UNSECURED
      ? 'Unlock'
      : 'Lock'
  }

  private stateName(currentState: CharacteristicValue): string {
    const { SECURED, UNSECURED, JAMMED } = this.hap.Characteristic.LockCurrentState
    return currentState === SECURED
      ? 'Locked'
      : currentState === UNSECURED
        ? 'Unlocked'
        : currentState === JAMMED
          ? 'Jammed'
          : 'Unknown'
  }

  /** Time since the HomeKit command arrived, e.g. "+5.2s". */
  private sinceCommand(at = Date.now()): string {
    return `+${seconds(at - (this.commandStartedAt ?? at))}`
  }

  /**
   * Sets LockCurrentState from the reply to a lock or unlock request.
   *
   * August only replies once the bridge has finished the operation, a few
   * seconds before the PubNub event arrives, so this lets HomeKit show the
   * new state sooner. A reply that says nothing, or that the lock still moves,
   * is ignored and the PubNub event updates the state as before.
   */
  async applyOperationResult(result: Parameters<typeof lockPosition>[0]): Promise<boolean> {
    const door = doorPosition(result)
    if (door === 'open' || door === 'closed') {
      this.countNoDoorSense(false)
    }
    const position = lockPosition(result)
    if (!this.LockMechanism || !position || position === 'moving') {
      await this.debugLog(`Operation result has no settled lock state: ${JSON.stringify(result?.state)}`)
      return false
    }
    this.setLockPosition(position)
    // From before the command: the first newer poll will do, but not one without a time
    this.lockStateAt ||= 1
    await this.debugLog(`LockCurrentState from operation result: ${this.LockMechanism.LockCurrentState}`)
    return position !== 'unknown'
  }

  /**
   * Updates the status for each of the HomeKit Characteristics
   */
  async updateHomeKitCharacteristics(): Promise<void> {
    await this.debugLog('updateHomeKitCharacteristics')
    // Lock Mechanism
    if (!this.noResponse && !this.device.lock?.hide_lock && this.LockMechanism?.Service) {
      // LockTargetState
      await this.updateCharacteristic(this.LockMechanism.Service, 'LockMechanism', this.hap.Characteristic.LockTargetState, this.LockMechanism.LockTargetState, 'LockTargetState')
      // LockCurrentState. Unknown is not a change to log or to remember.
      if (this.LockMechanism.LockCurrentState === this.hap.Characteristic.LockCurrentState.UNKNOWN) {
        this.LockMechanism.Service.updateCharacteristic(this.hap.Characteristic.LockCurrentState, this.LockMechanism.LockCurrentState)
      } else {
        await this.updateCharacteristic(this.LockMechanism.Service, 'LockMechanism', this.hap.Characteristic.LockCurrentState, this.LockMechanism.LockCurrentState, 'LockCurrentState', 1, 'Locked', 'Unlocked')
      }
    }
    // Battery
    // BatteryLevel
    await this.updateCharacteristic(this.Battery.Service, 'Battery', this.hap.Characteristic.BatteryLevel, this.Battery.BatteryLevel, 'BatteryLevel')
    // StatusLowBattery
    await this.updateCharacteristic(this.Battery.Service, 'Battery', this.hap.Characteristic.StatusLowBattery, this.Battery.StatusLowBattery, 'StatusLowBattery')
    // Contact Sensor
    if (!this.noResponse && !this.device.lock?.hide_contactsensor && this.ContactSensor?.Service) {
      // ContactSensorState
      if (this.ContactSensor.ContactSensorState === undefined) {
        this.ContactSensor.Service.updateCharacteristic(this.hap.Characteristic.ContactSensorState, this.noResponseError())
        return
      }
      await this.updateCharacteristic(this.ContactSensor.Service, 'ContactSensor', this.hap.Characteristic.ContactSensorState, this.ContactSensor.ContactSensorState, 'ContactSensorState', 1, 'Opened', 'Closed')
    }
  }

  async setLockTargetState(value: CharacteristicValue): Promise<void> {
    if (this.LockMechanism) {
      if (this.LockMechanism.LockTargetState !== this.LockMechanism.LockCurrentState) {
        await this.debugLog(`Set LockTargetState: ${value}`)
      } else {
        await this.debugLog(`No changes, LockTargetState: ${this.LockMechanism.LockTargetState},`
          + ` LockCurrentState: ${this.LockMechanism.LockCurrentState}`)
      }

      this.commandStartedAt = Date.now()
      await this.infoLog(`HomeKit ${this.actionName(value)} requested, lock reports ${this.stateName(this.LockMechanism.LockCurrentState)}`)
      this.accessory.context.LockMechanismLockTargetState = this.LockMechanism.LockTargetState = value

      // Hold the HomeKit write open until August has answered, so Siri sees
      // LockCurrentState change and says "Unlocked" rather than "Request
      // Sent". HomeKit gives up on a write after about 10s, so stop waiting
      // after SET_WAIT_MS and let the request finish in the background.
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = new Promise<'failed' | 'done'>(resolve => this.pendingLockUpdates.push(failed => resolve(failed
        ? 'failed'
        : 'done')))
      const timeout = new Promise<'waiting'>((resolve) => {
        timer = setTimeout(resolve, SET_WAIT_MS, 'waiting')
      })
      this.doLockUpdate.next()
      const answer = await Promise.race([done, timeout])
      clearTimeout(timer)
      if (answer === 'waiting') {
        await this.warnLog(`HomeKit ${this.actionName(value)}: no answer from August after ${seconds(SET_WAIT_MS)},`
          + ' answered HomeKit anyway and the request carries on in the background')
      }
      if (answer === 'failed') {
        throw this.noResponseError()
      }
      this.throwIfNoResponse()
    }
  }

  // Holds the PubNub status-listener unsubscribe alongside the channel
  // unsubscribe (this.pubnubUnsubscribe). Both are owned by the same
  // August instance underneath; both need to be torn down on lock
  // removal.
  private pubnubStatusUnsubscribe?: () => void
  // The August instance that owns the PubNub WebSocket for THIS lock.
  // Kept so we can register status listeners on it. Distinct from
  // platform.connectivity's August (which is for HTTP only).
  private pubnubAugust?: August

  async subscribeAugust(): Promise<void> {
    await this.debugLog('subscribeAugust')
    await this.platform.augustCredentials()
    if (this.config.credentials) {
      // Clean up any previous subscription before creating a new one.
      // This is defensive: subscribeAugust() is currently only called once
      // from the constructor, but this makes the method idempotent and safe
      // to call again in the future.
      this.tearDownPubNubSubscription()

      const normalizedCredentials = await this.platform.getNormalizedCredentials()

      // Construct an August instance manually so we can register a
      // PubNub status listener on the same instance that owns the
      // channel subscription. The previous code used the static
      // August.subscribe(), which hides the instance and made it
      // impossible to register status listeners.
      this.pubnubAugust = new August(normalizedCredentials)

      // Status listener: feed PubNub reconnect events into the
      // platform's ConnectivityManager. PubNub's WebSocket reconnects
      // seconds before HTTP polling would notice the network is back,
      // so this is the fastest signal connectivity has recovered.
      // Defensive guard around connectivity in case this method is
      // ever called before the manager is initialized.
      this.pubnubStatusUnsubscribe = this.pubnubAugust.onPubNubStatus((status: any) => {
        const category = status?.category
        if (category === 'PNConnectedCategory' || category === 'PNReconnectedCategory') {
          this.debugLog(`PubNub status: ${category} — signalling connectivity recovery`)
          this.platform.connectivity?.onPubNubReconnect()
        } else if (category === 'PNNetworkDownCategory' || category === 'PNDisconnectedCategory') {
          this.debugLog(`PubNub status: ${category}`)
        }
      })

      this.pubnubUnsubscribe = await this.pubnubAugust.subscribe(this.device.lockId, async (AugustEvent: lockEvent, timetoken: string) => {
        await this.debugLog(`AugustEvent: ${toLogText(AugustEvent)}, ${JSON.stringify(timetoken)}`)
        // Update HomeKit
        this.lockEvent = AugustEvent
        await this.parseEventStatus(eventTime(timetoken))
        await this.updateHomeKitCharacteristics()
      })
    } else {
      await this.errorLog('subscribeAugust: No credentials')
    }
  }

  /**
   * Tear down the PubNub subscription for this lock. Safe to call multiple
   * times and when no subscription exists. Called on lock removal to free
   * the PubNub instance, WebSocket connection, and listener.
   */
  tearDownPubNubSubscription(): void {
    if (this.pubnubStatusUnsubscribe) {
      try {
        this.pubnubStatusUnsubscribe()
      } catch (e: any) {
        this.debugLog(`Error tearing down PubNub status listener: ${e.message || e}`)
      }
      this.pubnubStatusUnsubscribe = undefined
    }
    if (this.pubnubUnsubscribe) {
      try {
        this.pubnubUnsubscribe()
      } catch (e: any) {
        this.debugLog(`Error tearing down PubNub subscription: ${e.message || e}`)
      }
      this.pubnubUnsubscribe = undefined
    }
    if (this.pubnubAugust) {
      try {
        this.pubnubAugust.destroy()
      } catch (e: any) {
        this.debugLog(`Error destroying PubNub August instance: ${e.message || e}`)
      }
      this.pubnubAugust = undefined
    }
  }
}
