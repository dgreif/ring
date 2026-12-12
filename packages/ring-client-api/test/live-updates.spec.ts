import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { firstValueFrom } from 'rxjs'
import { filter, take } from 'rxjs/operators'
import { RingApi } from '../api.ts'
import { RingCamera } from '../ring-camera.ts'
import { PushNotificationAction } from '../ring-types.ts'
import { locationsResponse, userLocation } from './fixtures/locations.ts'
import {
  buildRingDevicesResponse,
  doorbellCamera,
  stickupCamera,
} from './fixtures/ring-devices.ts'
import { createMockRestClient } from './fixtures/mock-websocket.ts'
import { clientApi, deviceApi } from '../rest-client.ts'

function mockRestForCamera() {
  return createMockRestClient(() => Promise.resolve({})) as any
}

describe('Live updates — camera / chime polling', () => {
  let restClient: ReturnType<typeof createMockRestClient>,
    api: RingApi,
    ringDevicesCall = 0

  beforeEach(() => {
    ringDevicesCall = 0
    restClient = createMockRestClient(({ url }) => {
      if (url === deviceApi('locations')) {
        return Promise.resolve(locationsResponse)
      }
      if (url === clientApi('ring_devices')) {
        ringDevicesCall++
        const base = buildRingDevicesResponse()
        if (ringDevicesCall > 1) {
          return Promise.resolve({
            ...base,
            stickup_cams: [
              {
                ...stickupCamera,
                led_status: 'on',
                battery_life: '50',
              },
            ],
          })
        }
        return Promise.resolve(base)
      }
      return Promise.resolve({})
    })

    api = new RingApi({
      refreshToken: 'test-refresh',
      cameraStatusPollingSeconds: 0.05,
    })
    ;(api as any).restClient = restClient
  })

  afterEach(() => {
    api.disconnect()
  })

  it('polls ring_devices and pushes updates into camera.onData', async () => {
    const [location] = await api.getLocations(),
      garage = location.cameras.find((c) => c.id === stickupCamera.id)!

    expect(garage.data.led_status).toBe('off')

    const updated = await firstValueFrom(
      garage.onData.pipe(
        filter((d) => (d as any).led_status === 'on'),
        take(1),
      ),
    )

    expect((updated as any).led_status).toBe('on')
    expect((updated as any).battery_life).toBe('50')
    expect(ringDevicesCall).toBeGreaterThan(1)
  })

  it('refetches when a device requests an update', async () => {
    const [location] = await api.getLocations(),
      frontDoor = location.cameras.find((c) => c.id === doorbellCamera.id)!

    // Wait until polling has started at least once
    await vi.waitFor(() => expect(ringDevicesCall).toBeGreaterThanOrEqual(1))
    const before = ringDevicesCall

    frontDoor.requestUpdate()

    await vi.waitFor(() => expect(ringDevicesCall).toBeGreaterThan(before))
  })

  it('coalesces poll ticks while ring_devices is unresolved and resumes after recovery', async () => {
    const [location] = await api.getLocations(),
      garage = location.cameras.find((c) => c.id === stickupCamera.id)!
    let resolvePendingRequest!: (response: unknown) => void,
      pollRequests = 0
    const updatedResponse = {
        ...buildRingDevicesResponse(),
        stickup_cams: [
          {
            ...stickupCamera,
            led_status: 'on',
            battery_life: '50',
          },
        ],
      },
      pendingResponse = new Promise<unknown>((resolve) => {
        resolvePendingRequest = resolve
      })

    restClient.request.mockImplementation(({ url }: { url: string }) => {
      if (url === clientApi('ring_devices')) {
        pollRequests++
        return pollRequests === 1
          ? pendingResponse
          : Promise.resolve(updatedResponse)
      }

      return Promise.resolve({})
    })

    await vi.waitFor(() => expect(pollRequests).toBe(1))
    await new Promise((resolve) => setTimeout(resolve, 180))
    expect(pollRequests).toBe(1)

    const updated = firstValueFrom(
      garage.onData.pipe(
        filter((data) => (data as any).led_status === 'on'),
        take(1),
      ),
    )
    resolvePendingRequest(updatedResponse)

    await updated
    await vi.waitFor(() => expect(pollRequests).toBeGreaterThan(1))
  })
})

describe('Live updates — camera push notifications', () => {
  it('processPushNotification emits motion on onMotionDetected', async () => {
    const camera = new RingCamera(
        doorbellCamera as any,
        true,
        mockRestForCamera(),
        false,
      ),
      motionPromise = firstValueFrom(
        camera.onMotionDetected.pipe(
          filter((m) => m === true),
          take(1),
        ),
      )

    camera.processPushNotification({
      version: '2.0.0',
      android_config: {
        category: PushNotificationAction.Motion,
        body: 'Motion detected at Front Door',
      },
      analytics: {
        server_correlation_id: 'c1',
        server_id: 'com.ring.pns',
        subcategory: 'motion',
        triggered_at: 0,
        sent_at: 0,
        referring_item_type: 'device',
        referring_item_id: '1001',
      },
      data: {
        device: {
          e2ee_enabled: false,
          id: 1001,
          kind: 'lpd_v1',
          name: 'Front Door',
        },
        event: {
          ding: {
            id: 'ding-uuid-1',
            created_at: '2024-01-01T00:00:00Z',
            subtype: 'motion',
            detection_type: 'motion',
          },
          eventito: { type: 'motion', timestamp: 0 },
          riid: 'r1',
          is_sidewalk: false,
          live_session: {
            streaming_data_hash: 'h',
            active_streaming_profile: 'rms',
            default_audio_route: 'speaker',
            max_duration: 60,
          },
        },
        location: { id: userLocation.location_id },
      },
    } as any)

    expect(await motionPromise).toBe(true)
  })
})
