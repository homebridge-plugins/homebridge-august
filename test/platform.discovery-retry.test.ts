/* Copyright(C) 2026, homebridge-plugins (https://github.com/homebridge-plugins). All rights reserved.
 *
 * platform.discovery-retry.test.ts: what happens when August cannot be reached
 * at startup, for example because Homebridge was back before the internet.
 */
import type { API, Logging } from 'homebridge'

import type { AugustPlatformConfig } from '../src/settings.js'

import { readFileSync } from 'node:fs'

import * as hap from '@homebridge/hap-nodejs'
import August from 'august-yale'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LockMechanism } from '../src/devices/lock.js'
import { AugustPlatform } from '../src/Platform.HAP.js'
import { AugustMatterPlatform } from '../src/platform.matter.js'

vi.mock('august-yale', () => {
  // eslint-disable-next-line prefer-arrow-callback
  const MockAugust: any = vi.fn().mockImplementation(function () {
    return {
      destroy: vi.fn(),
      end: vi.fn(),
    }
  })
  MockAugust.details = vi.fn()
  MockAugust.authorize = vi.fn()
  MockAugust.validate = vi.fn()
  return { default: MockAugust }
})

vi.mock('node:fs', () => ({
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
}))

vi.mock('../src/devices/lock.js', () => ({
  // eslint-disable-next-line prefer-arrow-callback
  LockMechanism: vi.fn().mockImplementation(function () {
    return {
      tearDownPubNubSubscription: vi.fn(),
    }
  }),
}))

const { Accessory, Characteristic, Service } = hap
const { SECURED, UNSECURED } = Characteristic.LockTargetState

const locks = [
  { lockId: 'lock-1', LockName: 'Front Door' },
  { lockId: 'lock-2', LockName: 'Back Door' },
]
const networkError = () => new Error('getaddrinfo ENOTFOUND')

/** A HAP accessory with the `context` that Homebridge adds to it. */
class PluginAccessory extends Accessory {
  context = {}
}

