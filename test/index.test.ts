/* Copyright(C) 2026, homebridge-plugins (https://github.com/homebridge-plugins). All rights reserved.
 *
 * index.test.ts: when the locks are HomeKit locks, and when Matter locks.
 */
import type { API, Logging, PlatformConfig } from 'homebridge'

import { describe, expect, it, vi } from 'vitest'

import registerPlugin from '../src/index.js'
import { AugustPlatform } from '../src/Platform.HAP.js'
import { AugustMatterPlatform } from '../src/platform.matter.js'

vi.mock('august-yale', () => ({
  default: vi.fn(),
}))

/** The platform that the plugin starts on a bridge with these Matter settings. */
function start(matter: object, options = {}) {
  let Platform!: new (log: Logging, config: PlatformConfig, api: API) => unknown
  const api = {
    on: vi.fn(),
    registerPlatform: (_plugin: string, _platform: string, constructor: typeof Platform) => {
      Platform = constructor
    },
    ...matter,
  } as unknown as API
  registerPlugin(api)
  const log = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    success: vi.fn(),
  } as unknown as Logging
  return new Platform(log, { platform: 'August', name: 'August', options }, api)
}

const matterOn = {
  isMatterAvailable: () => true,
  isMatterEnabled: () => true,
}

describe('homekit or matter', () => {
  it.each([
    [
      'matter is on',
      {
        ...matterOn,
        isMatterExternalsOnly: () => false,
      },
    ],
    // isMatterExternalsOnly() came with Homebridge 2.5
    ['matter is on, before homebridge 2.5', matterOn],
  ])('uses matter when %s', (_name, matter) => {
    expect(start(matter)).toBeInstanceOf(AugustMatterPlatform)
  })

  it.each([
    [
      'matter is only on for external accessories',
      {
        ...matterOn,
        isMatterExternalsOnly: () => true,
      },
      {},
    ],
    [
      'matter is off',
      {
        ...matterOn,
        isMatterEnabled: () => false,
      },
      {},
    ],
    ['homebridge does not know matter', {}, {}],
    [
      'the user disabled matter',
      matterOn,
      { disableMatter: true },
    ],
  ])('uses homekit when %s', (_name, matter, options) => {
    const platform = start(matter, options)
    expect(platform).toBeInstanceOf(AugustPlatform)
    expect(platform).not.toBeInstanceOf(AugustMatterPlatform)
  })
})
