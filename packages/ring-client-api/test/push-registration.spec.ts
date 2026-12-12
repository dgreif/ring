import { afterEach, describe, expect, it, vi } from 'vitest'
import { PushReceiver } from '@eneris/push-receiver'
import { RingApi } from '../api.ts'
import { clientApi, deviceApi } from '../rest-client.ts'
import { createMockRestClient } from './fixtures/mock-websocket.ts'
import { locationsResponse } from './fixtures/locations.ts'
import {
  buildRingDevicesResponse,
  intercomDevice,
} from './fixtures/ring-devices.ts'

describe('push token registration', () => {
  const receivers = PushReceiver as unknown as {
    instances: Array<{ emitToken: (token: string) => void }>
  }
  let api: RingApi

  afterEach(() => {
    api?.disconnect()
    receivers.instances.length = 0
  })

  function countRequests(
    restClient: ReturnType<typeof createMockRestClient>,
    url: string,
    method?: string,
  ) {
    return restClient.request.mock.calls.filter(
      ([options]: [{ url: string; method?: string }]) =>
        options.url === url && (!method || options.method === method),
    ).length
  }

  async function createApi(
    requestImpl?: Parameters<typeof createMockRestClient>[0],
  ) {
    const restClient = createMockRestClient((options) => {
      if (options.url === deviceApi('locations')) {
        return Promise.resolve(locationsResponse)
      }
      if (options.url === clientApi('ring_devices')) {
        return Promise.resolve(buildRingDevicesResponse())
      }
      return requestImpl ? requestImpl(options) : Promise.resolve({})
    })
    api = new RingApi({ refreshToken: 'test-refresh' })
    ;(api as any).restClient = restClient
    const receiverCount = receivers.instances.length
    await api.getLocations()
    const receiver = receivers.instances[receiverCount]
    return { restClient, receiver }
  }

  it('resubscribes enabled intercoms after the token is registered', async () => {
    const { restClient, receiver } = await createApi()

    receiver.emitToken('token-1')

    await vi.waitFor(() => {
      expect(
        countRequests(
          restClient,
          clientApi(`doorbots/${intercomDevice.id}/subscribe`),
          'POST',
        ),
      ).toBe(1)
    })
  })

  it('does not undo an explicit intercom unsubscribe', async () => {
    const { restClient, receiver } = await createApi(),
      intercom = (await api.getLocations())[0].intercoms[0]

    await intercom.unsubscribeFromDingEvents()
    intercom.updateData({ ...intercom.data, subscribed: true })
    receiver.emitToken('token-1')

    await vi.waitFor(() => {
      expect(countRequests(restClient, clientApi('device'), 'PATCH')).toBe(1)
    })
    expect(
      countRequests(
        restClient,
        clientApi(`doorbots/${intercomDevice.id}/subscribe`),
        'POST',
      ),
    ).toBe(0)
    expect(
      countRequests(
        restClient,
        clientApi(`doorbots/${intercomDevice.id}/unsubscribe`),
        'POST',
      ),
    ).toBe(1)
  })

  it('retries registration after a failed push token PATCH', async () => {
    let patchAttempts = 0
    const request = vi.fn(({ url }: { url: string }) => {
        if (url === clientApi('device') && patchAttempts++ === 0) {
          return Promise.reject(new Error('temporary PATCH failure'))
        }
        return Promise.resolve({})
      }),
      { restClient, receiver } = await createApi(request)

    receiver.emitToken('token-1')
    await vi.waitFor(() => {
      expect(countRequests(restClient, clientApi('device'), 'PATCH')).toBe(1)
    })
    expect(
      countRequests(
        restClient,
        clientApi(`doorbots/${intercomDevice.id}/subscribe`),
        'POST',
      ),
    ).toBe(0)

    restClient.onSession.next({})

    await vi.waitFor(() => {
      expect(countRequests(restClient, clientApi('device'), 'PATCH')).toBe(2)
      expect(
        countRequests(
          restClient,
          clientApi(`doorbots/${intercomDevice.id}/subscribe`),
          'POST',
        ),
      ).toBe(1)
    })
  })

  it('retries intercom subscriptions after a partial subscription failure', async () => {
    const subscribeUrl = clientApi(`doorbots/${intercomDevice.id}/subscribe`)
    let subscriptionAttempts = 0
    const request = vi.fn(({ url }: { url: string }) => {
        if (url === subscribeUrl && subscriptionAttempts++ === 0) {
          return Promise.reject(new Error('temporary subscription failure'))
        }
        return Promise.resolve({})
      }),
      { restClient, receiver } = await createApi(request)

    receiver.emitToken('token-1')

    await vi.waitFor(() => {
      expect(countRequests(restClient, subscribeUrl, 'POST')).toBe(1)
    })
    restClient.onSession.next({})

    await vi.waitFor(() => {
      expect(countRequests(restClient, subscribeUrl, 'POST')).toBe(2)
    })
  })

  it('resubscribes after a successful session refresh with the same token', async () => {
    const { restClient, receiver } = await createApi()

    receiver.emitToken('token-1')
    await vi.waitFor(() => {
      expect(
        countRequests(
          restClient,
          clientApi(`doorbots/${intercomDevice.id}/subscribe`),
          'POST',
        ),
      ).toBe(1)
    })

    restClient.onSession.next({})

    await vi.waitFor(() => {
      expect(countRequests(restClient, clientApi('device'), 'PATCH')).toBe(2)
      expect(
        countRequests(
          restClient,
          clientApi(`doorbots/${intercomDevice.id}/subscribe`),
          'POST',
        ),
      ).toBe(2)
    })
  })

  it('orders an explicit unsubscribe after an in-flight recovery subscription', async () => {
    const subscribeUrl = clientApi(`doorbots/${intercomDevice.id}/subscribe`),
      unsubscribeUrl = clientApi(`doorbots/${intercomDevice.id}/unsubscribe`)
    let resolveSubscribe!: (response: unknown) => void
    const request = vi.fn(({ url }: { url: string }) => {
        if (url === subscribeUrl) {
          return new Promise((resolve) => {
            resolveSubscribe = resolve
          })
        }
        return Promise.resolve({})
      }),
      { restClient, receiver } = await createApi(request),
      intercom = (await api.getLocations())[0].intercoms[0]

    receiver.emitToken('token-1')
    await vi.waitFor(() => expect(resolveSubscribe).toBeTypeOf('function'))

    const unsubscribe = intercom.unsubscribeFromDingEvents()
    await Promise.resolve()
    expect(countRequests(restClient, unsubscribeUrl, 'POST')).toBe(0)

    resolveSubscribe({})
    await unsubscribe

    expect(countRequests(restClient, subscribeUrl, 'POST')).toBe(1)
    expect(countRequests(restClient, unsubscribeUrl, 'POST')).toBe(1)
    expect(
      restClient.request.mock.calls.findIndex(
        ([options]: [{ url: string }]) => options.url === subscribeUrl,
      ),
    ).toBeLessThan(
      restClient.request.mock.calls.findIndex(
        ([options]: [{ url: string }]) => options.url === unsubscribeUrl,
      ),
    )
  })

  it('does not resubscribe after disconnect while token registration is pending', async () => {
    let resolvePatch!: (response: unknown) => void
    const request = vi.fn(({ url }: { url: string }) => {
        if (url === clientApi('device')) {
          return new Promise((resolve) => {
            resolvePatch = resolve
          })
        }
        return Promise.resolve({})
      }),
      { restClient, receiver } = await createApi(request)

    receiver.emitToken('token-1')
    await vi.waitFor(() => expect(resolvePatch).toBeTypeOf('function'))
    api.disconnect()
    resolvePatch({})
    await Promise.resolve()

    expect(
      countRequests(
        restClient,
        clientApi(`doorbots/${intercomDevice.id}/subscribe`),
        'POST',
      ),
    ).toBe(0)
  })
})