describe('august cannot be reached at startup', () => {
  let platform: AugustPlatform
  let listeners: Record<string, () => Promise<void> | void>
  let log: Logging
  let api: API

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.mocked(August.details).mockReset()

    listeners = {}
    log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      success: vi.fn(),
    } as any
    api = {
      hap,
      user: {
        configPath: () => '/mock/config.json',
      },
      on: (event: string, listener: () => void) => {
        listeners[event] = listener
      },
      platformAccessory: PluginAccessory,
      registerPlatformAccessories: vi.fn(),
      updatePlatformAccessories: vi.fn(),
      unregisterPlatformAccessories: vi.fn(),
    } as unknown as API
    const config = {
      platform: 'August',
      name: 'August',
      credentials: {
        augustId: 'test@example.com',
        password: 'secret',
        installId: 'id',
        isValidated: true,
      },
      options: { logging: 'standard' },
    } as AugustPlatformConfig
    vi.mocked(readFileSync).mockReturnValue(JSON.stringify({
      version: '1.0.0',
      platforms: [config],
    }))
    platform = new AugustPlatform(log, config, api)
  })

  afterEach(() => {
    listeners.shutdown()
    vi.useRealTimers()
  })

  function restoredLock() {
    const accessory = new PluginAccessory('Front Door', hap.uuid.generate('lock-1'))
    accessory.addService(Service.LockMechanism).updateCharacteristic(Characteristic.LockTargetState, SECURED)
    accessory.addService(Service.ContactSensor)
    return accessory
  }

  it('looks for the locks again with growing waits, and sets each one up once', async () => {
    vi.mocked(August.details)
      .mockRejectedValueOnce(networkError())
      .mockRejectedValueOnce(networkError())
      .mockResolvedValue(locks as any)
    const polling = vi.spyOn(platform, 'startPolling')

    await listeners.didFinishLaunching()
    expect(August.details).toHaveBeenCalledTimes(1)
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Trying again in 5 seconds'))
    expect(polling).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(5_000)
    expect(August.details).toHaveBeenCalledTimes(2)
    // The same error is not repeated in the normal log
    expect(log.error).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(9_000)
    expect(August.details).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(August.details).toHaveBeenCalledTimes(3)
    expect(LockMechanism).toHaveBeenCalledTimes(2)
    expect(api.registerPlatformAccessories).toHaveBeenCalledTimes(2)
    expect(polling).toHaveBeenCalledTimes(1)

    platform.stopPolling()
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(August.details).toHaveBeenCalledTimes(3)
    expect(LockMechanism).toHaveBeenCalledTimes(2)
  })

  it.each([
    undefined,
    [
      { lockId: 'lock-1' },
    ],
  ])('never writes the secrets of a lock to the debug log (%#)', async (devices) => {
    vi.mocked(August.details).mockResolvedValue(locks.map(x => ({ ...x, remoteOperateSecret: 'private-1' })) as any)
    platform.config.options = { logging: 'debug', devices } as any
    platform.platformLogging = 'debug'

    await listeners.didFinishLaunching()

    const said = [
      log.info,
      log.warn,
      log.error,
      log.debug,
      log.success,
    ]
      .flatMap(x => vi.mocked(x).mock.calls)
      .join('\n')
    expect(said).toContain('Front Door')
    expect(said).not.toContain('private-1')
  })

  it('stops when homebridge shuts down', async () => {
    vi.mocked(August.details).mockRejectedValue(networkError())
    await listeners.didFinishLaunching()
    listeners.shutdown()

    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(August.details).toHaveBeenCalledTimes(1)
  })

  it('does not start a new wait when homebridge shuts down during a try', async () => {
    let fail!: (e: Error) => void
    vi.mocked(August.details).mockImplementation(() => new Promise((_resolve, reject) => {
      fail = reject
    }))
    const launched = listeners.didFinishLaunching()
    await vi.advanceTimersByTimeAsync(0)
    listeners.shutdown()
    fail(networkError())
    await launched

    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(August.details).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a refused login', 403, 1],
    ['an expired login', 401, 1],
    ['too many requests', 429, 2],
    ['a server error', 500, 2],
  ])('after %s (%i), asks %i time(s) in the first seconds', async (_name, statusCode, times) => {
    const message = statusCode === 401
      ? 'GET failed with: 401'
      : 'some message'
    vi.mocked(August.details).mockRejectedValue(Object.assign(new Error(message), { statusCode }))
    await listeners.didFinishLaunching()
    platform.stopPolling()

    await vi.advanceTimersByTimeAsync(5_000)
    expect(August.details).toHaveBeenCalledTimes(times)
    expect(August.authorize).toHaveBeenCalledTimes(statusCode === 401
      ? 1
      : 0)
  })

  it('does not search again when a lock could not be set up', async () => {
    vi.mocked(August.details).mockResolvedValue(locks as any)
    vi.mocked(LockMechanism).mockImplementationOnce(() => {
      throw new Error('setup failed')
    })
    await listeners.didFinishLaunching()

    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(LockMechanism).toHaveBeenCalledTimes(1)
    expect(August.details).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['hap', AugustPlatform],
    ['matter', AugustMatterPlatform],
  ])('refuses commands for a restored lock until it works (%s)', async (_name, Platform) => {
    platform = new Platform(log, { ...platform.config }, api)
    vi.mocked(August.details).mockRejectedValue(networkError())
    const accessory = restoredLock()
    await platform.configureAccessory(accessory)
    const target = accessory.getService(Service.LockMechanism)!.getCharacteristic(Characteristic.LockTargetState)
    const door = accessory.getService(Service.ContactSensor)!.getCharacteristic(Characteristic.ContactSensorState)

    // While the first search runs, the last known state is still fine to show
    await expect(target.handleGetRequest()).resolves.toBe(SECURED)
    await expect(target.handleSetRequest(UNSECURED)).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)

    await listeners.didFinishLaunching()
    await expect(target.handleGetRequest()).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    await expect(door.handleGetRequest()).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    await expect(target.handleSetRequest(UNSECURED)).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
  })

  it.each([
    [
      'is no longer in the account',
      () => vi.mocked(August.details).mockResolvedValue(locks[1] as any),
    ],
    [
      'waits for a verification code',
      () => {
        platform.config.credentials!.isValidated = false
      },
    ],
    [
      'has no account in the settings',
      () => {
        platform.config.credentials = undefined
      },
    ],
    [
      'could not be set up',
      () => {
        vi.mocked(August.details).mockResolvedValue(locks as any)
        vi.mocked(LockMechanism).mockImplementationOnce(() => {
          throw new Error('setup failed')
        })
      },
    ],
  ])('shows a restored lock that %s as no response, and keeps it', async (_name, prepare) => {
    prepare()
    const accessory = restoredLock()
    await platform.configureAccessory(accessory as any)
    await listeners.didFinishLaunching()

    const lock = accessory.getService(Service.LockMechanism)!
    for (const state of [
      lock.getCharacteristic(Characteristic.LockCurrentState),
      lock.getCharacteristic(Characteristic.LockTargetState),
      accessory.getService(Service.ContactSensor)!.getCharacteristic(Characteristic.ContactSensorState),
    ]) {
      await expect(state.handleGetRequest()).rejects.toBe(hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    }
    expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled()
  })
})
