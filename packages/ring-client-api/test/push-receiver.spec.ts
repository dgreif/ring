import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PushReceiver } from '@eneris/push-receiver'
import { RingApi } from '../api.ts'
import { locationsResponse } from './fixtures/locations.ts'
import { buildRingDevicesResponse } from './fixtures/ring-devices.ts'
import { createMockRestClient } from './fixtures/mock-websocket.ts'
import { clientApi, deviceApi } from '../rest-client.ts'

const receivers = () =>
  (PushReceiver as unknown as { instances: { destroy: () => void }[] })
    .instances

describe('RingApi push receiver', () => {
  let api: RingApi

  beforeEach(() => {
    receivers().length = 0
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
    expect(receivers()).toHaveLength(1)

    api.disconnect()

    expect(receivers()[0].destroy).toHaveBeenCalledTimes(1)
  })

  it('does not start a push receiver after disconnect', async () => {
    const locations = api.getLocations()
    api.disconnect()
    await locations

    expect(receivers()).toHaveLength(0)
  })
})
