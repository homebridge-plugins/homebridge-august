/* Copyright(C) 2026, homebridge-plugins (https://github.com/homebridge-plugins). All rights reserved.
 *
 * platform.offline.test.ts: what a lock shows when August cannot be reached
 * while Homebridge runs, and after that. Only the August API is faked.
 */
import type { API, Logging } from 'homebridge'

import type { AugustPlatformConfig } from '../src/settings.js'

import { readFileSync } from 'node:fs'

import * as hap from '@homebridge/hap-nodejs'
import August, { NetworkError } from 'august-yale'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AugustPlatform } from '../src/Platform.HAP.js'
import { AugustMatterPlatform } from '../src/platform.matter.js'

const client = vi.hoisted(() => ({
  details: vi.fn(),
  lock: vi.fn(),
  unlock: vi.fn(),
  locks: vi.fn(),
  addSimpleProps: (x: any) => {
    x.state = {
      locked: x.status === 'locked',
      unlocked: x.status === 'unlocked',
      open: x.doorState === 'open',
      closed: x.doorState === 'closed',
    }
  },
  resetTransport: vi.fn(),
  destroy: vi.fn(),
  onPubNubStatus: vi.fn(() => () => {}),
  subscribe: vi.fn(async () => () => {}),
}))

vi.mock('august-yale', () => {
  class NetworkError extends Error {}
  // eslint-disable-next-line prefer-arrow-callback
  const MockAugust: any = vi.fn(function () {
    return client
  })
  MockAugust.details = vi.fn()
  MockAugust.subscribe = vi.fn(async () => () => {})
  return {
    default: MockAugust,
    NetworkError,
    TimeoutError: class extends NetworkError {},
    AbortedError: class extends Error {},
    InvalidAuth: class extends Error {},
  }
})

vi.mock('node:fs', () => ({
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
}))

const { Accessory, Characteristic, HAPStatus, Service } = hap
const { SECURED, UNKNOWN, UNSECURED } = Characteristic.LockCurrentState
const NO_RESPONSE = HAPStatus.SERVICE_COMMUNICATION_FAILURE

/** A HAP accessory with the `context` that Homebridge adds to it. */
class PluginAccessory extends Accessory {
  context: Record<string, any> = {}
}

function details(status: string, doorState = 'closed') {
  return {
    battery: 0.5,
    LockStatus: { status, doorState },
  }
}

