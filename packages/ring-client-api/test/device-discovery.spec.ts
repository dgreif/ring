import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { PushReceiver } from '@eneris/push-receiver'
import { RingApi } from '../api.ts'
import { RingCamera } from '../ring-camera.ts'
import { RingChime } from '../ring-chime.ts'
import { RingIntercom } from '../ring-intercom.ts'
import { locationsResponse, LOCATION_ID } from './fixtures/locations.ts'
import {
  buildRingDevicesResponse,
  doorbellCamera,
  stickupCamera,
  chimeDevice,
  intercomDevice,
  onvifCamera,
} from './fixtures/ring-devices.ts'
import { createMockRestClient } from './fixtures/mock-websocket.ts'
import { clientApi, deviceApi } from '../rest-client.ts'

describe('RingApi device discovery from location endpoints', () => {
  let restClient: ReturnType<typeof createMockRestClient>, api: RingApi

  beforeEach(() => {
    restClient = createMockRestClient(({ url }) => {
      if (url === deviceApi('locations')) {
        return Promise.resolve(locationsResponse)
      }
      if (url === clientApi('ring_devices')) {
        return Promise.resolve(buildRingDevicesResponse())
      }
      return Promise.resolve({})
    })

    api = new RingApi({ refreshToken: 'test-refresh' })
    // Replace the real rest client so we never hit the network
    ;(api as any).restClient = restClient
  })

  afterEach(async () => {
    api.disconnect()
    await new Promise((resolve) => setImmediate(resolve))
    vi.restoreAllMocks()
  })

  it('builds locations with cameras, chimes, and intercoms from ring_devices', async () => {
    const locations = await api.getLocations()

    expect(locations).toHaveLength(1)
    const location = locations[0]
    expect(location.locationId).toBe(LOCATION_ID)
    expect(location.name).toBe('Home')

    expect(location.cameras.map((c) => c.id).sort()).toEqual(
      [doorbellCamera.id, stickupCamera.id, onvifCamera.id].sort(),
    )
    expect(location.cameras.every((c) => c instanceof RingCamera)).toBe(true)

    expect(location.chimes).toHaveLength(1)
    expect(location.chimes[0]).toBeInstanceOf(RingChime)
    expect(location.chimes[0].id).toBe(chimeDevice.id)

    expect(location.intercoms).toHaveLength(1)
    expect(location.intercoms[0]).toBeInstanceOf(RingIntercom)
    expect(location.intercoms[0].id).toBe(intercomDevice.id)
  })

  it('marks locations with base stations / beam bridges as having hubs', async () => {
    const [location] = await api.getLocations()
    expect(location.hasHubs).toBe(true)
    expect(location.hasAlarmBaseStation).toBe(true)
  })

  it('treats doorbots and doorbell* kinds as doorbots', async () => {
    const [location] = await api.getLocations(),
      frontDoor = location.cameras.find((c) => c.id === doorbellCamera.id)!,
      garage = location.cameras.find((c) => c.id === stickupCamera.id)!

    expect(frontDoor.isDoorbot).toBe(true)
    expect(garage.isDoorbot).toBe(false)
  })

  it('partitions other devices into onvif / intercom / unknown', async () => {
    const devices = await api.fetchRingDevices()
    expect(devices.onvifCameras.map((d) => d.id)).toEqual([onvifCamera.id])
    expect(devices.intercoms.map((d) => d.id)).toEqual([intercomDevice.id])
    expect(devices.allCameras.map((d) => d.id).sort()).toEqual(
      [doorbellCamera.id, stickupCamera.id, onvifCamera.id].sort(),
    )
  })

  it('returns empty hub flags when location has no base station or beam bridge', async () => {
    restClient.request.mockImplementation(({ url }: { url: string }) => {
      if (url === deviceApi('locations')) {
        return Promise.resolve(locationsResponse)
      }
      if (url === clientApi('ring_devices')) {
        return Promise.resolve(
          buildRingDevicesResponse({
            base_stations: [],
            beams_bridges: [],
          }),
        )
      }
      return Promise.resolve({})
    })

    // Fresh api so locationsPromise is unset
    const apiNoHub = new RingApi({ refreshToken: 'test-refresh' })
    ;(apiNoHub as any).restClient = restClient

    const [location] = await apiNoHub.getLocations()
    expect(location.hasHubs).toBe(false)
    expect(location.hasAlarmBaseStation).toBe(false)
    expect(await location.getDevices()).toEqual([])

    apiNoHub.disconnect()
  })

  it('respects locationIds filter', async () => {
    const filtered = new RingApi({
      refreshToken: 'test-refresh',
      locationIds: ['other-loc'],
    })
    ;(filtered as any).restClient = restClient

    const locations = await filtered.getLocations()
    expect(locations).toHaveLength(0)
    filtered.disconnect()
  })

  it('retries location discovery after a failed request', async () => {
    restClient.request.mockRejectedValueOnce(new Error('temporary failure'))

    await expect(api.getLocations()).rejects.toThrow('temporary failure')
    restClient.request.mockImplementation(({ url }: { url: string }) => {
      if (url === deviceApi('locations')) {
        return Promise.resolve(locationsResponse)
      }
      if (url === clientApi('ring_devices')) {
        return Promise.resolve(buildRingDevicesResponse())
      }
      return Promise.resolve({})
    })

    await expect(api.getLocations()).resolves.toHaveLength(1)
  })

  it('clears timeouts when disconnected after location lookup failure', async () => {
    restClient.request.mockRejectedValue(new Error('temporary failure'))

    await expect(api.getLocations()).rejects.toThrow('temporary failure')
    api.disconnect()

    expect(restClient.clearTimeouts).toHaveBeenCalled()
  })

  it('destroys its push receiver when disconnected', async () => {
    const destroy = vi.spyOn(
      PushReceiver.prototype as PushReceiver & { destroy: () => void },
      'destroy',
    )
    await api.getLocations()

    api.disconnect()

    expect(destroy).toHaveBeenCalledTimes(1)
  })

  it('does not start a push receiver if disconnected during location lookup', async () => {
    let resolveLocations!: (response: typeof locationsResponse) => void
    restClient.request.mockImplementation(({ url }: { url: string }) => {
      if (url === deviceApi('locations')) {
        return new Promise((resolve) => {
          resolveLocations = resolve
        })
      }
      return Promise.resolve({})
    })
    const connect = vi.spyOn(PushReceiver.prototype, 'connect'),
      locationsPromise = api.getLocations()

    api.disconnect()
    resolveLocations(locationsResponse)

    await expect(locationsPromise).resolves.toEqual([])
    expect(connect).not.toHaveBeenCalled()
  })

  it('ignores late push credentials and prevents a socket after disconnect during registration', async () => {
    let finishRegistration!: () => void,
      emitCredentials!: Parameters<PushReceiver['onCredentialsChanged']>[0]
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
      socketOpened = vi.fn()

    vi.spyOn(PushReceiver.prototype, 'onCredentialsChanged').mockImplementation(
      (callback) => {
        emitCredentials = callback
        return () => {}
      },
    )
    vi.spyOn(PushReceiver.prototype, 'registerIfNeeded').mockImplementation(
      async () => {
        await registration
        emitCredentials({ newCredentials: credentials })
        return credentials
      },
    )
    vi.spyOn(PushReceiver.prototype, 'connect').mockImplementation(
      async function (this: PushReceiver) {
        await this.registerIfNeeded()
        socketOpened()
        await new Promise<void>(() => {})
      },
    )

    await api.getLocations()
    api.disconnect()
    finishRegistration()
    await new Promise((resolve) => setImmediate(resolve))

    expect(restClient._internalOnly_pushNotificationCredentials).toBeUndefined()
    expect(
      restClient.request.mock.calls.some(
        ([options]: [{ url: string }]) => options.url === clientApi('device'),
      ),
    ).toBe(false)
    expect(socketOpened).not.toHaveBeenCalled()
  })

  it('destroys a socket opened just after registration completes during shutdown', async () => {
    let socketOpen = false
    const destroy = vi
      .spyOn(PushReceiver.prototype, 'destroy')
      .mockImplementation(() => {
        socketOpen = false
      })

    vi.spyOn(PushReceiver.prototype, 'connect').mockImplementation(
      async function (this: PushReceiver) {
        await this.registerIfNeeded()
        api.disconnect()
        socketOpen = true
        await new Promise<void>(() => {})
      },
    )

    await api.getLocations()
    await new Promise((resolve) => setImmediate(resolve))

    expect(destroy).toHaveBeenCalledTimes(2)
    expect(socketOpen).toBe(false)
  })
})
