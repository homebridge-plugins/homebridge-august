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
const { UNKNOWN } = Characteristic.LockCurrentState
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
  accessory.context = { ...context }
  // The lock did not move while Homebridge was off, unless `fromSearch` says so
  const { LockMechanismLockCurrentState } = context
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
    ...(LockMechanismLockCurrentState === undefined
      ? {}
      : {
          battery: 0.5,
          LockStatus: {
            status: LockMechanismLockCurrentState === SECURED
              ? 'locked'
              : 'unlocked',
          },
        }),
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

  it.each([
    'unknown',
    'kAugLockState_UnknownStaticPosition',
    'FAILED_BRIDGE_ERROR_LOCK_JAMMED',
    'something new',
  ])('is not shown as locked when it is %s, and is read by a later poll', async (status) => {
    const { client, current, lock } = setUpLock(lockedBefore(), async () => details(status))
    await vi.advanceTimersByTimeAsync(0)
    expect(await current.handleGetRequest()).toBe(UNKNOWN)

    client.details.mockResolvedValue(details('unlocked'))
    await lock.refreshStatus()
    expect(await current.handleGetRequest()).toBe(UNSECURED)
  })

  it('is not the one of the last run when august cannot be asked', async () => {
    const { current } = setUpLock(lockedBefore(), async () => {
      throw new Error('429')
    }, { LockStatus: undefined })
    await vi.advanceTimersByTimeAsync(0)
    expect(await current.handleGetRequest()).toBe(UNKNOWN)
  })

  it('is taken from the search for the locks when there are no polls', async () => {
    const { client, current } = setUpLock(lockedBefore(), undefined, details('unlocked'))
    await vi.advanceTimersByTimeAsync(0)
    expect(await current.handleGetRequest()).toBe(UNSECURED)
    expect(client.details).not.toHaveBeenCalled()
  })
})

describe('a poll after a lock event', () => {
  const EVENT_AT = Date.parse('2026-12-29T12:00:00.000Z')
  const { CONTACT_DETECTED: CLOSED, CONTACT_NOT_DETECTED: OPEN } = Characteristic.ContactSensorState
  const poll = (status: string, doorState: string | undefined, seconds: number) => ({
    battery: 0.5,
    LockStatus: {
      status,
      doorState,
      dateTime: new Date(EVENT_AT + seconds * 1000).toISOString(),
    },
  })

  /** A lock that was locked with the door closed, by an event at EVENT_AT. */
  async function afterEvent() {
    const made = setUpLock(lockedBefore(), async () => poll('unlocked', 'open', -60))
    await vi.advanceTimersByTimeAsync(0)
    made.lock.lockEvent = { status: 'locked', doorState: 'closed', state: {} }
    await made.lock.parseEventStatus(EVENT_AT)
    await made.lock.updateHomeKitCharacteristics()
    const door = made.accessory.getService(Service.ContactSensor)!.getCharacteristic(Characteristic.ContactSensorState)
    const shown = async () => [await made.current.handleGetRequest(), await door.handleGetRequest().catch((status: unknown) => status)]
    expect(await shown()).toEqual([SECURED, CLOSED])
    return { ...made, shown }
  }

  it.each([
    [
      'newer, as an event was missed, is used',
      'unlocked',
      'open',
      1,
      [UNSECURED, OPEN],
    ],
    [
      'older is not used',
      'unlocked',
      'open',
      -1,
      [SECURED, CLOSED],
    ],
    [
      'newer that does not know the lock takes locked away',
      'unknown',
      undefined,
      1,
      [UNKNOWN, NO_RESPONSE],
    ],
    [
      'newer without the door keeps the door',
      'locked',
      undefined,
      1,
      [SECURED, CLOSED],
    ],
  ])('that is %s', async (_name, status, doorState, seconds, expected) => {
    const { client, lock, shown } = await afterEvent()
    client.details.mockResolvedValue(poll(status as string, doorState as string | undefined, seconds as number))
    await lock.refreshStatus()
    expect(await shown()).toEqual(expected)
  })

  it('that does not know the lock and gives no time takes locked and closed away, until august knows it again', async () => {
    const { client, lock, shown } = await afterEvent()
    client.details.mockResolvedValue({
      battery: 0.5,
      LockStatus: { status: 'unknown' },
    })
    await lock.refreshStatus()
    expect(await shown()).toEqual([UNKNOWN, NO_RESPONSE])

    client.details.mockResolvedValue(poll('locked', 'closed', 0))
    await lock.refreshStatus()
    expect(await shown()).toEqual([SECURED, CLOSED])
  })

  it('is compared by the time that august gave the event', async () => {
    const time = await import('../src/lock-state.js')
    expect(time.eventTime(`${EVENT_AT}1234`)).toBeCloseTo(EVENT_AT, -1)
    expect(time.eventTime(undefined)).toBe(Date.now())
  })
})

