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

/** Give `details` for a lock that is polled, the first time at once. */
function setUpLock(context: Record<string, any> = {}, details?: () => Promise<unknown>) {
  const client = {
    lock: vi.fn<() => Promise<unknown>>(async () => locked),
    unlock: vi.fn<() => Promise<unknown>>(async () => unlocked),
    details: vi.fn(details),
    addSimpleProps,
  }
  const accessory = new PluginAccessory('Front Door', hap.uuid.generate('LOCK1'))
  accessory.context = context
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
