/* Copyright(C) 2021-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * setting.ts: homebridge-august.
 */
import type { PlatformConfig } from 'homebridge'
/**
 * This is the name of the platform that users will use to register the plugin in the Homebridge config.json
 */
export const PLATFORM_NAME = 'August'

/**
 * This must match the name of your plugin as defined the package.json
 */
export const PLUGIN_NAME = 'homebridge-august'

// Config
export interface AugustPlatformConfig extends PlatformConfig {
  credentials?: credentials
  options?: options
}

export interface credentials {
  apiKey?: string
  pnSubKey?: string
  installId: string
  augustId: string // Phone must be formatted +[countrycode][number]
  password: string
  countryCode: string
  brand?: string // august | yale_access | yale_home | yale_global | yale_august
  validateCode?: string
  isValidated?: boolean
}

export interface options {
  devices?: devicesConfig[]
  excludeLockIds?: string[]
  allowInvalidCharacters?: boolean
  refreshRate?: number
  updateRate?: number
  pushRate?: number
  logging?: string
  disableCountryCodeNormalization?: boolean
  disableMatter?: boolean
}

export interface device {
  LockName: string
  Type: number
  Created: string
  Updated: string
  LockId: string
  HouseID: string
  HouseName: string
  Calibrated: boolean
  timeZone: string
  battery: number
  batteryInfo: BatteryInfo
  doorStateOpenTimeout: number
  hostLockInfo: HostLockInfo
  supportsEntryCodes: boolean
  remoteOperateSecret: string
  skuNumber: string
  macAddress: string
  SerialNumber: string
  LockStatus: LockStatus
  currentFirmwareVersion: string
  homeKitEnabled: boolean
  zWaveEnabled: boolean
  isGalileo: boolean
  Bridge: Bridge
  parametersToSet: Record<string, unknown>
  users: Record<string, unknown>
  pubsubChannel: string
  ruleHash: unknown
  cameras: unknown[]
  lockId: string
}

export interface BatteryInfo {
  level: number
  warningState: string
  infoUpdatedDate: string
  lastChangeDate: string
  lastChangeVoltage: number
}

export interface HostLockInfo {
  serialNumber: string
  manufacturer: string
  productID: number
  productTypeID: number
}

export interface LockStatus {
  status: string
  dateTime: string
  isLockStatusChanged: boolean
  valid: boolean
  doorState: string
}

export interface Bridge {
  _id: string
  mfgBridgeID: string
  deviceModel: string
  firmwareVersion: string
  operative: boolean
  status: Status
  locks: Lock[]
  hyperBridge: boolean
}

export interface Status {
  current: string
  lastOffline: string
  updated: string
  lastOnline: string
}

export interface Lock {
  _id: string
  LockID: string
  macAddress: string
}

export interface devicesConfig extends device {
  configLockName?: string
  lockId: string
  lock?: lock
  overrideHomeKitEnabled: boolean
  hide_device?: boolean
  external?: boolean
  logging?: string
  refreshRate?: number
  updateRate?: number
  pushRate?: number
  firmware?: string
}

export interface lock {
  hide_lock?: boolean
  hide_contactsensor?: boolean
}

export interface lockDetails {
  lockName: string
  battery: number
  LockStatus: lockStatus
  currentFirmwareVersion: string
  // Absent for locks without a separate bridge (Wi-Fi locks)
  Bridge?: Bridge
}

export interface lockStatus {
  lockId: string
  status: string
  doorState: string
  // When August got this state
  dateTime?: string
  state: state
}

export interface state {
  unlocked: boolean
  locked: boolean
  locking: boolean
  unlocking: boolean
  open: boolean
  closed: boolean
}

export interface lockEvent {
  remoteEvent?: boolean
  status: string
  info?: info
  callingUserID?: string
  doorState: string
  state: stateEvent
  lockID: string
  lockId: string
}

export interface stateEvent {
  locked: boolean
  unlocked: boolean
  locking: boolean
  unlocking: boolean
  open?: boolean
  closed?: boolean
}

export interface info {
  action: string
  startTime: Date
  context: {
    transactionID: string
    startDate: Date
    retryCount: number
  }
  lockType: string
  serialNumber: string
  rssi: number
  wlanRSSI: number
  wlanSNR: number
  duration: number
  lockID: string
  bridgeID: string
}

/**
 * The largest delay a Node timer can hold, because it is stored in a signed
 * 32-bit integer. Roughly 24.85 days.
 */
export const MAX_TIMER_MS = 2147483647

/** The longest wait after August refused polls. Each refusal in a row doubles the wait, up to this. */
export const MAX_REFUSED_WAIT_MS = 600_000

/** How long August must keep saying that DoorSense is not set up, before the door sensor is removed. */
export const NO_DOORSENSE_WAIT_MS = 3_600_000

/**
 * Keep a computed delay inside the range a Node timer can represent.
 *
 * Going over the limit does not throw. Node prints a TimeoutOverflowWarning and
 * quietly sets the delay to 1 ms, so a timer meant to fire in weeks fires a
 * thousand times a second instead - which for a polling loop means hammering
 * the service it polls.
 *
 * Clamping means a delay longer than 24.85 days simply fires at 24.85 days,
 * which for every setting here is early rather than wrong.
 */
export function safeTimerMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) {
    return 1
  }
  return Math.min(Math.floor(ms), MAX_TIMER_MS)
}
