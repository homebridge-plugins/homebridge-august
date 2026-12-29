/* Copyright(C) 2026, homebridge-plugins (https://github.com/homebridge-plugins). All rights reserved.
 *
 * lock-state.ts: what an answer or an event of August says about a lock.
 */

export type LockPosition = 'locked' | 'unlocked' | 'moving' | 'unknown'
/** 'none' is a lock on which DoorSense, the door sensor of August, is not set up. */
export type DoorPosition = 'open' | 'closed' | 'unknown' | 'none'

/** The part of an answer or event that is about the state, with the flags that august-yale adds to it. */
interface StateText {
  status?: string
  doorState?: string
  state?: {
    locked?: boolean
    unlocked?: boolean
    locking?: boolean
    unlocking?: boolean
    open?: boolean
    closed?: boolean
  }
}

/** Texts about the lock itself. Events can also have others, such as one about the bridge. */
const LOCK_TEXT_PATTERN = /^(?:unknown$|kAugLockState_)|LOCK_JAMMED$/

/**
 * @returns The position of the lock, or undefined when August says nothing about
 * it. A text that is not known, such as one for a bolt that is stuck, is
 * 'unknown': a lock is never locked because nothing says otherwise.
 */
export function lockPosition(from: StateText | undefined): LockPosition | undefined {
  const { state, status } = from ?? {}
  if (Boolean(state?.locked) !== Boolean(state?.unlocked)) {
    return state?.locked
      ? 'locked'
      : 'unlocked'
  }
  if (state?.locking || state?.unlocking) {
    return 'moving'
  }
  return LOCK_TEXT_PATTERN.test(status ?? '')
    ? 'unknown'
    : undefined
}

/**
 * What August says when DoorSense is not set up. The library yalexs of Home
 * Assistant reads these the same way. It also does so for an empty or missing
 * text, but August leaves the text out for a lock that it cannot reach as well.
 */
const NO_DOORSENSE_TEXTS = ['init', 'kAugDoorState_Init']

/** @returns The position of the door, or undefined when August says nothing about it. */
export function doorPosition(from: StateText | undefined): DoorPosition | undefined {
  const { doorState, state } = from ?? {}
  if (state?.open || doorState === 'open') {
    return 'open'
  }
  if (state?.closed || doorState === 'closed') {
    return 'closed'
  }
  if (doorState && NO_DOORSENSE_TEXTS.includes(doorState)) {
    return 'none'
  }
  return doorState ? 'unknown' : undefined
}

/** @returns When August got the state in an answer to a poll, in ms. NaN when it does not say. */
export function statusTime(status: { dateTime?: string } | undefined): number {
  return Date.parse(status?.dateTime ?? '')
}

/**
 * @param timetoken - When PubNub got the event: tenths of microseconds since 1970.
 * @returns The same in ms.
 */
export function eventTime(timetoken: unknown): number {
  return Number(timetoken) / 10_000 || Date.now()
}

/**
 * Whether the state in an answer to a poll can be used. A poll can have been on
 * its way when an event came, or August can be behind with it, so an answer that
 * is not newer than what is known is old.
 *
 * @param at - The time of the state in the answer, see statusTime().
 * @param knownAt - The time of the state that is known, 0 when there is none.
 */
export function isNews(at: number, knownAt: number): boolean {
  return knownAt === 0 || at > knownAt
}
