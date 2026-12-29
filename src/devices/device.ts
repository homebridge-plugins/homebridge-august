import type { API, CharacteristicValue, HAP, Logging, PlatformAccessory, Service } from 'homebridge'

/* Copyright(C) 2021-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * device.ts: homebridge-august.
 */
import type { AugustPlatform } from '../Platform.HAP.js'
import type { AugustPlatformConfig, device, devicesConfig } from '../settings.js'

export abstract class deviceBase {
  public readonly api: API
  public readonly log: Logging
  public readonly config!: AugustPlatformConfig
  protected readonly hap: HAP

  // Config
  protected deviceLogging!: string
  protected deviceRefreshRate!: number
  protected deviceUpdateRate!: number
  protected devicePushRate!: number
  protected deviceFirmwareVersion!: string

  constructor(
    protected readonly platform: AugustPlatform,
    protected accessory: PlatformAccessory,
    protected device: device & devicesConfig,
  ) {
    this.api = this.platform.api
    this.log = this.platform.log
    this.config = this.platform.config
    this.hap = this.api.hap

    this.getDeviceLogSettings(device)
    this.getDeviceRateSettings(device)
    this.getDeviceConfigSettings(device)
    this.getDeviceContext(accessory, device)

    // Set accessory information
    accessory
      .getService(this.hap.Service.AccessoryInformation)!
      .setCharacteristic(this.hap.Characteristic.Manufacturer, 'August Home Inc.')
      .setCharacteristic(this.hap.Characteristic.AppMatchingIdentifier, 'id648730592')
      .setCharacteristic(this.hap.Characteristic.Name, accessory.displayName)
      .setCharacteristic(this.hap.Characteristic.ConfiguredName, accessory.displayName)
      .setCharacteristic(this.hap.Characteristic.Model, device.skuNumber)
      .setCharacteristic(this.hap.Characteristic.ProductData, device.lockId)
      .setCharacteristic(this.hap.Characteristic.SerialNumber, device.SerialNumber)
      .setCharacteristic(this.hap.Characteristic.FirmwareRevision, this.deviceFirmwareVersion)
      .getCharacteristic(this.hap.Characteristic.FirmwareRevision)
      .updateValue(this.deviceFirmwareVersion)
  }

  async getDeviceLogSettings(device: devicesConfig): Promise<void> {
    // The config UI saves 'default' for "use the plugin logging level", which
    // must inherit exactly as a missing value always has.
    const deviceLogging = device.logging === 'default'
      ? undefined
      : device.logging
    this.deviceLogging = deviceLogging ?? this.platform.platformLogging ?? 'standard'
    const logging = deviceLogging
      ? 'Device Config'
      : this.platform.platformLogging ? 'Platform Config' : 'Default'
    await this.debugLog(`Using ${logging} Logging: ${this.deviceLogging}`)
  }

  async getDeviceRateSettings(device: devicesConfig): Promise<void> {
    // Set all rate properties synchronously before any await
    // This is critical because the constructor cannot await this method,
    // so only code before the first await is guaranteed to run before
    // the LockMechanism constructor uses these values.
    this.deviceRefreshRate = device.refreshRate ?? this.platform.platformRefreshRate ?? 30
    this.deviceUpdateRate = device.updateRate ?? this.platform.platformUpdateRate ?? 5
    this.devicePushRate = device.pushRate ?? this.platform.platformPushRate ?? 0.1

    // Log after all assignments are complete
    const refreshRate = device.refreshRate
      ? 'Device Config'
      : this.platform.platformRefreshRate ? 'Platform Config' : 'Default'
    await this.debugLog(`Using ${refreshRate} refreshRate: ${this.deviceRefreshRate}`)
    const updateRate = device.updateRate
      ? 'Device Config'
      : this.platform.platformUpdateRate ? 'Platform Config' : 'Default'
    await this.debugLog(`Using ${updateRate} updateRate: ${this.deviceUpdateRate}`)
    const pushRate = device.pushRate
      ? 'Device Config'
      : this.platform.platformPushRate ? 'Platform Config' : 'Default'
    await this.debugLog(`Using ${pushRate} pushRate: ${this.devicePushRate}`)
  }

