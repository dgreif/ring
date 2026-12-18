import { afterEach, describe, expect, it, vi } from 'vitest'
import { RingApi } from '../api.ts'
import { RingCamera } from '../ring-camera.ts'
import { RingChime } from '../ring-chime.ts'
import {
  clientApi,
  deviceApi,
  deviceInfoApi,
  evmApi,
  locationInfoApi,
  shareServiceApi,
} from '../rest-client.ts'
import { createMockRestClient } from './fixtures/mock-websocket.ts'
import {
  LOCATION_ID,
  locationsResponse,
  userLocation,
} from './fixtures/locations.ts'
import {
  buildRingDevicesResponse,
  chimeDevice,
  doorbellCamera,
  onvifCamera,
  stickupCamera,
} from './fixtures/ring-devices.ts'
import { omit, sharedWiredIndoorCam } from './fixtures/shared-indoor-cam-v3.ts'

// Locations and devices shared through Ring's User Permissions (Standard or
// Advanced roles) are missing from the legacy endpoints, which return an
// empty object and empty device arrays respectively, but are returned by the
// v3 location_info and device_info endpoints.
const SHARED_LOCATION_ID = 'loc-shared-001',
  ADVANCED = '4234',
  LIMITED = '9999',
  sharedLocation = {
    ...userLocation,
    location_id: SHARED_LOCATION_ID,
    name: 'Shared Home',
    is_owner: false,
    operation_set: ADVANCED,
  },
  sharedStickupCam = {
    ...stickupCamera,
    id: 6001,
    description: 'Shared Hallway',
    location_id: SHARED_LOCATION_ID,
    owned: false,
    operation_set: ADVANCED,
  },
  sharedDoorbell = {
    ...doorbellCamera,
    id: 6002,
    kind: 'lpd_v2',
    description: 'Shared Front Door',
    location_id: SHARED_LOCATION_ID,
    owned: false,
    operation_set: LIMITED,
  },
  sharedChime = {
    ...chimeDevice,
    id: 6003,
    location_id: SHARED_LOCATION_ID,
    owned: false,
  },
  deviceOperationSets = {
    [ADVANCED]: { device_alerts_manage: {}, device_history_view: {} },
    [LIMITED]: { device_history_view: {} },
  },
  emptyRingDevices = () =>
    buildRingDevicesResponse({
      doorbots: [],
      authorized_doorbots: [],
      stickup_cams: [],
      chimes: [],
      base_stations: [],
      beams_bridges: [],
      other: [],
    }),
  historyEvent = {
    source_id: '6001',
    event_id: '7715986963080253761',
    start_time: '2026-12-06T00:50:05.867Z',
    end_time: '2026-12-06T00:50:40.257Z',
    event_type: 'motion',
    duration_ms: 34390,
    state: 'timed_out',
    recording_status: 'ready',
    is_favorite: false,
    cv: {
      person_detected: true,
      detection_type: 'human',
      stream_broken: false,
    },
  },
  v3Health = {
    rssi: -27,
    rssi_category: 'good',
    battery_percentage_category: 'unknown',
    firmware_version: '24.0.4',
    firmware_version_status: 'Up to Date',
    last_update_time: 1796518242,
    wifi_is_ring_network: false,
    packet_loss: -1,
    packet_loss_category: 'NA',
  }

type MockRestClient = ReturnType<typeof createMockRestClient>

function notFoundError() {
  // The error RingRestClient throws for clients_api 404s
  return new Error('Not found with response: ', {
    cause: { response: { status: 404 } },
  })
}

function requestedUrls(restClient: MockRestClient) {
  return restClient.request.mock.calls.map(
    ([options]: [{ url: string }]) => options.url,
  )
}

function countRequests(restClient: MockRestClient, url: string) {
  return requestedUrls(restClient).filter((u: string) => u === url).length
}

function createApi(restClient: MockRestClient) {
  const api = new RingApi({ refreshToken: 'test-refresh' })
  ;(api as any).restClient = restClient
  return api
}

