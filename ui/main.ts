import { definePluginUi, deviceFields, devicesTab, EXTERNAL_NOTE, settingsTab, supportTab } from '@bwp91/plugin-ui-kit'

import logo from '../branding/Homebridge_x_August.svg'
import Intro from './Intro.vue'

export default definePluginUi({
  name: 'homebridge-august',
  logo: { src: logo, width: '60%' },
  firstConfig: { name: 'August' },
  intro: Intro,
  // The settings form adds default values, also when a user only looks and presses Save. So it does not open by itself
  opens: 'devices',
  tabs: [
    settingsTab(),
    devicesTab({
      fields: deviceFields({
        id: device => device.context.lockId,
        // The name that it has in the settings
        idLabel: 'Lock ID',
        model: device => device.context.model,
        firmware: device => device.context.firmwareRevision,
      }),
      note: EXTERNAL_NOTE,
      config: {
        lists: ['options.devices'],
        idKey: 'lockId',
        idOf: device => device.context.lockId,
        // The name makes the entry easy to find in the settings. It is the name of now, so nothing is renamed
        newEntry: device => ({ lockId: device.context.lockId, configLockName: device.displayName }),
        hideKey: 'hide_device',
      },
    }),
    supportTab(),
  ],
})