  async getDeviceConfigSettings(device: devicesConfig): Promise<void> {
    const deviceConfig: Record<string, unknown> = {}
    const properties = [
      'logging',
      'refreshRate',
      'updateRate',
      'pushRate',
      'overrideHomeKitEnabled',
      'external',
    ] as const
    const rec = device as unknown as Record<string, unknown>
    properties.forEach((prop) => {
      if (rec[prop] !== undefined) {
        deviceConfig[prop] = rec[prop]
      }
    })
    if (Object.keys(deviceConfig).length !== 0) {
      this.infoLog(`Config: ${JSON.stringify(deviceConfig)}`)
    }
  }

  async getDeviceContext(accessory: PlatformAccessory, device: devicesConfig): Promise<void> {
    const deviceFirmwareVersion = device.firmware ?? device.currentFirmwareVersion ?? this.platform.version ?? '0.0.0'
    const version = deviceFirmwareVersion.toString()
    this.debugLog(`Firmware Version: ${version.replace(/^V|-.*$/g, '')}`)
    if (version?.includes('.') === false) {
      const replace = version?.replace(/^V|-.*$/g, '')
      const match = replace?.match(/./g)
      const validVersion = match?.join('.')
      this.deviceFirmwareVersion = validVersion ?? '0.0.0'
    } else {
      this.deviceFirmwareVersion = version.replace(/^V|-.*$/g, '') ?? '0.0.0'
    }
    accessory
      .getService(this.hap.Service.AccessoryInformation)!
      .setCharacteristic(this.hap.Characteristic.HardwareRevision, this.deviceFirmwareVersion)
      .setCharacteristic(this.hap.Characteristic.SoftwareRevision, this.deviceFirmwareVersion)
      .setCharacteristic(this.hap.Characteristic.FirmwareRevision, this.deviceFirmwareVersion)
      .getCharacteristic(this.hap.Characteristic.FirmwareRevision)
      .updateValue(this.deviceFirmwareVersion)
    this.debugSuccessLog(`deviceFirmwareVersion: ${this.deviceFirmwareVersion}`)
  }

  /**
   * Updates the value of a HomeKit characteristic and logs the change.
   *
   * This function updates the specified characteristic of a given service with a new value.
   * It also logs the updated value and the context before and after the update for debugging purposes.
   *
   * @param Service - The HomeKit service that contains the characteristic to be updated.
   * @param ServiceName - The name of the service being updated.
   * @param Characteristic - The specific characteristic to be updated.
   * @param CharacteristicValue - The new value to set for the characteristic. If undefined, the function logs the value and returns without updating.
   * @param CharacteristicName - The name of the characteristic being updated, used for logging purposes.
   * @param Value - The value to compare against to determine the status.
   * @param StatusMatch - The status message to log if the characteristic value matches the provided value.
   * @param StatusDoesNotMatch - The status message to log if the chxaracteristic value does not match the provided value.
   * @return void
   */
  async updateCharacteristic(
    Service: Service,
    ServiceName: string,
    Characteristic: any,
    CharacteristicValue: CharacteristicValue,
    CharacteristicName: string,
    Value?: CharacteristicValue,
    StatusMatch?: string,
    StatusDoesNotMatch?: string,
  ): Promise<void> {
    if (CharacteristicValue === undefined) {
      await this.debugLog(`${CharacteristicName}: ${CharacteristicValue}`)
    } else {
      const contextKey = `${ServiceName}${CharacteristicName}`
      await this.debugWarnLog(`context before: ${this.accessory.context[contextKey]}`)
      const contextBefore = this.accessory.context[contextKey]
      this.accessory.context[contextKey] = CharacteristicValue
      await this.debugWarnLog(`context after: ${this.accessory.context[contextKey]}`)
      await this.debugLog(`updateCharacteristic ${CharacteristicName}: ${CharacteristicValue} (${CharacteristicValue === Value
        ? StatusMatch
        : StatusDoesNotMatch})`)
      // Always pushed, as HomeKit can still hold an error. Its controllers are
      // only told when the value is another one.
      Service.updateCharacteristic(Characteristic, CharacteristicValue)
      if (contextBefore !== CharacteristicValue) {
        // Only log state change messages when we had a prior known value (not initial discovery)
        if (contextBefore !== undefined && StatusMatch && StatusDoesNotMatch) {
          await this.infoLog(`was ${CharacteristicValue === Value
            ? StatusMatch
            : StatusDoesNotMatch}`)
        }
      }
    }
  }

