/* Copyright(C) 2021-2024, donavanbecker (https://github.com/donavanbecker). All rights reserved.
 *
 * platform.matter.test.ts: homebridge-august Matter platform tests.
 */
import type { API, Logging, MatterAccessory, PlatformAccessory } from 'homebridge'

import type { AugustPlatformConfig } from '../src/settings.js'

import { readFileSync } from 'node:fs'
import { inspect } from 'node:util'

import August from 'august-yale'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AugustMatterPlatform } from '../src/platform.matter.js'

// Mock the august-yale module
vi.mock('august-yale', () => {
  // eslint-disable-next-line prefer-arrow-callback
  const MockAugust = vi.fn().mockImplementation(function () {
    return {
      end: vi.fn(),
      lock: vi.fn().mockResolvedValue(undefined),
      unlock: vi.fn().mockResolvedValue(undefined),
      details: vi.fn(),
    }
  })

  const MockConstructor = MockAugust as any
  MockConstructor.details = vi.fn()
  MockConstructor.authorize = vi.fn()
  MockConstructor.validate = vi.fn()
  MockConstructor.subscribe = vi.fn().mockResolvedValue(() => {}) // returns unsubscribe fn by default

  return {
    default: MockConstructor,
  }
})

// Mock file system
vi.mock('node:fs', () => ({
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
}))

