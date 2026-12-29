/* Copyright(C) 2026, homebridge-plugins (https://github.com/homebridge-plugins). All rights reserved.
 *
 * lock.homekit.test.ts: what HomeKit is told about a lock, with a real
 * LockMechanism on a real HAP accessory. Only the August API is faked.
 */
import * as hap from '@homebridge/hap-nodejs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LockMechanism } from '../src/devices/lock.js'

vi.mock('august-yale', () => ({
  default: vi.fn(),
}))

const { Accessory, Characteristic, HAPStatus, Service } = hap
const { SECURED, UNSECURED } = Characteristic.LockTargetState
const NO_RESPONSE = HAPStatus.SERVICE_COMMUNICATION_FAILURE

const locked = {
  status: 'locked',
  state: { locked: true, unlocked: false },
}
const unlocked = {
  status: 'unlocked',
  state: { locked: false, unlocked: true },
}

/** A HAP accessory with the `context` that Homebridge adds to it. */
class PluginAccessory extends Accessory {
  context: Record<string, any> = {}
}

/** What august-yale does: the text of the status as separate flags. */
function addSimpleProps(status: any) {
  status.state = { locked: status.status === 'locked', unlocked: status.status === 'unlocked' }
  if (status.doorState) {
    status.state.open = status.doorState === 'kAugDoorState_Open' || status.doorState === 'open'
    status.state.closed = status.doorState === 'kAugDoorState_Closed' || status.doorState === 'closed'
  }
}

/** A promise that the test settles itself. */
function answerLater() {
  let resolve!: (value: unknown) => void
  let reject!: (error: Error) => void
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * Give `details` for a lock that is polled, the first time at once. `fromSearch`
 * is added to what August said about the lock when the plugin looked for it.
 */
function setUpLock(
  context: Record<string, any> = {},
  details?: () => Promise<unknown>,
  fromSearch: object = {},
  prepare: (accessory: PluginAccessory) => void = () => {},
) {
  const client = {
    lock: vi.fn<() => Promise<unknown>>(async () => locked),
    unlock: vi.fn<() => Promise<unknown>>(async () => unlocked),
    details: vi.fn(details),
    addSimpleProps,
  }
  const accessory = new PluginAccessory('Front Door', hap.uuid.generate('LOCK1'))
  accessory.context = context
  prepare(accessory)
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    success: vi.fn(),
  }
  const platform = {
    api: { hap },
    log,
    config: {},
    platformLogging: 'standard',
    platformRefreshRate: details
      ? 30
      : 0,
    augustConfig: client,
    augustCredentials: vi.fn(async () => {}),
    connectivity: {
      getState: () => 'healthy',
      execute: vi.fn(async (_label: string, fn: (c: typeof client) => Promise<unknown>) => fn(client)),
    },
  }
  const device = {
    lockId: 'LOCK1',
    LockName: 'Front Door',
    skuNumber: 'SKU',
    SerialNumber: 'SN123',
    ...fromSearch,
  }
  const lock = new LockMechanism(platform as any, accessory as any, device as any)
  const service = accessory.getService(Service.LockMechanism)!
  const target = service.getCharacteristic(Characteristic.LockTargetState)
  const current = service.getCharacteristic(Characteristic.LockCurrentState)
  return {
    accessory,
    client,
    current,
    lock: lock as any,
    log,
    target,
  }
}

const lockedBefore = () => ({ LockMechanismLockCurrentState: SECURED, LockMechanismLockTargetState: SECURED })

/** What a HomeKit write ends with: 'ok', or the HAP status of the error. */
function write(characteristic: hap.Characteristic, value: number): Promise<unknown> {
  return characteristic.handleSetRequest(value).then(() => 'ok', status => status)
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
})

