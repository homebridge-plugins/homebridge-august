import type { Sample } from '@bwp91/plugin-ui-kit/testing'

/** Made-up data for the tests and for `npm run ui:preview`. */
export default {
  config: {
    name: 'August',
    credentials: { augustId: 'user@example.com' },
    options: {
      refreshRate: 60,
      devices: [
        { lockId: 'aaaa-1111', configLockName: 'Front', logging: 'debug' },
      ],
    },
  },
  accessories: [
    {
      UUID: '1',
      displayName: 'Front Door',
      context: { lockId: 'AAAA1111', model: 'AUG-SL05', firmwareRevision: '2.1.0' },
    },
    {
      UUID: '2',
      displayName: 'Shed',
      context: { lockId: 'BBBB2222', model: 'AUG-MD01' },
    },
  ],
} satisfies Sample
