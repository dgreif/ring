import { EventEmitter } from 'node:events'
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
  vi.useRealTimers()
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

it('handles shutdown cancellation from the receiver reconnect timer', async () => {
  vi.doUnmock('@eneris/push-receiver')
  vi.resetModules()
  const [
      { PushReceiver: ActualPushReceiver },
      { RingApi: ActualRingApi },
      util,
    ] = await Promise.all([
      import('@eneris/push-receiver'),
      import('../api.ts'),
      import('../util.ts'),
    ]),
    receiverErrors = vi.spyOn(util, 'logError').mockImplementation(() => {})
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

  let finishRegistration!: () => void,
    readyListener!: () => void,
    registrationCount = 0,
    unhandledRejection = false
  const registration = new Promise<void>((resolve) => {
      finishRegistration = resolve
    }),
    credentials = {
      fcm: {
        token: 'fcm-token',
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
      config: {
        bundleId: 'receiver.push.com',
        projectId: 'ring-17770',
        vapidKey: '',
      },
    },
    sockets: Array<EventEmitter & Record<string, ReturnType<typeof vi.fn>>> =
      [],
    socketConstructor = vi.spyOn(tls, 'TLSSocket').mockImplementation(
      class extends EventEmitter {
        setKeepAlive = vi.fn()
        connect = vi.fn()
        write = vi.fn(() => true)
        end = vi.fn()
        destroy = vi.fn()

        constructor() {
          super()
          sockets.push(this)
        }
      } as any,
    ),
    restClient = createMockRestClient(({ url }) => {
      if (url === deviceApi('locations')) {
        return Promise.resolve(locationsResponse)
      }
      if (url === clientApi('ring_devices')) {
        return Promise.resolve(buildRingDevicesResponse())
      }
      return Promise.resolve({})
    }),
    api = new ActualRingApi({ refreshToken: 'test-refresh' }),
    onUnhandledRejection = () => {
      unhandledRejection = true
    }

  restClient._internalOnly_pushNotificationCredentials = credentials
  vi.spyOn(ActualPushReceiver.prototype, 'registerIfNeeded').mockImplementation(
    async () => {
      if (++registrationCount === 1) {
        return credentials
      }
      await registration
      return credentials
    },
  )
  vi.spyOn(ActualPushReceiver.prototype, 'onReady').mockImplementation(
    (listener) => {
      readyListener = listener
      return () => {}
    },
  )
  ;(api as any).restClient = restClient
  process.on('unhandledRejection', onUnhandledRejection)

  try {
    await api.getLocations()
    await new Promise((resolve) => setImmediate(resolve))
    expect(registrationCount).toBe(1)
    expect(
      readyListener,
      receiverErrors.mock.calls
        .map(([error]) =>
          error instanceof Error ? error.stack : String(error),
        )
        .join('\n'),
    ).toBeTypeOf('function')
    expect(sockets).toHaveLength(1)

    readyListener()
    sockets[0].emit('close')
    await vi.advanceTimersByTimeAsync(1000)
    expect(registrationCount).toBe(2)

    api.disconnect()
    finishRegistration()
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))

    expect(sockets).toHaveLength(1)
    expect(socketConstructor).toHaveBeenCalledTimes(1)
    expect(unhandledRejection).toBe(false)
  } finally {
    process.off('unhandledRejection', onUnhandledRejection)
    api.disconnect()
  }
})