describe('a homekit lock or unlock', () => {
  it('succeeds when august carried it out', async () => {
    const { client, current, target } = setUpLock(lockedBefore())
    const result = write(target, UNSECURED)
    await vi.advanceTimersByTimeAsync(200)

    expect(await result).toBe('ok')
    expect(client.unlock).toHaveBeenCalledTimes(1)
    expect(await target.handleGetRequest()).toBe(UNSECURED)
    expect(await current.handleGetRequest()).toBe(UNSECURED)
  })

  it.each([
    ['unlock', UNSECURED, SECURED],
    ['lock', SECURED, UNSECURED],
  ] as const)('fails when the %s failed, and the target goes back to the real state', async (command, wanted, real) => {
    const { client, current, target } = setUpLock({
      LockMechanismLockCurrentState: real,
      LockMechanismLockTargetState: real,
    })
    client[command].mockRejectedValue(new Error('PUT failed with: 422'))
    const result = write(target, wanted)
    await vi.advanceTimersByTimeAsync(200)

    expect(await result).toBe(NO_RESPONSE)
    expect(await target.handleGetRequest()).toBe(real)
    expect(await current.handleGetRequest()).toBe(real)

    // The plugin does not try again by itself
    await vi.advanceTimersByTimeAsync(600_000)
    expect(client.lock.mock.calls.length + client.unlock.mock.calls.length).toBe(1)
  })

  it('goes back to the real state when it fails after homekit already got an answer', async () => {
    const { client, target } = setUpLock(lockedBefore())
    const august = answerLater()
    client.unlock.mockReturnValue(august.promise)
    const result = write(target, UNSECURED)
    await vi.advanceTimersByTimeAsync(9_000)
    expect(await result).toBe('ok')
    expect(target.value).toBe(UNSECURED)

    august.reject(new Error('Request timed out after 30000ms'))
    await vi.advanceTimersByTimeAsync(0)
    expect(target.value).toBe(SECURED)
    expect(client.unlock).toHaveBeenCalledTimes(1)
    expect(client.lock).not.toHaveBeenCalled()
  })

  it('that fails does not change or answer a newer command', async () => {
    const { client, target } = setUpLock(lockedBefore())
    const august = answerLater()
    client.unlock.mockReturnValueOnce(august.promise)
    const first = write(target, UNSECURED)
    await vi.advanceTimersByTimeAsync(200)

    // The second one is still waiting to be sent when the first one fails
    const second = write(target, UNSECURED)
    await vi.advanceTimersByTimeAsync(50)
    august.reject(new Error('PUT failed with: 422'))
    await vi.advanceTimersByTimeAsync(200)

    expect(await first).toBe(NO_RESPONSE)
    expect(await second).toBe('ok')
    expect(client.unlock).toHaveBeenCalledTimes(2)
    expect(client.lock).not.toHaveBeenCalled()
    expect(await target.handleGetRequest()).toBe(UNSECURED)
  })

  it('is not changed by the result and the event of the command before it', async () => {
    const { client, lock, target } = setUpLock(lockedBefore())
    const august = answerLater()
    client.unlock.mockReturnValueOnce(august.promise)
    const first = write(target, UNSECURED)
    await vi.advanceTimersByTimeAsync(200)

    const second = write(target, SECURED)
    await vi.advanceTimersByTimeAsync(50)
    august.resolve(unlocked)
    await vi.advanceTimersByTimeAsync(0)
    lock.lockEvent = unlocked
    await lock.parseEventStatus()
    await vi.advanceTimersByTimeAsync(200)

    expect(await Promise.all([first, second])).toEqual(['ok', 'ok'])
    expect(client.unlock).toHaveBeenCalledTimes(1)
    expect(client.lock).toHaveBeenCalledTimes(1)
  })

  it('sends only the last one of quick changes', async () => {
    const { client, target } = setUpLock(lockedBefore())
    const results = [
      write(target, UNSECURED),
      write(target, SECURED),
    ]
    await vi.advanceTimersByTimeAsync(200)

    expect(await Promise.all(results)).toEqual(['ok', 'ok'])
    expect(client.lock).toHaveBeenCalledTimes(1)
    expect(client.unlock).not.toHaveBeenCalled()
  })
})