  async statusCode(action: string, error: { message: string }): Promise<void> {
    const statusCodeString = error.message || '' // Convert statusCode to a string, handle undefined/null

    // Check if the error is an AggregateError or doesn't contain a status code
    if (error.constructor?.name === 'AggregateError' || !/^\d{3}/.test(statusCodeString)) {
      await this.debugErrorLog(`${action} failed with ${error.constructor?.name || 'Error'}: ${statusCodeString}`)
      return
    }

    const statusCode = statusCodeString.slice(0, 3)
    const logMap: Record<string, string> = {
      100: `Command successfully sent, statusCode: ${statusCodeString}`,
      200: `Request successful, statusCode: ${statusCodeString}`,
      400: `Bad Request, statusCode: ${statusCodeString}`,
      422: `Unprocessable Entity - The request was well-formed but could not be processed. This may indicate the lock is in an invalid state or the operation is not allowed at this time, statusCode: ${statusCodeString}`,
      429: `Too Many Requests, exceeded the number of requests allowed for a given time window, statusCode: ${statusCodeString}`,
    }
    const logMessage = logMap[statusCode]
      ?? `Unknown statusCode: ${statusCodeString}, Submit Bugs Here: https://tinyurl.com/AugustYaleBug`
    await this.debugLog(logMessage)
    if (!logMap[statusCode]) {
      await this.debugErrorLog(`failed ${action}, Error: ${error}`)
    }
  }

  /**
   * Logging for Device
   */
  async infoLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      this.log.info(`Lock: ${this.accessory.displayName}`, String(...log))
    }
  }

  async successLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      this.log.success(`Lock: ${this.accessory.displayName}`, String(...log))
    }
  }

  async debugSuccessLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      if (this.deviceLogging === 'debugMode') {
        this.log.debug(`Lock: ${this.accessory.displayName}`, String(...log))
      } else if (this.deviceLogging === 'debug') {
        this.log.success(`[DEBUG] Lock: ${this.accessory.displayName}`, String(...log))
      }
    }
  }

  async warnLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      this.log.warn(`Lock: ${this.accessory.displayName}`, String(...log))
    }
  }

  async debugWarnLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      if (this.deviceLogging === 'debugMode') {
        this.log.debug(`Lock: ${this.accessory.displayName}`, String(...log))
      } else if (this.deviceLogging === 'debug') {
        this.log.warn(`[DEBUG] Lock: ${this.accessory.displayName}`, String(...log))
      }
    }
  }

  async errorLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      this.log.error(`Lock: ${this.accessory.displayName}`, String(...log))
    }
  }

  async debugErrorLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      if (this.deviceLogging === 'debugMode') {
        this.log.debug(`Lock: ${this.accessory.displayName}`, String(...log))
      } else if (this.deviceLogging === 'debug') {
        this.log.error(`[DEBUG] Lock: ${this.accessory.displayName}`, String(...log))
      }
    }
  }

  async debugLog(...log: any[]): Promise<void> {
    if (await this.enablingDeviceLogging()) {
      if (this.deviceLogging === 'debug') {
        this.log.info(`[DEBUG] Lock: ${this.accessory.displayName}`, String(...log))
      } else if (this.deviceLogging === 'debugMode') {
        this.log.debug(`Lock: ${this.accessory.displayName}`, String(...log))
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
    return this.deviceLogging === 'debugMode' || this.deviceLogging === 'debug'
  }

  async enablingDeviceLogging(): Promise<boolean> {
    return this.deviceLogging === 'debugMode' || this.deviceLogging === 'debug' || this.deviceLogging === 'standard'
  }
}
