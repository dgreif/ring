import tls from 'node:tls'
import { afterEach, expect, it, vi } from 'vitest'
import { PushReceiver } from '@eneris/push-receiver'
import { RingApi } from '../api.ts'
import { clientApi, deviceApi } from '../rest-client.ts'
import { locationsResponse } from './fixtures/locations.ts'
import { buildRingDevicesResponse } from './fixtures/ring-devices.ts'
import { createMockRestClient } from './fixtures/mock-websocket.ts'

vi.unmock('@eneris/push-receiver')

afterEach(() => {
  vi.restoreAllMocks()
})

it('does not open a real receiver socket when registration completes after disconnect', async () => {
  let finishRegistration!: () => void
  const registration = new Promise<void>((resolve) => {
      finishRegistration = resolve
    }),
    credentials = {
      fcm: {
        token: 'new-fcm-token',
        installation: {
          token: 'installation',
          createdAt: 0,
          expiresIn: 100,
          refreshToken: 'refresh',
          fid: 'fid',
        },
      },
      gcm: {
        androidId: 'id',
        securityToken: 'security',
        appId: 'app',
        token: 'gcm',
      },
      keys: { privateKey: 'private', publicKey: 'public', authSecret: 'key' },
      config: { projectId: 'project', vapidKey: 'vapid', bundleId: 'ring' },
    },
    socket = vi.spyOn(tls, 'TLSSocket').mockImplementation(() => {
      throw new Error('Unexpected push socket')
    }),
    restClient = createMockRestClient(({ url }) => {
      if (url === deviceApi('locations')) {
        return Promise.resolve(locationsResponse)
      }
      if (url === clientApi('ring_devices')) {
        return Promise.resolve(buildRingDevicesResponse())
      }
      return Promise.resolve({})
    }),
    api = new RingApi({ refreshToken: 'test-refresh' })

  vi.spyOn(PushReceiver.prototype, 'registerIfNeeded').mockImplementation(
    async function (this: PushReceiver) {
      await registration
      this.emit('ON_CREDENTIALS_CHANGE', { newCredentials: credentials })
      return credentials
    },
  )
  ;(api as any).restClient = restClient

  await api.getLocations()
  api.disconnect()
  finishRegistration()
  await new Promise((resolve) => setImmediate(resolve))

  expect(restClient._internalOnly_pushNotificationCredentials).toBeUndefined()
  expect(socket).not.toHaveBeenCalled()
})