describe('the lock state in the details from august', () => {
  const details = (status: string) => ({
    battery: 0.5,
    LockStatus: { status },
  })

  it('is read at startup, when the lock moved while homebridge was off', async () => {
    const { current, target } = setUpLock(lockedBefore(), async () => details('unlocked'))
    await vi.advanceTimersByTimeAsync(0)

    expect(await current.handleGetRequest()).toBe(UNSECURED)
    expect(await target.handleGetRequest()).toBe(UNSECURED)
  })

  it('does not replace a newer lock event', async () => {
    const august = answerLater()
    const { current, lock } = setUpLock(lockedBefore(), () => august.promise)
    lock.lockEvent = unlocked
    await lock.parseEventStatus()
    august.resolve(details('locked'))
    await vi.advanceTimersByTimeAsync(0)

    expect(await current.handleGetRequest()).toBe(UNSECURED)
  })

  it('changes nothing when august does not know it, and is read by a later poll', async () => {
    const { client, current, lock } = setUpLock(lockedBefore(), async () => details('unknown'))
    await vi.advanceTimersByTimeAsync(0)
    expect(await current.handleGetRequest()).toBe(SECURED)

    client.details.mockResolvedValue(details('unlocked'))
    await lock.refreshStatus()
    expect(await current.handleGetRequest()).toBe(UNSECURED)
  })
})