describe('august cannot be reached while homebridge runs', () => {
  let listeners: Record<string, () => Promise<void> | void>
  let api: API
  let log: Logging
  const config = {
    platform: 'August',
    name: 'August',
    credentials: {
      augustId: 'test@example.com',
      password: 'secret',
      installId: 'id',
      isValidated: true,
    },
    options: { logging: 'standard', refreshRate: 30 },
  } as AugustPlatformConfig

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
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
    vi.mocked(readFileSync).mockReturnValue(JSON.stringify({
      version: '1.0.0',
      platforms: [config],
    }))
    vi.mocked(August.details).mockResolvedValue({
      lockId: 'lock-1',
      LockName: 'Front Door',
      skuNumber: 'SKU',
      SerialNumber: 'SN123',
    } as any)
    client.details.mockReset().mockImplementation(async () => details('locked'))
    client.locks.mockReset().mockResolvedValue({})
  })

  afterEach(() => {
    listeners.shutdown()
    vi.useRealTimers()
  })

  function internetFails() {
    const fail = async () => {
      throw new NetworkError('getaddrinfo ENOTFOUND')
    }
    client.details.mockImplementation(fail)
    client.locks.mockImplementation(fail)
  }

  function internetIsBack(status: string, doorState?: string) {
    client.details.mockImplementation(async () => details(status, doorState))
    client.locks.mockResolvedValue({})
  }

  describe('in homekit', () => {
    let accessory: PluginAccessory

    async function start() {
      const platform = new AugustPlatform(log, config, api)
      await listeners.didFinishLaunching()
      await vi.advanceTimersByTimeAsync(0)
      accessory = platform.accessories[0] as unknown as PluginAccessory
    }

    const characteristics = () => {
      const lock = accessory.getService(Service.LockMechanism)!
      return [
        lock.getCharacteristic(Characteristic.LockCurrentState),
        lock.getCharacteristic(Characteristic.LockTargetState),
        accessory.getService(Service.ContactSensor)!.getCharacteristic(Characteristic.ContactSensorState),
      ]
    }

    /** Lock state, target state and door: what HomeKit gets when it asks, a value or an error. */
    const shown = () => Promise.all(characteristics().map(x => x.handleGetRequest().catch((status: unknown) => status)))

    it('shows no response once it is sure, and the real state when august is back', async () => {
      await start()
      expect(await shown()).toEqual([SECURED, SECURED, 0])

      internetFails()
      await vi.advanceTimersByTimeAsync(31_000)
      expect(client.details).toHaveBeenCalledTimes(2)
      // One failed poll is not enough
      expect(await shown()).toEqual([SECURED, SECURED, 0])

      await vi.advanceTimersByTimeAsync(6_000)
      expect(await shown()).toEqual([NO_RESPONSE, NO_RESPONSE, NO_RESPONSE])
      expect(characteristics().map(x => x.statusCode)).toEqual([NO_RESPONSE, NO_RESPONSE, NO_RESPONSE])

      // The lock moved in the meantime
      internetIsBack('unlocked', 'open')
      await vi.advanceTimersByTimeAsync(12_000)
      expect(await shown()).toEqual([UNSECURED, UNSECURED, 1])
      expect(characteristics().map(x => x.value)).toEqual([UNSECURED, UNSECURED, 1])
      expect(client.lock).not.toHaveBeenCalled()
      expect(client.unlock).not.toHaveBeenCalled()
    })

    it('takes the error away again when nothing changed in the meantime', async () => {
      await start()
      internetFails()
      await vi.advanceTimersByTimeAsync(37_000)
      internetIsBack('locked')
      await vi.advanceTimersByTimeAsync(12_000)

      expect(await shown()).toEqual([SECURED, SECURED, 0])
      expect(characteristics().map(x => x.statusCode)).toEqual([0, 0, 0])
    })

    it('fails a command at once, and sends nothing later', async () => {
      await start()
      internetFails()
      await vi.advanceTimersByTimeAsync(37_000)
      const write = characteristics()[1].handleSetRequest(UNSECURED).catch((status: unknown) => status)
      await vi.advanceTimersByTimeAsync(200)
      expect(await write).toBe(NO_RESPONSE)

      internetIsBack('locked')
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await shown()).toEqual([SECURED, SECURED, 0])
      expect(client.unlock).not.toHaveBeenCalled()
    })

    it('shows a new lock as unknown until its state was read, not as locked', async () => {
      client.details.mockImplementation(async () => details('unknown'))
      await start()
      expect((await shown())[0]).toBe(UNKNOWN)

      client.details.mockImplementation(async () => details('locked'))
      await vi.advanceTimersByTimeAsync(31_000)
      expect((await shown())[0]).toBe(SECURED)
    })
  })

  describe('in matter', () => {
    const matter = {
      uuid: {
        generate: (id: string) => id,
      },
      deviceTypes: { DoorLock: {} },
      types: {
        DoorLock: {
          LockState: { NotFullyLocked: 0, Locked: 1, Unlocked: 2 },
        },
      },
      registerPlatformAccessories: vi.fn(async () => {}),
      unregisterPlatformAccessories: vi.fn(async () => {}),
      updateAccessoryState: vi.fn<(uuid: string, cluster: string, state: object) => Promise<void>>(async () => {}),
    }
    const pushed = () => matter.updateAccessoryState.mock.calls
      .filter(([, cluster]) => cluster !== 'powerSource')
      .map(([, , state]) => state)

    it('shows the lock as not reachable once it is sure, until august is back', async () => {
      Object.assign(api, { matter })
      void new AugustMatterPlatform(log, config, api)
      await listeners.didFinishLaunching()
      await vi.advanceTimersByTimeAsync(0)
      // Not known at first, as the search for the locks did not say it here
      expect(pushed()).toEqual([
        { lockState: 0 },
        { lockState: 1 },
      ])
      matter.updateAccessoryState.mockClear()

      internetFails()
      await vi.advanceTimersByTimeAsync(31_000)
      expect(pushed()).toEqual([])
      await vi.advanceTimersByTimeAsync(6_000)
      expect(pushed()).toEqual([
        { reachable: false },
      ])
      matter.updateAccessoryState.mockClear()

      // The state comes first: the lock moved in the meantime
      internetIsBack('unlocked')
      await vi.advanceTimersByTimeAsync(12_000)
      expect(pushed()).toEqual([
        { lockState: 2 },
        { lockState: 2 },
        { reachable: true },
      ])
      expect(client.lock).not.toHaveBeenCalled()
      expect(client.unlock).not.toHaveBeenCalled()
    })

    describe('a saved lock that is missing from the answer of august', () => {
      it.each([
        ['the first search', 0],
        ['a later search', 1],
      ])('stays, not known and not reachable, after %s', async (_name, failures) => {
        for (let i = 0; i < failures; i++) {
          vi.mocked(August.details).mockRejectedValueOnce(new NetworkError('getaddrinfo ENOTFOUND'))
        }
        Object.assign(api, { matter })
        const platform = new AugustMatterPlatform(log, config, api)
        platform.configureMatterAccessory({
          UUID: 'lock-1',
          displayName: 'Front Door',
          context: { lockId: 'lock-1' },
        } as any)
        platform.configureMatterAccessory({
          UUID: 'lock-2',
          displayName: 'Back Door',
          context: { lockId: 'lock-2' },
        } as any)
        await listeners.didFinishLaunching()
        await vi.advanceTimersByTimeAsync(3_600_000)

        const last = (id: string, key: string) => matter.updateAccessoryState.mock.calls
          .filter(([uuid]) => uuid === id)
          .map(([, , state]) => (state as Record<string, unknown>)[key])
          .filter(x => x !== undefined)
          .at(-1)
        expect(August.details).toHaveBeenCalledTimes(failures + 1)
        expect(last('lock-1', 'lockState')).toBe(1)
        expect(last('lock-2', 'lockState')).toBe(0)
        expect(last('lock-2', 'reachable')).toBe(false)
        expect(matter.unregisterPlatformAccessories).not.toHaveBeenCalled()
        expect(platform.matterAccessories.has('lock-2')).toBe(true)
      })
    })

    describe('a saved lock, when august cannot be reached at the start', () => {
      const pushedFor = (id: string) => matter.updateAccessoryState.mock.calls
        .filter(([uuid, cluster]) => uuid === id && cluster !== 'powerSource')
        .map(([, , state]) => state)

      async function start() {
        Object.assign(api, { matter })
        const platform = new AugustMatterPlatform(log, config, api)
        platform.configureMatterAccessory({ UUID: 'lock-1', displayName: 'Front Door' } as any)
        matter.updateAccessoryState.mockClear()
        await listeners.didFinishLaunching()
        await vi.advanceTimersByTimeAsync(0)
      }

      it('is not known and not reachable, until august is back', async () => {
        vi.mocked(August.details).mockRejectedValueOnce(new NetworkError('getaddrinfo ENOTFOUND'))
        await start()
        expect(pushedFor('lock-1')).toEqual([
          { lockState: 0 },
          { reachable: false },
        ])
        matter.updateAccessoryState.mockClear()

        await vi.advanceTimersByTimeAsync(6_000)
        const states = pushedFor('lock-1')
        expect(states).toContainEqual({ lockState: 1 })
        expect(states.filter(x => 'reachable' in x)).toEqual([
          { reachable: true },
        ])
      })

      it('is also not known when the settings have no account', async () => {
        const { credentials } = config
        config.credentials = undefined
        await start()
        config.credentials = credentials
        expect(pushedFor('lock-1')).toEqual([
          { lockState: 0 },
          { reachable: false },
        ])
      })

      it('is not shown as not reachable when august answers', async () => {
        await start()
        expect(pushedFor('lock-1')).toContainEqual({ lockState: 1 })
        expect(pushedFor('lock-1')).not.toContainEqual({ reachable: false })
      })
    })
  })
})
