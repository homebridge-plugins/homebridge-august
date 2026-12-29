/* Copyright(C) 2026, homebridge-plugins (https://github.com/homebridge-plugins). All rights reserved.
 *
 * lock-state.ts: what an answer or an event of August says about a lock.
 */

export type DoorPosition = 'open' | 'closed' | 'unknown'

/** The part of an answer or event that is about the state, with the flags that august-yale adds to it. */
interface StateText {
  status?: string
  doorState?: string
  state?: {
    open?: boolean
    closed?: boolean
  }
}

/**
 * @returns The position of the door, or undefined when August says nothing about
 * it. A lock on which DoorSense is not set up has the text 'init'.
 */
export function doorPosition(from: StateText | undefined): DoorPosition | undefined {
  const { doorState, state } = from ?? {}
  if (state?.open || doorState === 'open') {
    return 'open'
  }
  if (state?.closed || doorState === 'closed') {
    return 'closed'
  }
  return doorState ? 'unknown' : undefined
}