describe('the door sensor', () => {
  const { CONTACT_DETECTED: CLOSED, CONTACT_NOT_DETECTED: OPEN } = Characteristic.ContactSensorState
  const details = (LockStatus: object, bridge = 'online') => ({
    battery: 0.5,
    LockStatus,
    Bridge: {
      status: { current: bridge },
    },
  })

  /** What HomeKit gets for the door: a value, the status of an error, or that there is no sensor. */
  function door(accessory: PluginAccessory) {
    const sensor = accessory.getService(Service.ContactSensor)
    return sensor
      ? sensor.getCharacteristic(Characteristic.ContactSensorState).handleGetRequest().catch((status: unknown) => status)
      : 'no sensor'
  }

  /** The sensor that Homebridge saved, with what the plugin showed last. */
  const saved = (value: number) => [
    { ContactSensorContactSensorState: value },
    (accessory: PluginAccessory) => {
      accessory.addService(Service.ContactSensor).updateCharacteristic(Characteristic.ContactSensorState, value)
    },
  ] as const

  it.each([
    [
      'without DoorSense',
      { status: 'locked', doorState: 'init' },
    ],
    [
      'that says nothing about a door',
      { status: 'locked' },
    ],
    [
      'that august knows nothing about',
      { status: 'unknown' },
    ],
  ])('is not added to a new lock %s', async (_name, status) => {
    const { accessory, lock } = setUpLock({}, async () => details(status), details(status))
    await vi.advanceTimersByTimeAsync(0)
    expect(await door(accessory)).toBe('no sensor')

    lock.lockEvent = { ...unlocked }
    await lock.parseEventStatus()
    expect(await door(accessory)).toBe('no sensor')
  })

  it.each([
    ['open', OPEN],
    ['kAugDoorState_Open', OPEN],
    ['closed', CLOSED],
    ['kAugDoorState_Closed', CLOSED],
  ])('is added to a new lock whose door is %s, also without polls', async (doorState, expected) => {
    const { accessory, client } = setUpLock({}, undefined, details({ status: 'locked', doorState }))
    await vi.advanceTimersByTimeAsync(0)
    expect(await door(accessory)).toBe(expected)
    expect(client.details).not.toHaveBeenCalled()
  })

  it('is added when the first news about the door comes later', async () => {
    const { accessory, client, lock } = setUpLock({}, async () => details({ status: 'unknown' }, 'offline'))
    await vi.advanceTimersByTimeAsync(0)
    expect(await door(accessory)).toBe('no sensor')

    client.details.mockResolvedValue(details({ status: 'locked', doorState: 'open' }))
    await lock.refreshStatus()
    expect(await door(accessory)).toBe(OPEN)
  })

  it('is added by an event about the door', async () => {
    const { accessory, lock } = setUpLock()
    lock.lockEvent = {
      ...locked,
      doorState: 'open',
      state: { ...locked.state, open: true, closed: false },
    }
    await lock.parseEventStatus()
    expect(await door(accessory)).toBe(OPEN)
  })

  it.each([
    [
      'says nothing about it',
      async () => details({ status: 'locked' }),
      {},
    ],
    [
      'says that there is none',
      async () => details({ status: 'locked', doorState: 'init' }),
      {},
    ],
    [
      'cannot be asked',
      async () => {
        throw new Error('429')
      },
      {},
    ],
    ['is not asked', undefined, {}],
    [
      'reports the bridge offline',
      async () => details({ status: 'locked', doorState: 'closed' }, 'offline'),
      {},
    ],
  ])('that was there before stays, with no response instead of closed, when august %s', async (_name, answer, fromSearch) => {
    const [context, prepare] = saved(CLOSED)
    const { accessory } = setUpLock(context, answer, fromSearch, prepare)
    await vi.advanceTimersByTimeAsync(0)
    expect(await door(accessory)).toBe(NO_RESPONSE)
  })

  it('that was there before shows what august says now', async () => {
    const [context, prepare] = saved(CLOSED)
    const { accessory } = setUpLock(context, undefined, details({ status: 'locked', doorState: 'open' }), prepare)
    await vi.advanceTimersByTimeAsync(0)
    expect(await door(accessory)).toBe(OPEN)
  })

  it('is always there on an external lock, which homebridge does not save', async () => {
    const { accessory } = setUpLock({}, undefined, { external: true })
    expect(await door(accessory)).toBe(NO_RESPONSE)
  })

  it('is removed when the user hides it, and not added again', async () => {
    const [context, prepare] = saved(OPEN)
    const status = details({ status: 'locked', doorState: 'open' })
    const { accessory } = setUpLock(context, async () => status, {
      ...status,
      lock: { hide_contactsensor: true },
    }, prepare)
    await vi.advanceTimersByTimeAsync(0)
    expect(await door(accessory)).toBe('no sensor')
  })

  it('shows no response after an offline bridge, until august tells about the door again', async () => {
    const { accessory, client, lock } = setUpLock({}, async () => details({ status: 'locked', doorState: 'closed' }))
    await vi.advanceTimersByTimeAsync(0)
    expect(await door(accessory)).toBe(CLOSED)

    await lock.setBridgeOffline(true, 'test')
    client.details.mockResolvedValue(details({ status: 'locked' }))
    await lock.refreshStatus()
    expect(await door(accessory)).toBe(NO_RESPONSE)

    client.details.mockResolvedValue(details({ status: 'locked', doorState: 'open' }))
    await lock.refreshStatus()
    expect(await door(accessory)).toBe(OPEN)
  })

  it('takes the error away again when the door is still closed', async () => {
    const { accessory, lock } = setUpLock({}, async () => details({ status: 'locked', doorState: 'closed' }))
    await vi.advanceTimersByTimeAsync(0)
    const state = accessory.getService(Service.ContactSensor)!.getCharacteristic(Characteristic.ContactSensorState)
    lock.lockEvent = { ...locked, doorState: 'something new' }
    await lock.parseEventStatus()
    await lock.updateHomeKitCharacteristics()
    expect(state.statusCode).toBe(NO_RESPONSE)

    await lock.refreshStatus()
    expect(state.statusCode).toBe(0)
    expect(state.value).toBe(CLOSED)
  })

  it('tells once how to remove a sensor that never works', async () => {
    const [context, prepare] = saved(CLOSED)
    const { lock, log } = setUpLock(context, async () => details({ status: 'locked', doorState: 'init' }), {}, prepare)
    await vi.advanceTimersByTimeAsync(0)
    await lock.refreshStatus()
    const hints = log.info.mock.calls.filter(x => String(x[1]).includes('Hide Lock\'s Contact Sensor'))
    expect(hints).toHaveLength(1)
  })
})