// The Ring cloud as seen by an account that owns nothing and has a role on
// SHARED_LOCATION_ID
function sharedAccountRestClient(
  overrides: (options: {
    url: string
    method?: string
  }) => Promise<unknown> | undefined = () => undefined,
) {
  return createMockRestClient((options) => {
    const override = overrides(options)
    if (override) {
      return override
    }

    const { url } = options
    if (url === deviceApi('locations')) {
      return Promise.resolve({})
    }
    if (url === clientApi('ring_devices')) {
      return Promise.resolve(emptyRingDevices())
    }
    if (url === locationInfoApi('locations')) {
      return Promise.resolve({ user_locations: [sharedLocation] })
    }
    if (url === deviceInfoApi('devices')) {
      return Promise.resolve({
        devices: [sharedStickupCam, sharedDoorbell, sharedChime],
        device_operation_sets: deviceOperationSets,
      })
    }
    if (url.startsWith(evmApi('history/devices'))) {
      return Promise.resolve({
        events: [historyEvent],
        pagination_key: 'next-page',
      })
    }
    if (url.startsWith(clientApi(''))) {
      // Legacy per-device endpoints don't know shared devices.  Subscribing
      // to dings and motions does work for them on the real Ring cloud.
      return url.endsWith('subscribe')
        ? Promise.resolve({})
        : Promise.reject(notFoundError())
    }
    return Promise.resolve({})
  })
}