describe('augustMatterPlatform', () => {
  let platform: AugustMatterPlatform
  let mockApi: API
  let mockLog: Logging
  let mockConfig: AugustPlatformConfig
  let mockMatterApi: any

  beforeEach(() => {
    vi.clearAllMocks()

    mockMatterApi = {
      uuid: {
        generate: vi.fn((id: string) => `matter-uuid-${id}`),
      },
      deviceTypes: {
        DoorLock: { deviceType: 11 },
      },
      types: {
        DoorLock: {
          LockState: {
            NotFullyLocked: 0,
            Locked: 1,
            Unlocked: 2,
          },
        },
      },
      registerPlatformAccessories: vi.fn().mockResolvedValue(undefined),
      updatePlatformAccessories: vi.fn().mockResolvedValue(undefined),
      unregisterPlatformAccessories: vi.fn().mockResolvedValue(undefined),
      updateAccessoryState: vi.fn().mockResolvedValue(undefined),
      // Only a registered lock has a state
      getAccessoryState: vi.fn(async (uuid: string) => mockMatterApi.registerPlatformAccessories.mock.calls
        .some(([, , accessories]: [string, string, MatterAccessory[]]) => accessories.some(x => x.UUID === uuid))
        ? { lockState: 0 }
        : undefined),
    }

    mockApi = {
      hap: {
        uuid: {
          generate: vi.fn(() => 'hap-uuid'),
        },
        Service: {},
      },
      user: {
        configPath: vi.fn(() => '/mock/config.json'),
      },
      on: vi.fn(),
      registerPlatformAccessories: vi.fn(),
      updatePlatformAccessories: vi.fn(),
      unregisterPlatformAccessories: vi.fn(),
      publishExternalAccessories: vi.fn(),
      isMatterAvailable: vi.fn(() => true),
      isMatterEnabled: vi.fn(() => true),
      matter: mockMatterApi,
    } as unknown as API

    mockLog = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      success: vi.fn(),
    } as any

    mockConfig = {
      platform: 'August',
      name: 'Test August',
      credentials: {
        augustId: 'test@example.com',
        password: 'testpassword',
        countryCode: 'US',
        installId: 'test-install-id',
        isValidated: true,
      },
      options: {
        logging: 'debug',
      },
    }

    vi.mocked(readFileSync).mockReturnValue(JSON.stringify({
      platforms: [mockConfig],
    }))
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('configureAccessory', () => {
    it('should stage (not immediately unregister) cached HAP accessories for deferred cleanup', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const hapAccessory = {
        UUID: 'hap-uuid-1',
        displayName: 'Front Door',
        getService: () => undefined,
      } as unknown as PlatformAccessory

      await platform.configureAccessory(hapAccessory)

      // HAP accessory should NOT be unregistered immediately; deferred until Matter registration succeeds
      expect(mockApi.unregisterPlatformAccessories).not.toHaveBeenCalled()
    })

    it('should unregister staged HAP accessory after successful Matter registration', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const device = {
        lockId: 'lock-abc',
        LockName: 'Front Door',
        SerialNumber: 'SN123',
        skuNumber: 'AUG-SL05',
        currentFirmwareVersion: '1.2.3',
        hide_device: false,
        homeKitEnabled: false,
      } as any

      // Stage a HAP accessory with UUID matching what matterApi.uuid.generate will return for this lockId
      const hapAccessory = {
        UUID: 'matter-uuid-lock-abc',
        displayName: 'Front Door',
        getService: () => undefined,
      } as unknown as PlatformAccessory
      await platform.configureAccessory(hapAccessory)

      await (platform as any).Lock(device)

      // After Matter registration succeeds, the staged HAP accessory should be unregistered
      expect(mockApi.unregisterPlatformAccessories).toHaveBeenCalledWith(
        'homebridge-august',
        'August',
        [hapAccessory],
      )
    })

    it('should not add HAP accessories to the accessories cache', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const hapAccessory = {
        UUID: 'hap-uuid-2',
        displayName: 'Back Door',
        getService: () => undefined,
      } as unknown as PlatformAccessory

      await platform.configureAccessory(hapAccessory)

      // accessories array from the HAP base class should remain empty
      expect(platform.accessories).toHaveLength(0)
    })
  })

  describe('configureMatterAccessory', () => {
    it('should store Matter accessories in the matterAccessories map', () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const matterAccessory = {
        UUID: 'matter-uuid-lock1',
        displayName: 'Front Door',
        deviceType: { deviceType: 11 },
        serialNumber: 'ABC123',
        manufacturer: 'August Home Inc.',
        model: 'AUG-SL05',
        context: { lockId: 'lock1' },
      } as unknown as MatterAccessory

      platform.configureMatterAccessory(matterAccessory)

      expect(platform.matterAccessories.has('matter-uuid-lock1')).toBe(true)
      expect(platform.matterAccessories.get('matter-uuid-lock1')).toBe(matterAccessory)
    })
  })

  describe('lock (Matter accessory registration)', () => {
    it('should register a new Matter DoorLock accessory when Matter API is available', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const device = {
        lockId: 'lock-abc',
        LockName: 'Front Door',
        SerialNumber: 'SN123',
        skuNumber: 'AUG-SL05',
        currentFirmwareVersion: '1.2.3',
        hide_device: false,
        homeKitEnabled: false,
      } as any

      // Expose the protected Lock method for testing
      await (platform as any).Lock(device)

      expect(mockMatterApi.registerPlatformAccessories).toHaveBeenCalledOnce()
      const [pluginName, platformName, accessories] = mockMatterApi.registerPlatformAccessories.mock.calls[0]
      expect(pluginName).toBe('homebridge-august')
      expect(platformName).toBe('August')
      expect(accessories).toHaveLength(1)
      expect(accessories[0].deviceType).toBe(mockMatterApi.deviceTypes.DoorLock)
      expect(accessories[0].manufacturer).toBe('August Home Inc.')
      expect(accessories[0].serialNumber).toBe('SN123')
    })

    it('should restore an existing cached Matter accessory', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const uuid = 'matter-uuid-lock-abc'
      const cachedAccessory: MatterAccessory = {
        UUID: uuid,
        displayName: 'Front Door',
        deviceType: { deviceType: 11 } as any,
        serialNumber: 'SN123',
        manufacturer: 'August Home Inc.',
        model: 'AUG-SL05',
        context: { lockId: 'lock-abc' },
      }
      platform.configureMatterAccessory(cachedAccessory)

      const device = {
        lockId: 'lock-abc',
        LockName: 'Front Door',
        SerialNumber: 'SN123',
        skuNumber: 'AUG-SL05',
        currentFirmwareVersion: '1.2.3',
        hide_device: false,
        homeKitEnabled: false,
      } as any

      await (platform as any).Lock(device)

      // re-registers to update handlers
      expect(mockMatterApi.registerPlatformAccessories).toHaveBeenCalledOnce()
      // Should have logged the "Restoring" message
      expect(mockLog.info).toHaveBeenCalledWith(expect.stringContaining('Restoring existing Matter accessory'))
    })

    it('should unregister stale Matter accessory when device is hidden', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const uuid = 'matter-uuid-hidden-lock'
      mockMatterApi.uuid.generate.mockReturnValueOnce(uuid)

      const cachedAccessory: MatterAccessory = {
        UUID: uuid,
        displayName: 'Hidden Lock',
        deviceType: { deviceType: 11 } as any,
        serialNumber: 'SN456',
        manufacturer: 'August Home Inc.',
        model: 'AUG-SL05',
        context: { lockId: 'hidden-lock' },
      }
      platform.configureMatterAccessory(cachedAccessory)

      const device = {
        lockId: 'hidden-lock',
        LockName: 'Hidden Lock',
        SerialNumber: 'SN456',
        hide_device: true, // hidden device
        homeKitEnabled: false,
      } as any

      await (platform as any).Lock(device)

      // Should unregister the stale accessory
      expect(mockMatterApi.unregisterPlatformAccessories).toHaveBeenCalledWith(
        'homebridge-august',
        'August',
        [cachedAccessory],
      )
      expect(platform.matterAccessories.has(uuid)).toBe(false)
      expect(mockMatterApi.registerPlatformAccessories).not.toHaveBeenCalled()
    })

    it('should not register when Matter API is unavailable', async () => {
      const apiWithoutMatter = {
        ...mockApi,
        matter: null as any,
      }
      platform = new AugustMatterPlatform(mockLog, mockConfig, apiWithoutMatter as any)

      const device = {
        lockId: 'lock-xyz',
        LockName: 'Some Lock',
        hide_device: false,
        homeKitEnabled: false,
      } as any

      await (platform as any).Lock(device)

      expect(mockMatterApi.registerPlatformAccessories).not.toHaveBeenCalled()
    })

    it('should set initial lockState to 0 (NotFullyLocked) until first poll resolves', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const device = {
        lockId: 'lock-nullstate',
        LockName: 'Null State Lock',
        SerialNumber: 'SN789',
        hide_device: false,
        homeKitEnabled: false,
      } as any

      await (platform as any).Lock(device)

      const registeredAccessory = mockMatterApi.registerPlatformAccessories.mock.calls[0][2][0] as MatterAccessory
      expect(registeredAccessory.clusters?.doorLock?.lockState).toBe(0)
    })
  })

  describe('lock and unlock commands', () => {
    const device = { lockId: 'lock-abc', LockName: 'Front Door', hide_device: false } as any

    /** What august-yale gives for the answer to a command: the text, and the same as flags. */
    const reply = (status: string) => ({
      status,
      state: {
        locked: status === 'locked',
        unlocked: status === 'unlocked',
        locking: status === 'locking',
        unlocking: status === 'unlocking',
      },
    })

    async function setup() {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)
      // Polling and events push states of their own.
      ;(platform as any).startMatterStatusPolling = vi.fn()
      ;(platform as any).subscribeAugustMatter = vi.fn()
      platform.augustCredentials = vi.fn()
      const client = {
        lock: vi.fn<() => Promise<unknown>>(async () => reply('locked')),
        unlock: vi.fn<() => Promise<unknown>>(async () => reply('unlocked')),
      }
      const execute = vi.fn(async (_label: string, fn: (c: any) => Promise<unknown>) => fn(client))
      ;(platform as any).connectivity = {
        execute,
        getState: () => 'healthy',
      }
      await (platform as any).Lock(device)
      const { handlers } = mockMatterApi.registerPlatformAccessories.mock.calls[0][2][0]
      // The first state of a new lock
      mockMatterApi.updateAccessoryState.mockClear()
      return { client, execute, handlers: handlers.doorLock }
    }

    it.each([
      ['lockDoor', 'lock', 1],
      ['unlockDoor', 'unlock', 2],
    ] as const)('%s succeeds and pushes the new state', async (command, method, lockState) => {
      const { client, handlers } = await setup()

      await expect(handlers[command]()).resolves.toBeUndefined()

      expect(client[method]).toHaveBeenCalledWith('lock-abc')
      expect(mockMatterApi.updateAccessoryState).toHaveBeenCalledWith('matter-uuid-lock-abc', 'doorLock', { lockState })
    })

    it.each([
      ['lockDoor', 'lock', 'unlocked', 2],
      ['lockDoor', 'lock', 'locking', 0],
      ['lockDoor', 'lock', 'unknown', 0],
      [
        'lockDoor',
        'lock',
        'FAILED_BRIDGE_ERROR_LOCK_JAMMED',
        0,
      ],
      ['lockDoor', 'lock', undefined, 0],
      ['unlockDoor', 'unlock', 'locked', 1],
      ['unlockDoor', 'unlock', 'unlocking', 0],
      ['unlockDoor', 'unlock', undefined, 0],
    ] as const)('%s fails when the answer to %s is %s, and shows only what is known', async (command, method, status, lockState) => {
      const { client, handlers } = await setup()
      client[method].mockResolvedValueOnce(status && reply(status))

      await expect(handlers[command]()).rejects.toThrow('August did not say that the lock is')

      expect(mockMatterApi.updateAccessoryState.mock.calls).toEqual([
        [
          'matter-uuid-lock-abc',
          'doorLock',
          { lockState },
        ],
      ])
      expect(mockLog.success).not.toHaveBeenCalled()
    })

    it.each([
      ['lockDoor', 'lock'],
      ['unlockDoor', 'unlock'],
    ] as const)('%s passes a failure on, without a new state', async (command, method) => {
      const { client, handlers } = await setup()
      const apiError = Object.assign(new Error('no answer'), {
        headers: { 'x-august-access-token': 'secret' },
      })
      client[method].mockRejectedValueOnce(apiError)

      const error = await handlers[command]().catch((e: unknown) => e)

      expect(error).toBeInstanceOf(Error)
      expect(error.message).toBe(`Matter: ${command} failed for Front Door: no answer`)
      // Homebridge prints the whole error, so the request must not be in it.
      expect(inspect(error)).not.toContain('secret')
      expect(mockMatterApi.updateAccessoryState).not.toHaveBeenCalled()
      expect(mockLog.success).not.toHaveBeenCalled()
      // Homebridge logs what a handler throws, so the plugin does not.
      expect(mockLog.error).not.toHaveBeenCalled()
    })

    it.each([
      ['lockDoor', 'lock', 1],
      ['unlockDoor', 'unlock', 2],
    ] as const)('%s shows the lock as not reachable when its bridge is offline, until a command works', async (command, method, lockState) => {
      const { client, handlers } = await setup()
      const reachable = (value: boolean) => [
        'matter-uuid-lock-abc',
        'bridgedDeviceBasicInformation',
        { reachable: value },
      ]
      client[method].mockRejectedValueOnce(new Error('Bridge is offline'))

      await expect(handlers[command]()).rejects.toThrow('Bridge is offline')
      expect(mockMatterApi.updateAccessoryState.mock.calls).toEqual([
        reachable(false),
      ])
      mockMatterApi.updateAccessoryState.mockClear()

      await handlers[command]()
      expect(mockMatterApi.updateAccessoryState.mock.calls).toEqual([
        [
          'matter-uuid-lock-abc',
          'doorLock',
          { lockState },
        ],
        reachable(true),
      ])
    })

    it.each(['lockDoor', 'unlockDoor'] as const)('%s fails when there is no connection yet', async (command) => {
      const { handlers } = await setup()
      ;(platform as any).connectivity = undefined

      await expect(handlers[command]()).rejects.toThrow('Connectivity not initialized')
    })

    it.each(['lockDoor', 'unlockDoor'] as const)('%s does not fail when only the state push did', async (command) => {
      const { handlers } = await setup()
      mockMatterApi.updateAccessoryState.mockRejectedValueOnce(new Error('not registered'))

      await expect(handlers[command]()).resolves.toBeUndefined()
      expect(mockLog.error).toHaveBeenCalledWith('Matter: updateAccessoryState failed: not registered')
    })
  })

  describe('fetchAndUpdateMatterLockState', () => {
    // Helper: install a mock connectivity manager whose execute() runs
    // the supplied fn against a mock August client. This mirrors the
    // production path (platform.connectivity.execute(label, fn) ->
    // fn(client)) without spinning up the real ConnectivityManager.
    function installConnectivityMock(p: AugustMatterPlatform, client: any) {
      ;(p as any).connectivity = {
        getState: () => 'healthy',
        execute: vi.fn(async (_label: string, fn: (c: any) => Promise<any>) => {
          try {
            return await fn(client)
          } catch {
            // execute() returns undefined on failure rather than
            // rethrowing (unless throwOnOffline:true). Match that.
            return undefined
          }
        }),
      }
    }

    it('should update lockState to 1 (Locked) when lock is locked', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const mockDetailsResult = {
        LockStatus: {
          state: { locked: true, unlocked: false },
        },
      }
      installConnectivityMock(platform, {
        details: vi.fn().mockResolvedValue(mockDetailsResult),
      })

      const device = { lockId: 'lock-test', LockName: 'Test Lock' } as any

      await platform.fetchAndUpdateMatterLockState(device, 'test-uuid', mockMatterApi)

      expect(mockMatterApi.updateAccessoryState).toHaveBeenCalledWith('test-uuid', 'doorLock', { lockState: 1 })
    })

    it('should update lockState to 2 (Unlocked) when lock is unlocked', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const mockDetailsResult = {
        LockStatus: {
          state: { locked: false, unlocked: true },
        },
      }
      installConnectivityMock(platform, {
        details: vi.fn().mockResolvedValue(mockDetailsResult),
      })

      const device = { lockId: 'lock-test', LockName: 'Test Lock' } as any

      await platform.fetchAndUpdateMatterLockState(device, 'test-uuid', mockMatterApi)

      expect(mockMatterApi.updateAccessoryState).toHaveBeenCalledWith('test-uuid', 'doorLock', { lockState: 2 })
    })

    it('should update lockState to 0 (NotFullyLocked) for ambiguous state', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const mockDetailsResult = {
        LockStatus: {
          state: { locked: false, unlocked: false },
        },
      }
      installConnectivityMock(platform, {
        details: vi.fn().mockResolvedValue(mockDetailsResult),
      })

      const device = { lockId: 'lock-test', LockName: 'Test Lock' } as any

      await platform.fetchAndUpdateMatterLockState(device, 'test-uuid', mockMatterApi)

      expect(mockMatterApi.updateAccessoryState).toHaveBeenCalledWith('test-uuid', 'doorLock', { lockState: 0 })
    })

    it('should not throw when August API details call fails', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      installConnectivityMock(platform, {
        details: vi.fn().mockRejectedValue(new Error('API error')),
      })

      const device = { lockId: 'lock-test', LockName: 'Test Lock' } as any

      await expect(
        platform.fetchAndUpdateMatterLockState(device, 'test-uuid', mockMatterApi),
      ).resolves.toBeUndefined()

      expect(mockMatterApi.updateAccessoryState).not.toHaveBeenCalled()
    })

    it('should not call updateAccessoryState when connectivity is not initialized', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)
      // connectivity is not set

      const device = { lockId: 'lock-test', LockName: 'Test Lock' } as any

      await expect(
        platform.fetchAndUpdateMatterLockState(device, 'test-uuid', mockMatterApi),
      ).resolves.toBeUndefined()

      expect(mockMatterApi.updateAccessoryState).not.toHaveBeenCalled()
    })

    it('should not throw when execute returns undefined (offline / failed)', async () => {
      // The previous "retry with session refresh" test asserted that the
      // matter path called refreshAugustSession() after a 502. That
      // explicit retry layer is gone — ConnectivityManager handles
      // retry/probe/rebuild internally. From the matter path's
      // perspective, the only observable is: execute() either returned
      // a result, or it returned undefined.
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)
      ;(platform as any).connectivity = {
        getState: () => 'offline',
        execute: vi.fn().mockResolvedValue(undefined),
      }

      const device = { lockId: 'lock-test', LockName: 'Test Lock' } as any

      await expect(
        platform.fetchAndUpdateMatterLockState(device, 'test-uuid', mockMatterApi),
      ).resolves.toBeUndefined()

      expect(mockMatterApi.updateAccessoryState).not.toHaveBeenCalled()
    })
  })

  describe('pubNub subscription lifecycle (Matter path equivalent of PR #206)', () => {
    it('should capture unsubscribe function from August.subscribe()', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const mockUnsubscribe = vi.fn()
      vi.mocked(August.subscribe).mockResolvedValueOnce(mockUnsubscribe)

      const device = {
        lockId: 'lock-sub',
        LockName: 'Sub Lock',
        SerialNumber: 'SN001',
        hide_device: false,
        homeKitEnabled: false,
      } as any

      await (platform as any).Lock(device)

      // The unsubscribe should be stored in the internal map
      const uuid = mockMatterApi.uuid.generate('lock-sub')
      const stored = (platform as any).matterPubNubUnsubscribes.get(uuid)
      expect(stored).toBe(mockUnsubscribe)
    })

    it('should tear down PubNub subscription when device is hidden (stale accessory removal)', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const uuid = 'matter-uuid-hidden-sub'
      mockMatterApi.uuid.generate.mockReturnValueOnce(uuid)

      const mockUnsubscribe = vi.fn()
      ;(platform as any).matterPubNubUnsubscribes.set(uuid, mockUnsubscribe)

      const cachedAccessory: MatterAccessory = {
        UUID: uuid,
        displayName: 'Hidden Lock',
        deviceType: { deviceType: 11 } as any,
        serialNumber: 'SN002',
        manufacturer: 'August Home Inc.',
        model: 'AUG-SL05',
        context: { lockId: 'hidden-sub' },
      }
      platform.configureMatterAccessory(cachedAccessory)

      const device = {
        lockId: 'hidden-sub',
        LockName: 'Hidden Lock',
        hide_device: true,
        homeKitEnabled: false,
      } as any

      await (platform as any).Lock(device)

      expect(mockUnsubscribe).toHaveBeenCalledOnce()
      expect((platform as any).matterPubNubUnsubscribes.has(uuid)).toBe(false)
    })
  })

  describe('polling subscription lifecycle', () => {
    it('should track the polling subscription so it can be disposed', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const device = {
        lockId: 'lock-poll-track',
        LockName: 'Tracked Lock',
        SerialNumber: 'SN100',
        hide_device: false,
        homeKitEnabled: false,
      } as any

      await (platform as any).Lock(device)

      const uuid = mockMatterApi.uuid.generate('lock-poll-track')
      const stored = (platform as any).matterPollingSubscriptions.get(uuid)
      expect(stored).toBeDefined()
      expect(typeof stored.unsubscribe).toBe('function')
    })

    it('should dispose previous polling subscription before starting a new one (idempotent)', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const device = {
        lockId: 'lock-poll-idem',
        LockName: 'Idempotent Lock',
        SerialNumber: 'SN101',
        hide_device: false,
        homeKitEnabled: false,
      } as any

      await (platform as any).Lock(device)

      const uuid = mockMatterApi.uuid.generate('lock-poll-idem')
      const firstSub = (platform as any).matterPollingSubscriptions.get(uuid)
      const firstUnsubSpy = vi.spyOn(firstSub, 'unsubscribe')

      // Call polling again (simulating re-registration)
      ;(platform as any).startMatterStatusPolling(device, uuid, mockMatterApi)

      // Previous subscription should have been disposed
      expect(firstUnsubSpy).toHaveBeenCalledOnce()
      // A new subscription should be stored
      const secondSub = (platform as any).matterPollingSubscriptions.get(uuid)
      expect(secondSub).toBeDefined()
      expect(secondSub).not.toBe(firstSub)
    })

    it('should dispose polling subscription when device is hidden', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const uuid = 'matter-uuid-hidden-poll'
      mockMatterApi.uuid.generate.mockReturnValueOnce(uuid)

      const fakeSubscription = {
        unsubscribe: vi.fn(),
      }
      ;(platform as any).matterPollingSubscriptions.set(uuid, fakeSubscription)

      const device = {
        lockId: 'hidden-poll',
        LockName: 'Hidden Poll Lock',
        hide_device: true,
        homeKitEnabled: false,
      } as any

      await (platform as any).Lock(device)

      expect(fakeSubscription.unsubscribe).toHaveBeenCalledOnce()
      expect((platform as any).matterPollingSubscriptions.has(uuid)).toBe(false)
    })

    it('should not start polling when refreshRate is 0', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)
      ;(platform as any).platformRefreshRate = 0

      const device = {
        lockId: 'lock-no-poll',
        LockName: 'No Poll Lock',
        SerialNumber: 'SN102',
        hide_device: false,
        homeKitEnabled: false,
      } as any

      await (platform as any).Lock(device)

      const uuid = mockMatterApi.uuid.generate('lock-no-poll')
      expect((platform as any).matterPollingSubscriptions.has(uuid)).toBe(false)
    })
  })

  describe('saved matter locks that the user excluded', () => {
    const a = { lockId: 'AAA111', LockName: 'Front Door' }
    const b = { lockId: 'BBB222', LockName: 'Back Door' }

    /**
     * Search for the locks with two saved ones, and give the names of those that
     * were removed. August is asked once: `answer` is what it says, or an error.
     */
    async function removedAfter(answer: unknown, options: object = {}, contexts = true) {
      platform = new AugustMatterPlatform(mockLog, {
        ...mockConfig,
        options: {
          ...mockConfig.options,
          ...options,
        },
      } as any, mockApi)
      ;(platform as any).startMatterStatusPolling = vi.fn()
      platform.augustCredentials = vi.fn()
      for (const { lockId, LockName } of [a, b]) {
        platform.configureMatterAccessory({
          UUID: `matter-uuid-${lockId}`,
          displayName: LockName,
          context: contexts
            ? { lockId }
            : {},
        } as any)
      }
      vi.mocked(August.details).mockReset()
      if (answer instanceof Error) {
        vi.mocked(August.details).mockRejectedValue(answer)
      } else {
        vi.mocked(August.details).mockResolvedValue(answer as any)
      }
      await platform.discoverDevices().catch(() => {})
      const removed = mockMatterApi.unregisterPlatformAccessories.mock.calls
        .flatMap(([, , accessories]: [string, string, MatterAccessory[]]) => accessories.map(x => x.displayName))
      // What was not removed is still there for the plugin
      expect([a, b].filter(x => !platform.matterAccessories.has(`matter-uuid-${x.lockId}`)).map(x => x.LockName)).toEqual(removed)
      return removed
    }

    it.each([
      [
        'excluded',
        [a, b],
        {
          excludeLockIds: ['BBB222'],
        },
      ],
      [
        'excluded, with the ID typed in another form',
        [a, b],
        {
          excludeLockIds: ['bbb-222'],
        },
      ],
      [
        'excluded, and also gone from the account',
        a,
        {
          excludeLockIds: ['BBB222'],
        },
      ],
    ])('removes a lock that is %s, and no other', async (_name, answer, options) => {
      expect(await removedAfter(answer, options)).toEqual(['Back Door'])
    })

    it('removes an excluded lock that was saved without its ID', async () => {
      expect(await removedAfter([a, b], {
        excludeLockIds: ['BBB222'],
      }, false)).toEqual(['Back Door'])
    })

    it('removes the only lock of the account when it is excluded', async () => {
      expect(await removedAfter([a, b], {
        excludeLockIds: ['AAA111', 'BBB222'],
      })).toEqual(['Front Door', 'Back Door'])
    })

    it.each([
      [
        'has both',
        [a, b],
      ],
      [
        'has them with the ID in another form',
        [
          { ...a, lockId: 'aaa111' },
          { ...b, lockId: 'bbb222' },
        ],
      ],
      ['is empty', []],
      [
        'is one lock without an ID',
        { LockName: 'Front Door' },
      ],
      [
        'has a lock without an ID',
        [
          a,
          { LockName: 'Back Door' },
        ],
      ],
      [
        'is a refusal',
        Object.assign(new Error('some message'), { statusCode: 403 }),
      ],
      [
        'is an expired login',
        Object.assign(new Error('GET failed with: 401'), { statusCode: 401 }),
      ],
      [
        'is a network error',
        new Error('getaddrinfo ENOTFOUND'),
      ],
      ['misses one, and has one lock', a],
      [
        'misses one, and has more locks',
        [
          a,
          { lockId: 'CCC333', LockName: 'Garage' },
        ],
      ],
      [
        'misses both',
        { lockId: 'CCC333', LockName: 'Garage' },
      ],
    ])('keeps both locks when the answer %s', async (_name, answer) => {
      expect(await removedAfter(answer)).toEqual([])
    })

    it('keeps a missing lock when another one is excluded', async () => {
      expect(await removedAfter(
        { lockId: 'CCC333', LockName: 'Garage' },
        {
          excludeLockIds: ['BBB222'],
        },
      )).toEqual(['Back Door'])
    })

    it('keeps a lock that was saved without its ID when the list of excluded locks has an empty line', async () => {
      expect(await removedAfter(a, {
        excludeLockIds: ['', ' '],
      }, false)).toEqual([])
    })

    it('keeps a lock that homebridge refused, or that could not be set up', async () => {
      mockMatterApi.registerPlatformAccessories.mockRejectedValue(new Error('refused'))
      expect(await removedAfter([a, b])).toEqual([])
    })
  })

  describe('polls that august refuses', () => {
    const device = { lockId: 'lock-1', LockName: 'Front Door' } as any
    let fetch: ReturnType<typeof vi.fn>
    let started: number

    beforeEach(() => {
      vi.useFakeTimers()
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)
      started = Date.now()
      fetch = vi.fn()
      platform.fetchAndUpdateMatterLockState = fetch as any
    })

    afterEach(() => {
      (platform as any).shutdownPlatform()
      vi.useRealTimers()
    })

    /** The second of each poll, when these polls (1 is the first) are refused. */
    async function pollTimes(isRefused: (poll: number) => boolean, seconds: number) {
      const times: number[] = []
      fetch.mockImplementation(async () => {
        times.push((Date.now() - started) / 1000)
        // Without a limit a loop without waits would never end the test
        if (times.length < 50 && isRefused(times.length)) {
          throw new Error('GET failed with: 429')
        }
      })
      ;(platform as any).startMatterStatusPolling(device, 'uuid-1', mockMatterApi)
      await vi.advanceTimersByTimeAsync(seconds * 1000)
      return times
    }

    it('are repeated with growing waits, of at most ten minutes', async () => {
      expect(await pollTimes(() => true, 2_800)).toEqual([
        0,
        60,
        180,
        420,
        900,
        1_500,
        2_100,
        2_700,
      ])
      expect(mockLog.warn).toHaveBeenCalledWith('Polling failed for Front Door: GET failed with: 429. Trying again in 60 seconds.')
    })

    it('go back to the normal rate once august answers', async () => {
      expect(await pollTimes(poll => poll <= 2 || poll === 5, 330)).toEqual([0, 60, 180, 210, 240, 300, 330])
    })

    it('do not make a long refresh rate shorter', async () => {
      (platform as any).platformRefreshRate = 3_600
      expect(await pollTimes(() => true, 8_000)).toEqual([0, 3_600, 7_200])
    })
  })

  describe('the homekit lock of a lock that moves to matter', () => {
    const uuid = 'matter-uuid-lock-abc'
    const homekitLock = (UUID: string) => ({
      UUID,
      displayName: 'Front Door',
      getService: () => undefined,
    }) as unknown as PlatformAccessory

    /** A restart with this HomeKit lock from before, and one that is no longer in the account. */
    async function restart() {
      vi.mocked(mockApi.hap.uuid.generate).mockImplementation(id => `matter-uuid-${id}`)
      vi.mocked(August.details).mockResolvedValue({
        lockId: 'lock-abc',
        LockName: 'Front Door',
      } as any)
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)
      ;(platform as any).startMatterStatusPolling = vi.fn()
      platform.augustCredentials = vi.fn()
      await platform.configureAccessory(homekitLock(uuid))
      await platform.configureAccessory(homekitLock('gone'))
      const discovery = platform.discoverDevices().catch((e: Error) => e.message)
      await vi.advanceTimersByTimeAsync(60_000)
      return discovery
    }

    const removed = () => vi.mocked(mockApi.unregisterPlatformAccessories).mock.calls.flatMap(([, , accessories]) => accessories.map(x => x.UUID))

    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('is removed when the matter lock exists', async () => {
      await restart()
      expect(removed()).toEqual([uuid, 'gone'])
      expect(mockLog.error).not.toHaveBeenCalled()
    })

    it('is removed when homebridge needs some time for the matter lock', async () => {
      const started = Date.now()
      mockMatterApi.getAccessoryState.mockImplementation(async () => Date.now() - started > 3_000
        ? { lockState: 0 }
        : undefined)
      await restart()
      expect(removed()).toEqual([uuid, 'gone'])
    })

    it('stays when homebridge dropped the matter lock without an error, also in the sweep after it', async () => {
      mockMatterApi.getAccessoryState.mockResolvedValue(undefined)
      await restart()
      expect(removed()).toEqual(['gone'])
      expect(mockLog.error).toHaveBeenCalledWith(expect.stringContaining('its HomeKit lock was not removed'))
    })

    it('stays when homebridge refuses the registration', async () => {
      mockMatterApi.registerPlatformAccessories.mockRejectedValue(new Error('the Matter server failed to start'))
      expect(await restart()).toContain('the Matter server failed to start')
      expect(removed()).toEqual([])
    })

    it('stays when there is no matter api', async () => {
      Object.assign(mockApi, { matter: undefined })
      await restart()
      expect(removed()).toEqual(['gone'])
    })
  })

  describe('pendingHapCleanup sweep after discovery', () => {
    it('should unregister staged HAP accessories that were not handled during discovery', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      // Stage two HAP accessories from a previous session
      const orphanedHap1 = {
        UUID: 'hap-orphan-1',
        displayName: 'Removed Lock 1',
        getService: () => undefined,
      } as unknown as PlatformAccessory
      const orphanedHap2 = {
        UUID: 'hap-orphan-2',
        displayName: 'Removed Lock 2',
        getService: () => undefined,
      } as unknown as PlatformAccessory
      await platform.configureAccessory(orphanedHap1)
      await platform.configureAccessory(orphanedHap2)

      // Stub super.discoverDevices so it's a no-op (doesn't touch pendingHapCleanup)
      // A real discovery that got a lock list back - which is what makes the
      // sweep safe in the first place
      const baseProto = Object.getPrototypeOf(Object.getPrototypeOf(platform))
      vi.spyOn(baseProto, 'discoverDevices').mockImplementation(async () => {
        (platform as any).discoveryReturnedDevices = true
      })

      await platform.discoverDevices()

      // Both staged HAP accessories should have been unregistered since neither
      // had a matching Lock() call during discovery
      expect(mockApi.unregisterPlatformAccessories).toHaveBeenCalledWith(
        'homebridge-august',
        'August',
        expect.arrayContaining([orphanedHap1, orphanedHap2]),
      )
      // Map should be empty after the sweep
      expect((platform as any).pendingHapCleanup.size).toBe(0)
    })

    it('should leave handled HAP accessories alone (those already removed by Lock())', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      // Simulate a successful Lock() having already cleaned its entry
      // (pendingHapCleanup is empty)
      const baseProto = Object.getPrototypeOf(Object.getPrototypeOf(platform))
      vi.spyOn(baseProto, 'discoverDevices').mockResolvedValue(undefined as never)

      await platform.discoverDevices()

      // unregisterPlatformAccessories should not be called — nothing to sweep
      expect(mockApi.unregisterPlatformAccessories).not.toHaveBeenCalled()
    })

    it('should leave every cached accessory alone when discovery returned no locks', async () => {
      // A restart that needs a fresh verification code returns from
      // discoverDevices() normally, having discovered nothing. Sweeping on that
      // basis used to remove every one of the owner's locks from HomeKit.
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      const staged = {
        UUID: 'hap-staged',
        displayName: 'My Front Door',
        getService: () => undefined,
      } as unknown as PlatformAccessory
      await platform.configureAccessory(staged)

      const baseProto = Object.getPrototypeOf(Object.getPrototypeOf(platform))
      vi.spyOn(baseProto, 'discoverDevices').mockResolvedValue(undefined as never)

      await platform.discoverDevices()

      expect(mockApi.unregisterPlatformAccessories).not.toHaveBeenCalled()
      expect((platform as any).pendingHapCleanup.size).toBe(1)
    })

    it('should only sweep the orphans, not the locks that were successfully migrated', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)

      // One lock that will be migrated (has matching active lock in account)
      // and one orphan that no longer exists in the account
      const migrated = {
        UUID: 'hap-migrated',
        displayName: 'Still Active',
        getService: () => undefined,
      } as unknown as PlatformAccessory
      const orphan = {
        UUID: 'hap-orphan',
        displayName: 'Deleted From Account',
        getService: () => undefined,
      } as unknown as PlatformAccessory
      await platform.configureAccessory(migrated)
      await platform.configureAccessory(orphan)

      // Simulate a successful Lock() call for the 'migrated' UUID by removing
      // that entry from pendingHapCleanup directly (mimicking what Lock() does).
      const baseProto = Object.getPrototypeOf(Object.getPrototypeOf(platform))
      vi.spyOn(baseProto, 'discoverDevices').mockImplementation(async () => {
        (platform as any).discoveryReturnedDevices = true;
        (platform as any).pendingHapCleanup.delete('hap-migrated')
      })

      await platform.discoverDevices()

      // Only the orphan should have been unregistered in the sweep
      expect(mockApi.unregisterPlatformAccessories).toHaveBeenCalledOnce()
      const swept = (mockApi.unregisterPlatformAccessories as any).mock.calls[0][2]
      expect(swept).toContain(orphan)
      expect(swept).not.toContain(migrated)
    })
  })

  describe('fetchAndUpdateMatterLockState (battery → PowerSource)', () => {
    // Install a stub connectivity manager whose execute() runs the poll fn
    // against a fake august client, matching the suite's conventions.
    function withDetails(p: any, detail: any) {
      const client = {
        details: vi.fn().mockResolvedValue(detail),
      }
      p.connectivity = {
        execute: vi.fn(async (_label: string, fn: (c: any) => Promise<any>) => fn(client)),
      }
      return client
    }

    it('pushes the battery level to the PowerSource cluster on poll', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)
      withDetails(platform, { battery: 0.53 })

      await (platform as any).fetchAndUpdateMatterLockState(
        { lockId: 'lock-1', LockName: 'Front Door' } as any,
        'matter-uuid-lock-1',
        mockMatterApi,
      )

      expect(mockMatterApi.updateAccessoryState).toHaveBeenCalledWith(
        'matter-uuid-lock-1',
        'powerSource',
        expect.objectContaining({
          batPercentRemaining: 106, // round(0.53 * 200)
          batChargeLevel: 0, // OK
          batReplacementNeeded: false,
        }),
      )
    })

    it('pushes the battery even when the detail carries no lock state, and flags a low battery', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)
      withDetails(platform, { battery: 0.08 }) // low, and no LockStatus.state at all

      await (platform as any).fetchAndUpdateMatterLockState(
        { lockId: 'lock-2', LockName: 'Kitchen Door' } as any,
        'matter-uuid-lock-2',
        mockMatterApi,
      )

      // Regression guard: a stateless detail response — the norm for this
      // endpoint — must not drop the battery update.
      expect(mockMatterApi.updateAccessoryState).toHaveBeenCalledWith(
        'matter-uuid-lock-2',
        'powerSource',
        expect.objectContaining({
          batPercentRemaining: 16, // round(0.08 * 200)
          batChargeLevel: 2, // Critical (<10%)
          batReplacementNeeded: true, // <15%
        }),
      )
      // ...and it must not push a doorLock state it doesn't have.
      expect(mockMatterApi.updateAccessoryState).not.toHaveBeenCalledWith(
        'matter-uuid-lock-2',
        'doorLock',
        expect.anything(),
      )
    })

    it('leaves PowerSource untouched when the detail has no battery field', async () => {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)
      withDetails(platform, {
        LockStatus: {
          state: { locked: true },
        },
      }) // no battery

      await (platform as any).fetchAndUpdateMatterLockState(
        { lockId: 'lock-3', LockName: 'Guest Door' } as any,
        'matter-uuid-lock-3',
        mockMatterApi,
      )

      expect(mockMatterApi.updateAccessoryState).not.toHaveBeenCalledWith(
        'matter-uuid-lock-3',
        'powerSource',
        expect.anything(),
      )
      // lock state is present, so the doorLock update still happens as before.
      expect(mockMatterApi.updateAccessoryState).toHaveBeenCalledWith(
        'matter-uuid-lock-3',
        'doorLock',
        expect.objectContaining({ lockState: 1 }),
      )
    })
  })

  describe('the state of a lock', () => {
    const EVENT_AT = Date.parse('2026-12-29T12:00:00.000Z')
    const device = { lockId: 'lock-1', LockName: 'Front Door' } as any
    const uuid = 'matter-uuid-lock-1'
    let details: any
    let connection: string
    let onEvent: (event: object, timetoken?: string) => Promise<void>

    /** What august said, `seconds` after EVENT_AT. */
    const answer = (status: string, seconds?: number, bridge?: string) => ({
      LockStatus: {
        status,
        ...(seconds === undefined
          ? {}
          : {
              dateTime: new Date(EVENT_AT + seconds * 1000).toISOString(),
            }),
      },
      ...(bridge
        ? {
            Bridge: {
              status: { current: bridge },
            },
          }
        : {}),
    })
    /** What august-yale does: the text of the status as separate flags. */
    const addSimpleProps = (x: any) => {
      x.state = {
        locked: x.status === 'locked',
        unlocked: x.status === 'unlocked',
        locking: x.status === 'locking',
        unlocking: x.status === 'unlocking',
      }
    }

    /** Set up the lock. `fromSearch` is what august said about it in the search for the locks. */
    async function start(fromSearch: object = {}) {
      platform = new AugustMatterPlatform(mockLog, mockConfig, mockApi)
      ;(platform as any).startMatterStatusPolling = vi.fn()
      platform.augustCredentials = vi.fn()
      platform.augustConfig = { addSimpleProps } as any
      connection = 'healthy'
      const client = {
        details: async () => details,
      }
      ;(platform as any).connectivity = {
        getState: () => connection,
        execute: async (_label: string, fn: (c: any) => Promise<any>) => fn(client),
      }
      await (platform as any).Lock({
        ...device,
        ...fromSearch,
      })
      onEvent = (event, timetoken = `${EVENT_AT}0000`) => {
        addSimpleProps(event)
        return (vi.mocked(August.subscribe).mock.lastCall![2] as any)(event, timetoken)
      }
    }

    const poll = (x: object) => {
      details = x
      return platform.fetchAndUpdateMatterLockState(device, uuid, mockMatterApi)
    }
    /** The changes that were pushed since the last look: lock states, and true or false for reachable. */
    function pushed() {
      const values = mockMatterApi.updateAccessoryState.mock.calls
        .map(([, , state]: [string, string, any]) => state.lockState ?? state.reachable)
      mockMatterApi.updateAccessoryState.mockClear()
      return values.filter((x: unknown, i: number) => x !== values[i - 1])
    }

    it.each([
      [
        'locked',
        answer('locked'),
        1,
      ],
      [
        'unlocked',
        answer('unlocked'),
        2,
      ],
      [
        'unknown',
        answer('unknown'),
        0,
      ],
      [
        'jammed',
        answer('FAILED_BRIDGE_ERROR_LOCK_JAMMED'),
        0,
      ],
      ['not given', {}, 0],
    ])('is pushed at the start, over the one that homebridge saved (%s)', async (_name, fromSearch, lockState) => {
      await start(fromSearch)
      expect(pushed()).toEqual([lockState])
    })

    it('that cannot be pushed at the start does not stop the setup', async () => {
      mockMatterApi.updateAccessoryState.mockRejectedValueOnce(new Error('not ready'))
      await expect(start({
        battery: 0.5,
        ...answer('locked'),
      })).resolves.toBeUndefined()
      expect((platform as any).startMatterStatusPolling).toHaveBeenCalledTimes(1)
    })

    it.each([
      [
        'newer, as an event was missed, is used',
        answer('unlocked', 1),
        2,
      ],
      [
        'older is not used',
        answer('unlocked', -1),
        1,
      ],
      [
        'without a time is not used',
        answer('unlocked'),
        1,
      ],
      [
        'newer that does not know the lock takes locked away',
        answer('unknown', 1),
        0,
      ],
      [
        'that lost the lock takes locked away',
        answer('unknown'),
        0,
      ],
    ])('after an event: a poll that is %s', async (_name, polled, lockState) => {
      await start(answer('unlocked', -60))
      await onEvent({ status: 'locked' })
      expect(pushed()).toEqual([2, 1])
      await poll(polled)
      expect(pushed()).toEqual([lockState])
    })

    it.each([
      [
        'unlocked',
        [2],
      ],
      [
        'unlocking',
        [0],
      ],
      [
        'unknown',
        [0],
      ],
      [
        'kAugLockState_UnknownStaticPosition',
        [0],
      ],
      ['associated_bridge_online', []],
      [undefined, []],
    ])('after an event with %s', async (status, expected) => {
      await start(answer('locked', -60))
      expect(pushed()).toEqual([1])
      await onEvent({ status, doorState: 'open' })
      expect(pushed()).toEqual(expected)
    })

    it('is not locked when august says locked and unlocked', async () => {
      await start()
      await poll({
        LockStatus: {
          state: { locked: true, unlocked: true },
        },
      })
      expect(pushed()).toEqual([0])
    })

    it('is not reachable while the bridge is offline, and read again before it is', async () => {
      await start(answer('locked', -60, 'online'))
      expect(pushed()).toEqual([1])
      await poll(answer('locked', -60, 'offline'))
      await poll(answer('locked', -60, 'offline'))
      expect(pushed()).toEqual([false])
      await poll(answer('unlocked', -30, 'online'))
      expect(pushed()).toEqual([2, true])
    })

    it('is not reachable when the bridge is offline from the start', async () => {
      await start(answer('locked', -60, 'offline'))
      expect(pushed()).toEqual([false])
    })

    it('is reachable again after an event about the lock, not after one about the bridge', async () => {
      await start(answer('locked', -60, 'offline'))
      pushed()
      await onEvent({ status: 'associated_bridge_offline' })
      expect(pushed()).toEqual([])
      await onEvent({ status: 'unlocked' })
      expect(pushed()).toEqual([2, true])
    })

    it('stays not reachable when the connection is back but the bridge is not', async () => {
      await start(answer('locked', -60, 'offline'))
      details = answer('locked', -60, 'offline')
      connection = 'offline'
      await (platform as any).connectionChanged(true)
      connection = 'healthy'
      await (platform as any).connectionChanged(false)
      expect(pushed()).not.toContain(true)
    })

    it('is no longer locked when august does not answer after an outage', async () => {
      await start(answer('locked', -60))
      connection = 'offline'
      await (platform as any).connectionChanged(true)
      expect(pushed()).toEqual([1, false])
      connection = 'healthy'
      ;(platform as any).connectivity.execute = async () => {
        throw new Error('429')
      }
      await (platform as any).connectionChanged(false)
      expect(pushed()).toEqual([0, true])
    })
  })
})
