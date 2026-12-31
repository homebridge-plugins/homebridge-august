import { openPage } from '@bwp91/plugin-ui-kit/testing'
import { afterEach, describe, expect, it } from 'vitest'

import ui from './main.js'
import sample from './sample.js'

afterEach(() => {
  document.body.innerHTML = ''
})

function open(data = {}) {
  return openPage(ui, {
    ...sample,
    ...data,
  }, 'August')
}

describe('the settings page', () => {
  it('keeps all settings as they were when a user looks around and saves', async () => {
    const { click, host } = await open()
    for (const { label } of [...ui.tabs, ui.tabs[0]]) {
      await click(label)
    }
    expect(host.save()).toEqual([
      { platform: 'August', ...sample.config },
    ])
  })

  it('gives a new user the first settings', async () => {
    const { click, host } = await open({ config: undefined })
    await click('Continue →')
    expect(host.save()).toEqual([
      { platform: 'August', name: 'August' },
    ])
  })

  it('opens on My Devices, so the settings form does not add its default values by itself', async () => {
    const { host, page } = await open()
    expect(page.find('[aria-current="page"]').text()).toBe('My Devices')
    expect(host.isFormShown).toBe(false)
  })

  it('shows the details of a lock', async () => {
    const { click, text } = await open()
    await click('My Devices')
    expect(text()).toContain('Lock IDAAAA1111')
    expect(text()).toContain('ModelAUG-SL05')
    expect(text()).toContain('Firmware Version2.1.0')
  })
})

describe('the locks in the settings', () => {
  it('go into options.devices, but not twice when the id is written in another way', async () => {
    const { click, host } = await open()
    await click('My Devices')
    await click('Add all devices to the config')
    expect(host.save()[0].options).toEqual({
      refreshRate: 60,
      devices: [
        ...sample.config.options.devices,
        { lockId: 'BBBB2222', configLockName: 'Shed' },
      ],
    })
  })

  it('hide with hide_device, and show again without it', async () => {
    const { click, host } = await open()
    await click('My Devices')
    await click('Hide this device from Apple Home')
    expect(host.save()[0].options.devices).toEqual([
      { ...sample.config.options.devices[0], hide_device: true },
    ])
    await click('Show this device in Apple Home')
    expect(host.save()[0].options.devices).toEqual(sample.config.options.devices)
  })

  it('go away, and leave the login and the other options', async () => {
    const { click, host } = await open()
    await click('My Devices')
    await click('Remove all devices from the config')
    await click('Confirm: Remove all devices from the config')
    expect(host.save()).toEqual([
      {
        platform: 'August',
        name: 'August',
        credentials: sample.config.credentials,
        options: { refreshRate: 60 },
      },
    ])
  })
})
