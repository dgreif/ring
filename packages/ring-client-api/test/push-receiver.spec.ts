import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as PushReceiverModule from '@eneris/push-receiver'
import { RingApi } from '../api.ts'
import { locationsResponse } from './fixtures/locations.ts'
import { buildRingDevicesResponse } from './fixtures/ring-devices.ts'
import { createMockRestClient } from './fixtures/mock-websocket.ts'
import { clientApi, deviceApi } from '../rest-client.ts'

// The real receiver, so destroy() runs the library's own code. Only connect() is
// replaced, by a promise each test settles itself, so nothing reaches the network.
interface Deferred {
  promise: Promise<void>
  resolve: () => void
  reject: (e: Error) => void
}
const { receivers, deferred } = vi.hoisted(() => ({
  receivers: [] as {
    destroy: ReturnType<typeof vi.fn>
    onNotification: ReturnType<typeof vi.fn>
    connect: Deferred
  }[],
  deferred: (): Deferred => {
    const d = {} as Deferred
    d.promise = new Promise<void>((resolve, reject) => {
      d.resolve = resolve
      d.reject = reject
    })
    return d
  },
}))
vi.mock('@eneris/push-receiver', async (importOriginal) => {
  const { PushReceiver } = await importOriginal<typeof PushReceiverModule>()
  class TestPushReceiver extends PushReceiver {
    constructor(...args: ConstructorParameters<typeof PushReceiver>) {
      super(...args)
      const connect = deferred(),
        destroy = vi.fn(this.destroy)
      Object.assign(this, { connect: () => connect.promise, destroy })
      receivers.push({
        destroy,
        onNotification: vi.spyOn(this as any, 'onNotification'),
        connect,
      })
    }
  }
  return { PushReceiver: TestPushReceiver }
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('RingApi push receiver', () => {
  let api: RingApi

  beforeEach(() => {
    receivers.length = 0
    api = new RingApi({ refreshToken: 'test-refresh' })
    // Replace the real rest client so we never hit the network
    ;(api as any).restClient = createMockRestClient(({ url }) => {
      if (url === deviceApi('locations')) {
        return Promise.resolve(locationsResponse)
      }
      if (url === clientApi('ring_devices')) {
        return Promise.resolve(buildRingDevicesResponse())
      }
      return Promise.resolve({})
    })
  })

  afterEach(() => {
    api.disconnect()
  })

  it('destroys the push receiver on disconnect', async () => {
    await api.getLocations()
    expect(receivers).toHaveLength(1)
    receivers[0].connect.resolve()
    await settle()
    expect(receivers[0].onNotification).toHaveBeenCalledTimes(1)

    api.disconnect()

    expect(receivers[0].destroy).toHaveBeenCalledTimes(1)
  })

  it('does not start a push receiver after disconnect', async () => {
    const locations = api.getLocations()
    api.disconnect()
    await locations

    expect(receivers).toHaveLength(0)
  })

  it.each([
    ['resolves', (r: (typeof receivers)[0]) => r.connect.resolve()],
    [
      'rejects',
      (r: (typeof receivers)[0]) => r.connect.reject(new Error('no network')),
    ],
  ])(
    'cleans up when disconnect() comes before connect() %s',
    async (_, settleConnect) => {
      await api.getLocations()
      expect(receivers).toHaveLength(1)

      api.disconnect()
      settleConnect(receivers[0])
      await settle()

      // once by disconnect(), once more when connect() settles. A "Client destroyed"
      // rejection left unhandled by either would fail the run
      expect(receivers[0].destroy).toHaveBeenCalledTimes(2)
      expect(receivers[0].onNotification).not.toHaveBeenCalled()
    },
  )
})
