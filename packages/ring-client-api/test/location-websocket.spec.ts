import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { firstValueFrom } from 'rxjs'
import { filter } from 'rxjs/operators'
import { Location } from '../location.ts'
import { userLocation } from './fixtures/locations.ts'
import {
  BASE_ASSET_UUID,
  BEAM_ASSET_UUID,
  alarmDeviceList,
  beamDeviceList,
  clapTicketResponse,
  dataUpdateMessage,
  deviceListMessage,
  hubDeviceDocs,
  hubDisconnectionMessage,
  sessionInfoMessage,
} from './fixtures/hub-devices.ts'
import {
  MockWebSocket,
  createMockRestClient,
} from './fixtures/mock-websocket.ts'
import { appApi } from '../rest-client.ts'

vi.mock('undici', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>,
    { MockWebSocket: Ws } = await import('./fixtures/mock-websocket.ts')
  return {
    ...actual,
    WebSocket: Ws,
  }
})

describe('Location hub websocket', () => {
  let restClient: ReturnType<typeof createMockRestClient>, location: Location

  beforeEach(() => {
    MockWebSocket.reset()
    restClient = createMockRestClient(({ url }) => {
      if (url.includes('clap/tickets')) {
        return Promise.resolve(clapTicketResponse)
      }
      return Promise.resolve({})
    })
    location = new Location(
      userLocation,
      [],
      [],
      [],
      { hasHubs: true, hasAlarmBaseStation: true },
      restClient as any,
    )
  })

  afterEach(() => {
    location.disconnect()
  })

  it('requests clap ticket and connects with authcode', async () => {
    const devicesPromise = location.getDevices()
    await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(1))

    const socket = MockWebSocket.latest()!
    expect(socket.url).toBe(
      `wss://${clapTicketResponse.host}/ws?authcode=${clapTicketResponse.ticket}&ack=false`,
    )
    expect(restClient.request).toHaveBeenCalledWith(
      expect.objectContaining({
        url: appApi(
          `clap/tickets?locationID=${userLocation.location_id}&enableExtendedEmergencyCellUsage=true&requestedTransport=ws`,
        ),
      }),
    )

    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThanOrEqual(2))

    socket.receive(deviceListMessage(BASE_ASSET_UUID, alarmDeviceList))
    socket.receive(deviceListMessage(BEAM_ASSET_UUID, beamDeviceList))

    const devices = await devicesPromise
    expect(devices.length).toBe(alarmDeviceList.length + beamDeviceList.length)
  })

  it('tags devices with their hub asset so commands route to the right hub', async () => {
    const devicesPromise = location.getDevices()
    await vi.waitFor(() => expect(MockWebSocket.latest()).toBeTruthy())
    const socket = MockWebSocket.latest()!
    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThanOrEqual(2))

    socket.receive(deviceListMessage(BASE_ASSET_UUID, alarmDeviceList))
    socket.receive(deviceListMessage(BEAM_ASSET_UUID, beamDeviceList))

    const devices = await devicesPromise,
      contact = devices.find((d) => d.zid === 'zid-contact')!,
      beam = devices.find((d) => d.zid === 'zid-beam-dimmer')!

    // Nested general.v2 / device.v1 docs are flattened onto device.data
    expect(contact.assetId).toBe(BASE_ASSET_UUID)
    expect(contact.data).toMatchObject({
      name: 'Front Door Contact',
      faulted: false,
    })
    expect(beam.assetId).toBe(BEAM_ASSET_UUID)

    const sentBefore = socket.sent.length
    await beam.setInfo({ device: { v1: { on: true } } })
    const sent = socket.sent.slice(sentBefore).join('\n')
    expect(sent).toContain('DeviceInfoSet')
    expect(sent).toContain(BEAM_ASSET_UUID)
    expect(sent).not.toContain(BASE_ASSET_UUID)
  })

  it('applies live DataUpdate to existing RingDevice.onData', async () => {
    const devicesPromise = location.getDevices()
    await vi.waitFor(() => expect(MockWebSocket.latest()).toBeTruthy())
    const socket = MockWebSocket.latest()!
    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThanOrEqual(2))

    socket.receive(deviceListMessage(BASE_ASSET_UUID, alarmDeviceList))
    socket.receive(deviceListMessage(BEAM_ASSET_UUID, beamDeviceList))
    const devices = await devicesPromise,
      contact = devices.find((d) => d.zid === 'zid-contact')!,
      // onData is a BehaviorSubject, so wait for the faulted value specifically
      nextData = firstValueFrom(
        contact.onData.pipe(filter((data) => data.faulted === true)),
      )

    socket.receive(
      dataUpdateMessage(BASE_ASSET_UUID, [
        {
          ...hubDeviceDocs.contactSensor,
          general: {
            v2: {
              ...hubDeviceDocs.contactSensor.general.v2,
              faulted: true,
            },
          },
        },
      ]),
    )

    await nextData
    expect(contact.data.faulted).toBe(true)
  })

  it('sets onConnected true after socket open', async () => {
    expect(location.onConnected.getValue()).toBe(false)
    location.getConnection().catch(() => undefined)
    await vi.waitFor(() => expect(location.onConnected.getValue()).toBe(true))
  })

  it('rejects getConnection when location has no hubs', async () => {
    const noHub = new Location(
      userLocation,
      [],
      [],
      [],
      { hasHubs: false, hasAlarmBaseStation: false },
      restClient as any,
    )
    await expect(noHub.getConnection()).rejects.toThrow(
      /does not have any hubs/,
    )
    noHub.disconnect()
  })

  it('coalesces unresolved location mode polls and resumes after recovery', async () => {
    vi.useFakeTimers()
    let resolveInitialRequest!: (response: { mode: string }) => void,
      modeRequests = 0
    const pendingModeResponse = new Promise<{ mode: string }>((resolve) => {
      resolveInitialRequest = resolve
    })
    let modeLocation: Location | undefined

    restClient.request.mockImplementation(({ url }: { url: string }) => {
      if (url === appApi(`mode/location/${userLocation.location_id}`)) {
        modeRequests++
        return modeRequests === 1
          ? pendingModeResponse
          : Promise.resolve({ mode: 'home' })
      }

      return Promise.resolve({})
    })

    try {
      modeLocation = new Location(
        userLocation,
        [],
        [],
        [],
        {
          hasHubs: false,
          hasAlarmBaseStation: false,
          locationModePollingSeconds: 1,
        },
        restClient as any,
      )

      const initialRead = modeLocation.getLocationMode()
      await vi.advanceTimersByTimeAsync(5000)
      expect(modeRequests).toBe(1)

      const locationMode = firstValueFrom(modeLocation.onLocationMode)
      resolveInitialRequest({ mode: 'home' })
      await expect(initialRead).resolves.toMatchObject({ mode: 'home' })
      await locationMode

      await vi.advanceTimersByTimeAsync(1100)
      expect(modeRequests).toBe(2)
    } finally {
      modeLocation?.disconnect()
      vi.useRealTimers()
    }
  })

  it('does not apply a stale location mode read after a mode write', async () => {
    let resolvePendingRead!: (response: { mode: string }) => void
    const pendingRead = new Promise<{ mode: string }>((resolve) => {
      resolvePendingRead = resolve
    })
    let modeLocation: Location | undefined

    restClient.request.mockImplementation(
      ({ url, method }: { url: string; method?: string }) => {
        if (url === appApi(`mode/location/${userLocation.location_id}`)) {
          return method === 'POST'
            ? Promise.resolve({ mode: 'away' })
            : pendingRead
        }

        return Promise.resolve({})
      },
    )

    try {
      modeLocation = new Location(
        userLocation,
        [],
        [],
        [],
        { hasHubs: false, hasAlarmBaseStation: false },
        restClient as any,
      )
      const observedModes: string[] = []
      modeLocation.onLocationMode.subscribe((mode) => observedModes.push(mode))
      const staleRead = modeLocation.getLocationMode()

      await modeLocation.setLocationMode('away')
      resolvePendingRead({ mode: 'home' })
      await staleRead

      expect(observedModes).toEqual(['away'])
      expect(restClient.request).toHaveBeenCalledTimes(2)
    } finally {
      modeLocation?.disconnect()
    }
  })

  it('does not publish a location mode read after disconnect', async () => {
    let resolvePendingRead!: (response: { mode: string }) => void
    const pendingRead = new Promise<{ mode: string }>((resolve) => {
      resolvePendingRead = resolve
    })
    restClient.request.mockImplementation(() => pendingRead)

    const modeLocation = new Location(
      userLocation,
      [],
      [],
      [],
      { hasHubs: false, hasAlarmBaseStation: false },
      restClient as any,
    )
    let publishedMode = false
    modeLocation.onLocationMode.subscribe(() => {
      publishedMode = true
    })
    const modeRead = modeLocation.getLocationMode()

    modeLocation.disconnect()
    resolvePendingRead({ mode: 'home' })
    await modeRead

    expect(publishedMode).toBe(false)
  })

  it('tracks SessionInfo offline/online and re-requests device list on recovery', async () => {
    const devicesPromise = location.getDevices()
    await vi.waitFor(() => expect(MockWebSocket.latest()).toBeTruthy())
    const socket = MockWebSocket.latest()!
    await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThanOrEqual(2))

    socket.receive(deviceListMessage(BASE_ASSET_UUID, alarmDeviceList))
    socket.receive(deviceListMessage(BEAM_ASSET_UUID, beamDeviceList))
    await devicesPromise

    const sentBeforeOffline = socket.sent.length

    socket.receive(
      sessionInfoMessage([
        {
          assetUuid: BASE_ASSET_UUID,
          connectionStatus: 'cell-backup',
          doorbotId: 3001,
          kind: 'base_station_v1',
          sessionId: 1,
        },
      ]),
    )

    await vi.waitFor(() =>
      expect(location.offlineAssets).toContain(BASE_ASSET_UUID),
    )

    socket.receive(
      sessionInfoMessage([
        {
          assetUuid: BASE_ASSET_UUID,
          connectionStatus: 'online',
          doorbotId: 3001,
          kind: 'base_station_v1',
          sessionId: 2,
        },
      ]),
    )

    await vi.waitFor(() =>
      expect(location.offlineAssets).not.toContain(BASE_ASSET_UUID),
    )
    await vi.waitFor(() =>
      expect(socket.sent.length).toBeGreaterThan(sentBeforeOffline),
    )

    const lastSent = JSON.parse(socket.sent[socket.sent.length - 1]!)
    expect(lastSent.msg.msg).toBe('DeviceInfoDocGetList')
    expect(lastSent.msg.dst).toBe(BASE_ASSET_UUID)
  })

  it('reconnects the websocket on HubDisconnectionEventType', async () => {
    vi.useFakeTimers()
    try {
      location.getConnection().catch(() => undefined)
      await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(1))
      // Allow the open microtask to run
      await Promise.resolve()
      await vi.waitFor(() => expect(location.onConnected.getValue()).toBe(true))

      const firstSocket = MockWebSocket.latest()!
      firstSocket.receive(hubDisconnectionMessage())

      // reconnect() closes the socket and waits 1s before creating a new one
      await vi.advanceTimersByTimeAsync(1100)
      await vi.waitFor(() => expect(MockWebSocket.instances.length).toBe(2))
      await Promise.resolve()
      await vi.waitFor(() => expect(location.onConnected.getValue()).toBe(true))
    } finally {
      vi.useRealTimers()
    }
  })
})