describe('locations and devices shared through user permissions', () => {
  let api: RingApi | undefined

  afterEach(() => {
    api?.disconnect()
    api = undefined
  })

  it('discovers shared locations and devices that the legacy endpoints omit', async () => {
    api = createApi(sharedAccountRestClient())

    const [location, ...rest] = await api.getLocations(),
      hallway = location.cameras.find((c) => c.id === sharedStickupCam.id)!,
      door = location.cameras.find((c) => c.id === sharedDoorbell.id)!

    expect(rest).toEqual([])
    expect(location.locationId).toBe(SHARED_LOCATION_ID)
    expect(location.name).toBe('Shared Home')
    expect(location.cameras.map((c) => c.id).sort()).toEqual([6001, 6002])
    expect(door.isDoorbot).toBe(true)
    expect(hallway.isDoorbot).toBe(false)
    expect(location.chimes.map((c) => c.id)).toEqual([6003])
    expect(
      [...location.cameras, ...location.chimes].every((d) => d.isShared),
    ).toBe(true)
    expect(hallway.canPerformOperation('device_alerts_manage')).toBe(true)
    expect(door.canPerformOperation('device_alerts_manage')).toBe(false)
  })

  it('leaves owned devices as they were, and ignores owned devices only v3 returns', async () => {
    const ownedOnlyInV3 = {
        ...stickupCamera,
        id: 6100,
        kind: 'some_new_owned_kind',
        owned: true,
      },
      restClient = createMockRestClient(({ url }) => {
        switch (url) {
          case deviceApi('locations'):
            return Promise.resolve(locationsResponse)
          case clientApi('ring_devices'):
            return Promise.resolve(buildRingDevicesResponse())
          case locationInfoApi('locations'):
            // v3 returns the owned location too
            return Promise.resolve({
              user_locations: [userLocation, sharedLocation],
            })
          case deviceInfoApi('devices'):
            return Promise.resolve({
              devices: [
                doorbellCamera,
                stickupCamera,
                ownedOnlyInV3,
                sharedStickupCam,
              ],
            })
        }
        return Promise.resolve({})
      })
    api = createApi(restClient)

    const locations = await api.getLocations(),
      cameras = locations.flatMap((l) => l.cameras),
      cameraIds = cameras.map((c) => c.id),
      devices = await api.fetchRingDevices()

    expect(locations.map((l) => l.locationId)).toEqual([
      LOCATION_ID,
      SHARED_LOCATION_ID,
    ])
    expect(new Set(cameraIds).size).toBe(cameraIds.length)
    expect(cameras.filter((c) => c.isShared).map((c) => c.id)).toEqual([
      sharedStickupCam.id,
    ])
    expect(
      [...devices.unknownDevices, ...devices.allCameras].map((d) => d.id),
    ).not.toContain(ownedOnlyInV3.id)
  })

  it('only polls the v3 devices endpoint when shared devices were found', async () => {
    const ownerOnly = createMockRestClient(({ url }) => {
        switch (url) {
          case clientApi('ring_devices'):
            return Promise.resolve(buildRingDevicesResponse())
          case deviceInfoApi('devices'):
            return Promise.resolve({
              devices: [
                doorbellCamera,
                { ...stickupCamera, id: 6100, owned: undefined },
              ],
            })
        }
        return Promise.resolve({})
      }),
      ownerApi = createApi(ownerOnly)

    // Owned devices missing from the legacy response (owned is undefined
    // here) still count as shared, but owned: true devices don't.
    await ownerApi.fetchRingDevices()
    await ownerApi.fetchRingDevices()
    expect(countRequests(ownerOnly, deviceInfoApi('devices'))).toBe(2)
    ownerApi.disconnect()

    const ownerWithOwnedV3Device = createMockRestClient(({ url }) => {
        switch (url) {
          case clientApi('ring_devices'):
            return Promise.resolve(buildRingDevicesResponse())
          case deviceInfoApi('devices'):
            return Promise.resolve({
              devices: [{ ...stickupCamera, id: 6100, owned: true }],
            })
        }
        return Promise.resolve({})
      }),
      ownerApi2 = createApi(ownerWithOwnedV3Device)

    await ownerApi2.fetchRingDevices()
    await ownerApi2.fetchRingDevices()
    expect(
      countRequests(ownerWithOwnedV3Device, deviceInfoApi('devices')),
    ).toBe(1)
    ownerApi2.disconnect()

    const shared = sharedAccountRestClient()
    api = createApi(shared)

    await api.fetchRingDevices()
    const { allCameras } = await api.fetchRingDevices()
    expect(countRequests(shared, deviceInfoApi('devices'))).toBe(2)
    expect(allCameras.map((c) => c.id).sort()).toEqual([6001, 6002])
  })

  it('starts from the legacy endpoints during a v3 outage, with bounded v3 requests', async () => {
    const gatewayTimeout = () =>
        Promise.reject(
          Object.assign(new Error('Gateway Timeout'), {
            response: { status: 504 },
          }),
        ),
      restClient = createMockRestClient(({ url }) => {
        switch (url) {
          case deviceApi('locations'):
            return Promise.resolve(locationsResponse)
          case clientApi('ring_devices'):
            return Promise.resolve(buildRingDevicesResponse())
          case locationInfoApi('locations'):
          case deviceInfoApi('devices'):
            return gatewayTimeout()
        }
        return Promise.resolve({})
      })
    api = createApi(restClient)

    const [location] = await api.getLocations()

    expect(location.locationId).toBe(LOCATION_ID)
    expect(location.cameras.map((c) => c.id)).toContain(doorbellCamera.id)
    expect(location.cameras.some((c) => c.isShared)).toBe(false)

    // RingRestClient retries without limit unless maxRetries is set, so the
    // optional v3 requests must set it (see rest-client.spec.ts)
    const v3Requests = restClient.request.mock.calls
      .map(([options]: [{ url: string }]) => options)
      .filter(({ url }: { url: string }) =>
        [locationInfoApi('locations'), deviceInfoApi('devices')].includes(url),
      )
    expect(v3Requests).toHaveLength(2)
    for (const options of v3Requests) {
      expect(options).toMatchObject({
        maxRetries: expect.any(Number),
        timeout: expect.any(Number),
      })
    }
  })

  it('tries v3 again on the next poll when the first request failed', async () => {
    let failV3 = true
    const restClient = createMockRestClient(({ url }) => {
      switch (url) {
        case clientApi('ring_devices'):
          return Promise.resolve(buildRingDevicesResponse())
        case deviceInfoApi('devices'):
          return failV3
            ? Promise.reject(new Error('v3 unavailable'))
            : Promise.resolve({ devices: [doorbellCamera] })
      }
      return Promise.resolve({})
    })
    api = createApi(restClient)

    await api.fetchRingDevices()
    failV3 = false
    await api.fetchRingDevices() // succeeds with no shared devices
    await api.fetchRingDevices() // so this poll skips v3

    expect(countRequests(restClient, deviceInfoApi('devices'))).toBe(2)
  })

  it('starts an owner account during a v3 outage and reports shared discovery as incomplete', async () => {
    const restClient = createMockRestClient(({ url }) => {
      switch (url) {
        case deviceApi('locations'):
          return Promise.resolve(locationsResponse)
        case clientApi('ring_devices'):
          return Promise.resolve(buildRingDevicesResponse())
        case deviceInfoApi('devices'):
          return Promise.reject(new Error('v3 unavailable'))
        case locationInfoApi('locations'):
          return Promise.resolve({ user_locations: [sharedLocation] })
      }
      return Promise.resolve({})
    })
    api = createApi(restClient)

    const locations = await api.getLocations()

    // Owned devices are complete.  The shared location is there, but its
    // devices could not be discovered, so consumers must not treat them as
    // removed.
    expect(locations.map((l) => l.locationId)).toEqual([
      LOCATION_ID,
      SHARED_LOCATION_ID,
    ])
    expect(locations[0].cameras.map((c) => c.id)).toContain(doorbellCamera.id)
    expect(api.sharedDiscoveryIncomplete).toBe(true)
  })

  it('reports shared discovery as complete when the v3 requests succeed', async () => {
    api = createApi(sharedAccountRestClient())

    await api.getLocations()

    expect(api.sharedDiscoveryIncomplete).toBe(false)
  })

  it.each([
    ['location_info', locationInfoApi('locations')],
    ['device_info', deviceInfoApi('devices')],
  ])(
    'fails with a v3 outage error for a shared-only account when %s fails',
    async (_, failingUrl) => {
      api = createApi(
        sharedAccountRestClient(({ url }) =>
          url === failingUrl
            ? Promise.reject(new Error('v3 unavailable'))
            : undefined,
        ),
      )

      await expect(api.getLocations()).rejects.toThrow(
        /Unable to reach Ring's location_info and device_info v3 endpoints/,
      )
    },
  )

  it('returns no shared devices from a failed poll, and keeps polling', async () => {
    let failV3 = false
    const restClient = sharedAccountRestClient(({ url }) =>
        failV3 && url === deviceInfoApi('devices')
          ? Promise.reject(new Error('v3 unavailable'))
          : undefined,
      ),
      sharedCameraCounts: number[] = []
    api = createApi(restClient)

    for (const fail of [false, true, false]) {
      failV3 = fail
      const { allCameras } = await api.fetchRingDevices()
      sharedCameraCounts.push(allCameras.length)
    }

    // The failed poll doesn't re-apply old data.  Cameras that are missing
    // from a poll aren't updated, so they keep their current state.
    expect(sharedCameraCounts).toEqual([2, 0, 2])
    expect(countRequests(restClient, deviceInfoApi('devices'))).toBe(3)
  })

  it('returns no shared devices from an empty poll, then picks up fresh data', async () => {
    let response: 'devices' | 'empty' | 'updated' = 'devices'
    const restClient = sharedAccountRestClient(({ url }) => {
        if (url !== deviceInfoApi('devices') || response === 'devices') {
          return undefined
        }
        return Promise.resolve(
          response === 'empty'
            ? { devices: [] }
            : {
                devices: [
                  { ...sharedStickupCam, description: 'Renamed Hallway' },
                ],
                device_operation_sets: deviceOperationSets,
              },
        )
      }),
      sharedCameraCounts: number[] = []
    api = createApi(restClient)

    for (const next of ['devices', 'empty', 'updated'] as const) {
      response = next
      const { allCameras } = await api.fetchRingDevices()
      sharedCameraCounts.push(allCameras.length)
    }
    const { allCameras } = await api.fetchRingDevices()

    expect(sharedCameraCounts).toEqual([2, 0, 1])
    expect(allCameras.map((c) => c.description)).toEqual(['Renamed Hallway'])
    expect(countRequests(restClient, deviceInfoApi('devices'))).toBe(4)
  })

  it('keeps shared cameras and their local state through failed and empty polls', async () => {
    let response: 'devices' | 'fail' | 'empty' | 'updated' = 'devices'
    const restClient = sharedAccountRestClient(({ url }) => {
        if (url.includes('/floodlight_light_')) {
          // Accept the light change; this test is about polls not reverting it
          return Promise.resolve({})
        }
        if (url !== deviceInfoApi('devices') || response === 'devices') {
          return undefined
        }
        if (response === 'fail') {
          return Promise.reject(new Error('v3 unavailable'))
        }
        return Promise.resolve(
          response === 'empty'
            ? { devices: [] }
            : {
                devices: [
                  {
                    ...sharedStickupCam,
                    description: 'Renamed Hallway',
                    led_status: 'on',
                  },
                ],
                device_operation_sets: deviceOperationSets,
              },
        )
      }),
      polls = () => countRequests(restClient, deviceInfoApi('devices')),
      waitForPoll = async (after: number) => {
        const deadline = Date.now() + 5000
        while (polls() <= after) {
          if (Date.now() > deadline) {
            throw new Error('Timed out waiting for a poll')
          }
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        // Let the poll's response be applied
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    api = new RingApi({
      refreshToken: 'test-refresh',
      // Above the 500 ms throttle on polls
      cameraStatusPollingSeconds: 0.6,
    })
    ;(api as any).restClient = restClient

    const [location] = await api.getLocations(),
      camera = location.cameras.find((c) => c.id === sharedStickupCam.id)!

    await camera.setLight(true)
    expect(camera.data.led_status).toBe('on')

    for (const next of ['fail', 'empty'] as const) {
      response = next
      await waitForPoll(polls())

      // Still there, and the light isn't turned back off by old data
      expect(location.cameras).toContain(camera)
      expect(camera.data.led_status).toBe('on')
    }

    response = 'updated'
    await waitForPoll(polls())
    expect(camera.data.description).toBe('Renamed Hallway')
  }, 15_000)

  it('groups shared onvif cameras and unknown kinds like the legacy endpoint', async () => {
    const sharedOnvif = { ...onvifCamera, id: 6004, owned: false },
      sharedUnknown = {
        id: 6005,
        kind: 'brand_new_device',
        description: 'Mystery',
        location_id: SHARED_LOCATION_ID,
        owned: false,
      }
    api = createApi(
      sharedAccountRestClient(({ url }) =>
        url === deviceInfoApi('devices')
          ? Promise.resolve({ devices: [sharedOnvif, sharedUnknown] })
          : undefined,
      ),
    )

    const devices = await api.fetchRingDevices()

    expect(devices.onvifCameras.map((d) => d.id)).toEqual([6004])
    expect(devices.stickupCams).toEqual([])
    expect(devices.unknownDevices.map((d) => d.id)).toEqual([6005])
  })

  it('reads camera events for a shared location from the v3 history', async () => {
    const restClient = sharedAccountRestClient()
    api = createApi(restClient)

    const [location] = await api.getLocations(),
      { events } = await location.getCameraEvents({ limit: 2 })

    expect(events.map((e) => e.ding_id_str)).toEqual([historyEvent.event_id])
    expect(requestedUrls(restClient)).toContain(
      evmApi('history/devices?source_ids=6002%2C6001&limit=2'),
    )
  })

  it('still throws when no endpoint returns a location', async () => {
    api = createApi(
      sharedAccountRestClient(({ url }) =>
        url === locationInfoApi('locations') ? Promise.resolve({}) : undefined,
      ),
    )

    await expect(api.getLocations()).rejects.toThrow(
      /does not have any associated locations/,
    )
  })
})

describe('RingCamera endpoints', () => {
  const cameras: RingCamera[] = []

  function createCamera(
    restClient: MockRestClient,
    sharedAccess?: { operations?: string[] },
  ) {
    const camera = new RingCamera(
      sharedStickupCam as any,
      false,
      restClient as any,
      false,
      sharedAccess,
    )
    cameras.push(camera)
    return camera
  }

  function shareServiceRestClient(
    downloadStatus: () => { status: string; result_url: string },
  ) {
    return sharedAccountRestClient(({ url, method }) => {
      if (
        method === 'POST' &&
        url === shareServiceApi('transcodings/downloads')
      ) {
        return Promise.resolve({ status: 'pending', result_url: '' })
      }
      if (url.startsWith(shareServiceApi('transcodings/downloads/'))) {
        return Promise.resolve(downloadStatus())
      }
      if (url === deviceInfoApi(`devices/${sharedStickupCam.id}`)) {
        return Promise.resolve({ device: { health: v3Health } })
      }
      return undefined
    })
  }

  afterEach(() => {
    cameras.splice(0).forEach((camera) => camera.disconnect())
    vi.useRealTimers()
  })

  describe('shared cameras', () => {
    it('getEvents reads the v3 history without trying the legacy endpoint', async () => {
      const restClient = sharedAccountRestClient(),
        camera = createCamera(restClient, {}),
        response = await camera.getEvents({
          limit: 5,
          kind: 'motion',
          state: 'missed',
          olderThanId: 'page-1',
        })

      expect(response).toEqual({
        events: [
          {
            created_at: '2026-12-06T00:50:05.867Z',
            cv_properties: {
              detection_type: 'human',
              person_detected: true,
              stream_broken: false,
            },
            ding_id: Number('7715986963080253761'),
            ding_id_str: '7715986963080253761',
            doorbot_id: 6001,
            favorite: false,
            kind: 'motion',
            recorded: false,
            recording_status: 'ready',
            state: 'timed_out',
          },
        ],
        meta: { pagination_key: 'next-page' },
      })
      // The legacy state values don't apply to the v3 history, so state is
      // dropped
      expect(requestedUrls(restClient)).toContain(
        evmApi(
          'history/devices?source_ids=6001&limit=5&event_types=motion&pagination_key=page-1',
        ),
      )
      expect(
        requestedUrls(restClient).filter((url: string) =>
          url.includes('/events'),
        ),
      ).toEqual([])
    })

    it('getHealth maps the health in the v3 device data', async () => {
      const restClient = shareServiceRestClient(() => ({
          status: 'done',
          result_url: '',
        })),
        camera = createCamera(restClient, {})

      expect(await camera.getHealth()).toEqual({
        id: 6001,
        wifi_name: null,
        battery_percentage: null,
        battery_percentage_category: 'unknown',
        battery_voltage: null,
        battery_voltage_category: null,
        latest_signal_strength: -27,
        latest_signal_category: 'good',
        average_signal_strength: -27,
        average_signal_category: 'good',
        firmware: 'Up to Date',
        updated_at: '2026-12-06T00:50:42+00:00',
        wifi_is_ring_network: false,
        packet_loss_category: 'NA',
        packet_loss_strength: -1,
        transformer_voltage: undefined,
        ext_power_state: undefined,
      })
      expect(
        requestedUrls(restClient).some((url: string) =>
          url.endsWith('/health'),
        ),
      ).toBe(false)
    })

    it('getHealth throws when Ring returns no health data', async () => {
      const restClient = sharedAccountRestClient(({ url }) =>
          url === deviceInfoApi('devices/6001')
            ? Promise.resolve({ device: {} })
            : undefined,
        ),
        camera = createCamera(restClient, {})

      await expect(camera.getHealth()).rejects.toThrow(
        /did not return health data/,
      )
    })

    it('getRecordingUrl requests a download from share_service', async () => {
      vi.useFakeTimers()
      const restClient = shareServiceRestClient(() => ({
          status: 'done',
          result_url: 'https://filestore.example/clip.mp4',
        })),
        camera = createCamera(restClient, {}),
        urlPromise = camera.getRecordingUrl('7715986963080253761')
      await vi.runAllTimersAsync()

      expect(await urlPromise).toBe('https://filestore.example/clip.mp4')
      expect(restClient.request).toHaveBeenCalledWith({
        method: 'POST',
        url: shareServiceApi('transcodings/downloads'),
        json: {
          ding_id: '7715986963080253761',
          file_type: 'VIDEO',
          send_push_notification: false,
        },
      })
      expect(
        requestedUrls(restClient).some((url: string) =>
          url.includes('/dings/'),
        ),
      ).toBe(false)
    })

    it('subscribes to notifications unless the role lacks device_alerts_manage', () => {
      const allowed = sharedAccountRestClient(),
        denied = sharedAccountRestClient(),
        unknown = sharedAccountRestClient()

      createCamera(allowed, { operations: ['device_alerts_manage'] })
      createCamera(denied, { operations: ['device_history_view'] })
      createCamera(unknown, {})

      const subscribeCalls = (restClient: MockRestClient) =>
        requestedUrls(restClient).filter((url: string) =>
          url.endsWith('subscribe'),
        ).length

      expect(subscribeCalls(allowed)).toBe(2)
      expect(subscribeCalls(denied)).toBe(0)
      expect(subscribeCalls(unknown)).toBe(2)
    })
  })

  describe('getRecordingDownloadUrl', () => {
    it('throws when Ring fails to prepare the recording', async () => {
      const camera = createCamera(
        shareServiceRestClient(() => ({ status: 'failed', result_url: '' })),
      )

      await expect(camera.getRecordingDownloadUrl('1')).rejects.toThrow(
        /failed to prepare recording/,
      )
    })

    it('throws when Ring reports done without a download url', async () => {
      const camera = createCamera(
        shareServiceRestClient(() => ({ status: 'done', result_url: '' })),
      )

      await expect(camera.getRecordingDownloadUrl('1')).rejects.toThrow(
        /without a download url/,
      )
    })
  })

  describe('owned cameras', () => {
    it('use the legacy endpoints only', async () => {
      const restClient = createMockRestClient(({ url }) => {
          if (url.includes('/events')) {
            return Promise.resolve({ events: [], meta: { pagination_key: '' } })
          }
          if (url.endsWith('/health')) {
            return Promise.resolve({ device_health: { id: 6001 } })
          }
          if (url.includes('/share/play')) {
            return Promise.resolve({ url: 'https://legacy.example/clip.mp4' })
          }
          return Promise.resolve({})
        }),
        camera = createCamera(restClient)

      expect(camera.isShared).toBe(false)
      expect(await camera.getEvents({ state: 'missed' })).toEqual({
        events: [],
        meta: { pagination_key: '' },
      })
      expect(await camera.getHealth()).toEqual({ id: 6001 })
      expect(await camera.getRecordingUrl('1')).toBe(
        'https://legacy.example/clip.mp4',
      )
      expect(
        requestedUrls(restClient).every((url: string) =>
          url.startsWith(clientApi('')),
        ),
      ).toBe(true)
      expect(requestedUrls(restClient)).toContain(
        clientApi(
          `locations/${SHARED_LOCATION_ID}/devices/6001/events?state=missed`,
        ),
      )
    })

    it('getRecordingUrl rejects a 404 instead of falling back to share_service', async () => {
      const restClient = createMockRestClient(({ url }) =>
          url.includes('/dings/')
            ? Promise.reject(notFoundError())
            : Promise.resolve({}),
        ),
        camera = createCamera(restClient)

      await expect(camera.getRecordingUrl('1')).rejects.toThrow(/Not found/)
      expect(
        requestedUrls(restClient).some((url: string) =>
          url.startsWith(shareServiceApi('')),
        ),
      ).toBe(false)
    })
  })
})

describe('battery and power for shared cameras', () => {
  let api: RingApi | undefined

  afterEach(() => {
    api?.disconnect()
    api = undefined
  })

  async function discoverSharedCamera(device: Record<string, unknown>) {
    const restClient = sharedAccountRestClient(({ url }) =>
      url === deviceInfoApi('devices')
        ? Promise.resolve({
            devices: [device],
            device_operation_sets: deviceOperationSets,
          })
        : undefined,
    )
    api = createApi(restClient)
    const [camera] = await api.getCameras()
    return camera
  }

  it('reads the battery level from health.battery_percentage when battery_life is missing', async () => {
    const camera = await discoverSharedCamera({
      ...omit(sharedStickupCam, 'battery_life'),
      health: { ...sharedStickupCam.health, battery_percentage: 65 },
    })

    expect(camera.hasBattery).toBe(true)
    expect(camera.batteryLevel).toBe(65)
    expect(camera.operatingOnBattery).toBe(true)
  })

  it('reads a second battery and numeric strings, but never categories', async () => {
    const camera = await discoverSharedCamera({
      ...sharedStickupCam,
      battery_life: undefined,
      health: {
        ...sharedStickupCam.health,
        battery_percentage: '80',
        second_battery_percentage: 30,
      },
    })
    expect(camera.batteryLevel).toBe(30)

    api?.disconnect()
    const categoriesOnly = await discoverSharedCamera({
      ...sharedStickupCam,
      battery_life: undefined,
      health: {
        ...sharedStickupCam.health,
        battery_percentage: 'good',
        battery_percentage_category: 'good',
      },
    })
    expect(categoriesOnly.hasBattery).toBe(false)
  })

  it('does not override legacy battery fields', async () => {
    const camera = await discoverSharedCamera({
      ...sharedStickupCam,
      battery_life: '40',
      health: { ...sharedStickupCam.health, battery_percentage: 65 },
    })

    expect(camera.batteryLevel).toBe(40)
  })

  it('keeps battery safeguards on for a wired camera whose power source v3 does not report', async () => {
    // Real v3 shape: battery_life 100, battery categories "unknown", and no
    // power_mode.  Health doesn't confirm a battery, so no battery level is
    // reported (no HomeKit battery service), but snapshots are still treated
    // as battery powered because the power source is unknown.
    const camera = await discoverSharedCamera(sharedWiredIndoorCam)

    expect(camera.isShared).toBe(true)
    expect(camera.hasBattery).toBe(false)
    expect(camera.batteryLevel).toBe(null)
    expect(camera.operatingOnBattery).toBe(true)
    expect(camera.canTakeSnapshotWhileRecording).toBe(false)
  })

  it('trusts power_mode when v3 reports it', async () => {
    const wired = await discoverSharedCamera({
      ...sharedWiredIndoorCam,
      settings: { ...sharedWiredIndoorCam.settings, power_mode: 'wired' },
    })
    expect(wired.operatingOnBattery).toBe(false)

    api?.disconnect()
    // power_mode 'battery' keeps the safeguards on even when health doesn't
    // confirm a battery level
    const battery = await discoverSharedCamera({
      ...sharedWiredIndoorCam,
      settings: { ...sharedWiredIndoorCam.settings, power_mode: 'battery' },
    })
    expect(battery.hasBattery).toBe(false)
    expect(battery.operatingOnBattery).toBe(true)
  })

  it('reports a shared battery at 0% instead of hiding it', async () => {
    const camera = await discoverSharedCamera({
      ...omit(sharedStickupCam, 'battery_life'),
      health: { ...sharedStickupCam.health, battery_percentage: 0 },
    })

    expect(camera.hasBattery).toBe(true)
    expect(camera.batteryLevel).toBe(0)
  })

  it('leaves owned cameras without power_mode unchanged', () => {
    const camera = new RingCamera(
      {
        ...stickupCamera,
        settings: omit(stickupCamera.settings, 'power_mode'),
      } as any,
      false,
      createMockRestClient() as any,
      false,
    )

    expect(camera.operatingOnBattery).toBe(camera.hasBattery)
    camera.disconnect()
  })
})

describe('RingChime health', () => {
  it('uses the v3 device data for shared chimes', async () => {
    const restClient = sharedAccountRestClient(({ url }) =>
        url === deviceInfoApi('devices/6003')
          ? Promise.resolve({ device: { health: v3Health } })
          : undefined,
      ),
      chime = new RingChime(sharedChime as any, restClient as any, {})

    expect(await chime.getHealth()).toMatchObject({
      id: 6003,
      latest_signal_strength: -27,
      firmware: 'Up to Date',
    })
    expect(
      requestedUrls(restClient).some((url: string) => url.endsWith('/health')),
    ).toBe(false)
  })

  it('uses the legacy endpoint for owned chimes', async () => {
    const restClient = createMockRestClient(() =>
        Promise.resolve({ device_health: { id: chimeDevice.id } }),
      ),
      chime = new RingChime(chimeDevice as any, restClient as any)

    expect(await chime.getHealth()).toEqual({ id: chimeDevice.id })
    expect(requestedUrls(restClient)).toEqual([
      clientApi(`chimes/${chimeDevice.id}/health`),
    ])
  })
})