describe('a lock event', () => {
  async function after(event: object) {
    const made = setUpLock(lockedBefore())
    await vi.advanceTimersByTimeAsync(0)
    expect(await made.current.handleGetRequest()).toBe(SECURED)
    made.lock.lockEvent = { state: {}, ...event }
    await made.lock.parseEventStatus()
    return made
  }

  it.each(['unknown', 'kAugLockState_UnknownStaticPosition', 'FAILED_BRIDGE_ERROR_LOCK_JAMMED'])('%s is not shown as locked', async (status) => {
    const { current } = await after({ status })
    expect(await current.handleGetRequest()).toBe(UNKNOWN)
  })

  it('about something else changes nothing', async () => {
    const { current } = await after({ status: 'associated_bridge_online' })
    expect(await current.handleGetRequest()).toBe(SECURED)
  })

  it('about something else does not bring an offline bridge back', async () => {
    const { lock } = await after({ status: 'locked' })
    await lock.setBridgeOffline(true, 'test')
    lock.lockEvent = { status: 'associated_bridge_offline', state: {} }
    await lock.parseEventStatus()
    expect(lock.bridgeOffline).toBe(true)
  })
})

describe('a lock that comes back after an outage', () => {
  const online = (status: string) => ({
    battery: 0.5,
    LockStatus: { status },
    Bridge: {
      status: { current: 'online' },
    },
  })

  /** Every change of the current state that HomeKit was told about. HAP leaves out the same value again. */
  function watch(current: hap.Characteristic) {
    const values: unknown[] = []
    current.on('change', ({ newValue, oldValue }) => {
      if (newValue !== oldValue) {
        values.push(newValue)
      }
    })
    return values
  }

  it.each([
    [
      'bridge',
      async (lock: any) => lock.setBridgeOffline(true, 'test'),
      async (lock: any) => lock.refreshStatus(),
    ],
    [
      'connection',
      async (lock: any) => lock.connectionChanged(true),
      async (lock: any) => lock.connectionChanged(false),
    ],
  ])('shows the state that august has now, and nothing in between (%s)', async (_name, goOffline, comeBack) => {
    const { client, current, lock } = setUpLock(lockedBefore(), async () => online('locked'))
    await vi.advanceTimersByTimeAsync(0)
    const values = watch(current)
    await goOffline(lock)
    expect(current.statusCode).toBe(NO_RESPONSE)

    client.details.mockResolvedValue(online('unlocked'))
    await comeBack(lock)
    expect(values).toEqual([UNSECURED])
    expect(current.statusCode).toBe(0)
  })

  it('is asked for its state, also without polls', async () => {
    const { client, current, lock } = setUpLock(lockedBefore())
    await vi.advanceTimersByTimeAsync(0)
    await lock.connectionChanged(true)
    client.details.mockResolvedValue(online('unlocked'))
    await lock.connectionChanged(false)
    expect(await current.handleGetRequest()).toBe(UNSECURED)
  })

  it('is not shown as locked when august does not answer', async () => {
    const { client, current, lock } = setUpLock(lockedBefore(), async () => online('locked'))
    await vi.advanceTimersByTimeAsync(0)
    await lock.connectionChanged(true)
    client.details.mockRejectedValue(new Error('429'))
    await lock.connectionChanged(false)
    expect(await current.handleGetRequest()).toBe(UNKNOWN)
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
      'gives an empty text for it',
      async () => details({ status: 'locked', doorState: '' }),
      {},
    ],
    [
      'gives a text that is not known',
      async () => details({ status: 'locked', doorState: 'something new' }),
      {},
    ],
    [
      'does not know the lock',
      async () => details({ status: 'unknown' }),
      {},
    ],
    [
      'says that DoorSense is not set up, but does not know the lock',
      async () => details({ status: 'unknown', doorState: 'init' }),
      {},
    ],
    [
      'says that DoorSense is not set up, but the bridge is offline',
      async () => details({ status: 'locked', doorState: 'init' }, 'offline'),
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

  it.each(['init', 'kAugDoorState_Init'])('that was there before is removed when august says %s, and comes back with DoorSense', async (doorState) => {
    const [context, prepare] = saved(CLOSED)
    const { accessory, client, lock, log } = setUpLock(context, async () => details({ status: 'locked', doorState }), {}, prepare)
    await vi.advanceTimersByTimeAsync(0)
    await lock.refreshStatus()
    expect(await door(accessory)).toBe('no sensor')
    // The lock itself stays, and the log says it once
    expect(accessory.getService(Service.LockMechanism)).toBeDefined()
    expect(log.info.mock.calls.filter(x => String(x[1]).includes('DoorSense is not set up'))).toHaveLength(1)

    // An answer that says nothing changes nothing
    client.details.mockResolvedValue(details({ status: 'locked' }))
    await lock.refreshStatus()
    expect(await door(accessory)).toBe('no sensor')

    client.details.mockResolvedValue(details({ status: 'locked', doorState: 'open' }))
    await lock.refreshStatus()
    expect(await door(accessory)).toBe(OPEN)
  })

  it('is removed without polls too, and comes back with an event', async () => {
    const [context, prepare] = saved(CLOSED)
    const { accessory, lock } = setUpLock(context, undefined, details({ status: 'locked', doorState: 'init' }), prepare)
    await vi.advanceTimersByTimeAsync(0)
    expect(await door(accessory)).toBe('no sensor')

    lock.lockEvent = { ...locked, doorState: 'closed' }
    await lock.parseEventStatus()
    expect(await door(accessory)).toBe(CLOSED)
  })

  it('stays when an old answer says that DoorSense is not set up, after an event about the door', async () => {
    const { accessory, client, lock } = setUpLock({}, async () => details({ status: 'locked', doorState: 'closed' }))
    await vi.advanceTimersByTimeAsync(0)
    const now = Date.now()
    lock.lockEvent = { ...locked, doorState: 'open' }
    await lock.parseEventStatus(now)
    const init = (at: number) => details({
      status: 'locked',
      doorState: 'init',
      dateTime: new Date(at).toISOString(),
    })
    client.details.mockResolvedValue(init(now - 1000))
    await lock.refreshStatus()
    expect(await door(accessory)).toBe(OPEN)

    client.details.mockResolvedValue(init(now + 1000))
    await lock.refreshStatus()
    expect(await door(accessory)).toBe('no sensor')
  })

  it('is not removed by an event, only by the next answer', async () => {
    const { accessory, lock } = setUpLock({}, async () => details({ status: 'locked', doorState: 'closed' }))
    await vi.advanceTimersByTimeAsync(0)
    lock.lockEvent = { ...locked, doorState: 'init' }
    await lock.parseEventStatus()
    expect(await door(accessory)).toBe(NO_RESPONSE)

    lock.platform.connectivity.execute.mockResolvedValue(details({ status: 'locked', doorState: 'init' }))
    await lock.refreshStatus()
    expect(await door(accessory)).toBe('no sensor')
  })

  it('is removed when the time in the answer stays the same, and comes back in the same way', async () => {
    const dateTime = new Date(Date.now() - 60_000).toISOString()
    const { accessory, client, lock } = setUpLock({}, async () => details({ status: 'locked', doorState: 'closed', dateTime }))
    await vi.advanceTimersByTimeAsync(0)
    expect(await door(accessory)).toBe(CLOSED)

    client.details.mockResolvedValue(details({ status: 'locked', doorState: 'init', dateTime }))
    await lock.refreshStatus()
    expect(await door(accessory)).toBe('no sensor')

    client.details.mockResolvedValue(details({ status: 'locked', doorState: 'open', dateTime }))
    await lock.refreshStatus()
    expect(await door(accessory)).toBe(OPEN)
  })

  it('does not show closed from an old answer after an event that DoorSense is not set up', async () => {
    const { accessory, client, lock } = setUpLock({}, async () => details({ status: 'locked', doorState: 'closed' }))
    await vi.advanceTimersByTimeAsync(0)
    const now = Date.now()
    lock.lockEvent = { ...locked, doorState: 'init' }
    await lock.parseEventStatus(now)
    client.details.mockResolvedValue(details({
      status: 'locked',
      doorState: 'closed',
      dateTime: new Date(now - 1000).toISOString(),
    }))
    await lock.refreshStatus()
    expect(await door(accessory)).toBe(NO_RESPONSE)
  })

  it('is removed from an external lock too', async () => {
    const { accessory } = setUpLock({}, undefined, {
      ...details({ status: 'locked', doorState: 'init' }),
      external: true,
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(await door(accessory)).toBe('no sensor')
  })

  it('stays away when the user hides it, also after open and closed', async () => {
    const [context, prepare] = saved(OPEN)
    const { accessory, client, lock } = setUpLock(context, async () => details({ status: 'locked', doorState: 'init' }), {
      lock: { hide_contactsensor: true },
    }, prepare)
    await vi.advanceTimersByTimeAsync(0)
    client.details.mockResolvedValue(details({ status: 'locked', doorState: 'open' }))
    await lock.refreshStatus()
    expect(await door(accessory)).toBe('no sensor')
  })

  it('is there on an external lock from the start, as homebridge does not save it', async () => {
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
    const { accessory, client, lock } = setUpLock({}, async () => details({ status: 'locked', doorState: 'closed' }))
    await vi.advanceTimersByTimeAsync(0)
    const state = accessory.getService(Service.ContactSensor)!.getCharacteristic(Characteristic.ContactSensorState)
    lock.lockEvent = { ...locked, doorState: 'something new' }
    await lock.parseEventStatus()
    await lock.updateHomeKitCharacteristics()
    expect(state.statusCode).toBe(NO_RESPONSE)

    const dateTime = new Date(Date.now() + 1000).toISOString()
    client.details.mockResolvedValue(details({ status: 'locked', doorState: 'closed', dateTime }))
    await lock.refreshStatus()
    expect(state.statusCode).toBe(0)
    expect(state.value).toBe(CLOSED)
  })

  it('tells once how to hide a sensor that never works', async () => {
    const [context, prepare] = saved(CLOSED)
    const { lock, log } = setUpLock(context, async () => details({ status: 'locked', doorState: 'something new' }), {}, prepare)
    await vi.advanceTimersByTimeAsync(0)
    await lock.refreshStatus()
    const hints = log.info.mock.calls.filter(x => String(x[1]).includes('Hide Lock\'s Contact Sensor'))
    expect(hints).toHaveLength(1)
  })
})
