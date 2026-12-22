import { EventEmitter } from 'node:events'
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BehaviorSubject } from 'rxjs'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest'
import type { RingDevice } from 'ring-client-api'
import {
  RingApi,
  RingCamera,
  RingDeviceCategory,
  RingDeviceType,
} from 'ring-client-api'
import { RingRestClient } from 'ring-client-api/rest-client'
import type { API, Logging, PlatformAccessory as HBAccessory } from 'homebridge'
import { RingPlatform } from '../ring-platform.ts'
import type * as ConfigModule from '../config.ts'
import {
  configContainsToken,
  isConfigWritable,
  tokenFingerprint,
} from '../config.ts'
import {
  createPlatformAccessory,
  createRingDevice,
  hap,
  mockLocation,
  PlatformAccessory,
} from './harness.ts'

const contact = () =>
    createRingDevice({
      zid: 'contact',
      name: 'Front Door',
      deviceType: RingDeviceType.ContactSensor,
    }),
  outlet = () =>
    createRingDevice({
      zid: 'outlet',
      name: 'Lamp',
      deviceType: RingDeviceType.Switch,
      categoryId: RingDeviceCategory.Outlets,
    }),
  panel = () =>
    createRingDevice({
      zid: 'panel',
      name: 'Alarm',
      deviceType: RingDeviceType.SecurityPanel,
    })

function fakeLocation(devices: RingDevice[], { supportsModes = false } = {}) {
  return {
    ...mockLocation(),
    cameras: [],
    chimes: [],
    intercoms: [],
    getDevices: vi.fn(() => Promise.resolve(devices)),
    supportsLocationModeSwitching: vi.fn(() => Promise.resolve(supportsModes)),
    onLocationMode: new BehaviorSubject('disarmed'),
    getLocationMode: vi.fn(() => Promise.resolve({ mode: 'disarmed' })),
  }
}

function transientHttpError() {
  return new Error('Ring request failed', {
    cause: Object.assign(new Error('Service unavailable'), {
      response: { status: 503 },
    }),
  })
}

vi.mock('../camera.ts', () => ({
  Camera: class {
    initBase() {}
  },
}))

const outletState = vi.hoisted(() => ({ broken: false }))

vi.mock('../outlet.ts', async (importOriginal) => {
  const original = await importOriginal<{
    Outlet: new (...args: any[]) => any
  }>()
  return {
    ...original,
    Outlet: class extends original.Outlet {
      constructor(...args: any[]) {
        if (outletState.broken) {
          throw new Error('boom')
        }
        super(...args)
      }
    },
  }
})

vi.mock('../config.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof ConfigModule>()
  return {
    ...actual,
    configContainsToken: vi.fn(actual.configContainsToken),
    isConfigWritable: vi.fn(actual.isConfigWritable),
  }
})

describe('RingPlatform', () => {
  let storagePath: string,
    configPath: string,
    getLocations: MockInstance<RingApi['getLocations']>,
    locations: ReturnType<typeof fakeLocation>[],
    homebridge: EventEmitter & {
      user: { storagePath: () => string; configPath: () => string }
      platformAccessory: typeof PlatformAccessory
      registerPlatformAccessories: ReturnType<typeof vi.fn>
      unregisterPlatformAccessories: ReturnType<typeof vi.fn>
      publishExternalAccessories: ReturnType<typeof vi.fn>
    },
    log: Record<'info' | 'warn' | 'error' | 'debug', ReturnType<typeof vi.fn>>

  beforeEach(() => {
    storagePath = mkdtempSync(join(tmpdir(), 'homebridge-ring-'))
    configPath = join(storagePath, 'config.json')
    writeFileSync(configPath, '{"refreshToken":"old-token"}')

    locations = []
    getLocations = vi
      .spyOn(RingApi.prototype, 'getLocations')
      .mockImplementation(() => Promise.resolve(locations as any))

    homebridge = Object.assign(new EventEmitter(), {
      user: { storagePath: () => storagePath, configPath: () => configPath },
      platformAccessory: PlatformAccessory,
      registerPlatformAccessories: vi.fn(),
      unregisterPlatformAccessories: vi.fn(),
      publishExternalAccessories: vi.fn(),
    })
    log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  })

  afterEach(() => {
    vi.useRealTimers()
    getLocations.mock.contexts.forEach((api) => (api as RingApi).disconnect())
    vi.restoreAllMocks()
    rmSync(storagePath, { recursive: true, force: true })
  })

  function createPlatform(config: Record<string, unknown> = {}) {
    return new RingPlatform(
      log as unknown as Logging,
      { refreshToken: 'old-token', disableLogs: true, ...config } as any,
      homebridge as unknown as API,
    )
  }

  function registeredNames() {
    return homebridge.registerPlatformAccessories.mock.calls.flatMap((call) =>
      (call[2] as HBAccessory[]).map((a) => a.displayName),
    )
  }

  it('logs a warning for a setting that is not in the schema', () => {
    createPlatform({ hideDeviceId: ['1'], showPanicButtons: true })

    expect(log.warn).toHaveBeenCalledWith(
      'Not a Ring setting, ignored: hideDeviceId (did you mean hideDeviceIds?)',
    )
    expect(log.warn).toHaveBeenCalledTimes(1)
  })

  it('warns instead of connecting when no refreshToken is configured', () => {
    createPlatform({ refreshToken: undefined })
    homebridge.emit('didFinishLaunching')

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Plugin is not configured'),
    )
    expect(RingApi.prototype.getLocations).not.toHaveBeenCalled()
  })

  it('connects on didFinishLaunching and registers routed accessories', async () => {
    locations = [
      fakeLocation([
        contact(),
        outlet(),
        createRingDevice({
          zid: 'adapter',
          name: 'Adapter',
          deviceType: RingDeviceType.ZWaveAdapter,
        }),
        createRingDevice({
          zid: 'disabled',
          name: 'Disabled Zone',
          deviceType: RingDeviceType.ContactSensor,
          status: 'disabled',
        }),
      ]),
    ]
    createPlatform()
    homebridge.emit('didFinishLaunching')

    await vi.waitFor(() =>
      expect(homebridge.registerPlatformAccessories).toHaveBeenCalledTimes(1),
    )
    expect(registeredNames()).toEqual(['Front Door', 'Lamp'])

    const [, , [frontDoor, lamp]] =
      homebridge.registerPlatformAccessories.mock.calls[0]
    expect(frontDoor.UUID).toBe(hap.uuid.generate('contact'))
    expect(frontDoor.getService(hap.Service.ContactSensor)).toBeDefined()
    expect(lamp.getService(hap.Service.Outlet)).toBeDefined()
    expect(homebridge.unregisterPlatformAccessories).not.toHaveBeenCalled()
  })

  it('retries the startup connection after a failure', async () => {
    vi.useFakeTimers()
    const platform = createPlatform(),
      connectToApi = vi
        .spyOn(platform, 'connectToApi')
        .mockRejectedValueOnce(transientHttpError())
        .mockResolvedValueOnce()

    homebridge.emit('didFinishLaunching')
    await vi.waitFor(() =>
      expect(log.error).toHaveBeenCalledWith('Error connecting to API'),
    )
    expect(connectToApi).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(5000)
    expect(connectToApi).toHaveBeenCalledTimes(2)
    vi.useRealTimers()
  })

  it('caps transient startup retries at five minutes', async () => {
    vi.useFakeTimers()
    const platform = createPlatform(),
      connectToApi = vi
        .spyOn(platform, 'connectToApi')
        .mockRejectedValue(transientHttpError()),
      retryDelays = [5000, 10000, 20000, 40000, 80000, 160000, 300000]

    homebridge.emit('didFinishLaunching')
    await vi.waitFor(() => expect(log.info).toHaveBeenCalledTimes(1))

    for (const [index, delay] of retryDelays.entries()) {
      await vi.advanceTimersByTimeAsync(delay)
      expect(connectToApi).toHaveBeenCalledTimes(index + 2)
    }

    expect(log.info).toHaveBeenLastCalledWith(
      'Retrying connection to Ring in 300 seconds',
    )
    homebridge.emit('shutdown')
  })

  it('does not retry permanent startup errors', async () => {
    vi.useFakeTimers()
    const platform = createPlatform(),
      connectToApi = vi
        .spyOn(platform, 'connectToApi')
        .mockRejectedValue(new Error('invalid configuration'))

    homebridge.emit('didFinishLaunching')
    await vi.waitFor(() =>
      expect(log.error).toHaveBeenCalledWith('Error connecting to API'),
    )
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

    expect(connectToApi).toHaveBeenCalledTimes(1)
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'invalid configuration' }),
    )
  })

  it('cancels a pending retry and ignores another launch after shutdown', async () => {
    vi.useFakeTimers()
    const platform = createPlatform(),
      connectToApi = vi
        .spyOn(platform, 'connectToApi')
        .mockRejectedValue(transientHttpError())

    homebridge.emit('didFinishLaunching')
    await vi.waitFor(() => expect(log.info).toHaveBeenCalledTimes(1))
    homebridge.emit('shutdown')
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
    homebridge.emit('didFinishLaunching')

    expect(connectToApi).toHaveBeenCalledTimes(1)
  })

  it('does not configure accessories when discovery finishes after shutdown', async () => {
    const locationsResult =
        Promise.withResolvers<ReturnType<typeof fakeLocation>[]>(),
      location = fakeLocation([contact()]),
      disconnect = vi.spyOn(RingApi.prototype, 'disconnect')
    createPlatform()
    getLocations.mockReturnValue(locationsResult.promise as any)

    homebridge.emit('didFinishLaunching')
    expect(getLocations).toHaveBeenCalledTimes(1)

    homebridge.emit('shutdown')
    expect(disconnect).toHaveBeenCalledTimes(1)
    locationsResult.resolve([location])
    await new Promise((resolve) => setImmediate(resolve))

    expect(location.getDevices).not.toHaveBeenCalled()
    expect(homebridge.registerPlatformAccessories).not.toHaveBeenCalled()
    homebridge.emit('didFinishLaunching')
    expect(getLocations).toHaveBeenCalledTimes(1)
  })

  it('does not retry after an in-flight request fails during shutdown', async () => {
    vi.useFakeTimers()
    const locationsResult =
      Promise.withResolvers<ReturnType<typeof fakeLocation>[]>()
    createPlatform()
    getLocations.mockReturnValue(locationsResult.promise as any)

    homebridge.emit('didFinishLaunching')
    homebridge.emit('shutdown')
    locationsResult.reject(transientHttpError())
    await vi.waitFor(() =>
      expect(log.error).toHaveBeenCalledWith('Error connecting to API'),
    )
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000)

    expect(getLocations).toHaveBeenCalledTimes(1)
    expect(log.info).not.toHaveBeenCalledWith(
      expect.stringContaining('Retrying connection'),
    )
  })

  it('retries partial accessory setup without losing or duplicating accessories', async () => {
    vi.useFakeTimers()
    const locationOne = fakeLocation([contact()]),
      locationTwo = fakeLocation([outlet()]),
      devicesResult = Promise.withResolvers<RingDevice[]>(),
      disconnect = vi.spyOn(RingApi.prototype, 'disconnect')
    createPlatform()
    locationTwo.getDevices
      .mockImplementationOnce(() => devicesResult.promise)
      .mockResolvedValueOnce([outlet()])
    locations = [locationOne, locationTwo]

    homebridge.emit('didFinishLaunching')
    await vi.advanceTimersByTimeAsync(0)
    devicesResult.reject(transientHttpError())
    await vi.waitFor(() => expect(log.info).toHaveBeenCalledTimes(1))
    expect(disconnect).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(5000)

    expect(homebridge.registerPlatformAccessories).toHaveBeenCalledTimes(1)
    expect(registeredNames()).toEqual(['Front Door', 'Lamp'])
    homebridge.emit('shutdown')
  })

  it.each(['devices', 'modes'] as const)(
    'does not attach stale handlers when another location fails during %s discovery',
    async (failurePhase) => {
      const firstDevice = outlet(),
        retryDevice = outlet(),
        locationOne = fakeLocation([firstDevice]),
        locationTwo = fakeLocation([]),
        devicesResult = Promise.withResolvers<RingDevice[]>(),
        modesResult = Promise.withResolvers<boolean>(),
        cached = createPlatformAccessory('Lamp', 'outlet'),
        service = cached.addService(hap.Service.Outlet, 'Lamp'),
        characteristic = service.getCharacteristic(hap.Characteristic.On),
        platform = createPlatform()
      platform.configureAccessory(cached)
      locationOne.getDevices
        .mockResolvedValueOnce([firstDevice])
        .mockResolvedValueOnce([retryDevice])
      if (failurePhase === 'devices') {
        locationTwo.getDevices
          .mockImplementationOnce(() => devicesResult.promise)
          .mockResolvedValueOnce([])
      } else {
        locationTwo.supportsLocationModeSwitching
          .mockReturnValueOnce(modesResult.promise)
          .mockResolvedValueOnce(false)
      }
      locations = [locationOne, locationTwo]

      const firstAttempt = platform.connectToApi()
      await new Promise((resolve) => setImmediate(resolve))
      if (failurePhase === 'devices') {
        devicesResult.reject(transientHttpError())
      } else {
        modesResult.reject(transientHttpError())
      }
      await expect(firstAttempt).rejects.toThrow('Ring request failed')
      expect(characteristic.listenerCount('set')).toBe(0)
      expect(firstDevice.onData.observers).toHaveLength(0)

      await platform.connectToApi()
      expect(characteristic.listenerCount('set')).toBe(1)
      await characteristic.setValue(true)
      expect(firstDevice.setInfo).not.toHaveBeenCalled()
      expect(retryDevice.setInfo).toHaveBeenCalledTimes(1)
      expect(homebridge.registerPlatformAccessories).not.toHaveBeenCalled()
      homebridge.emit('shutdown')
    },
  )

  it('does not initialize cached accessories when mode discovery finishes after shutdown', async () => {
    const device = outlet(),
      location = fakeLocation([device]),
      modesResult = Promise.withResolvers<boolean>(),
      cached = createPlatformAccessory('Lamp', 'outlet'),
      service = cached.addService(hap.Service.Outlet, 'Lamp'),
      characteristic = service.getCharacteristic(hap.Characteristic.On),
      platform = createPlatform()
    platform.configureAccessory(cached)
    location.supportsLocationModeSwitching.mockReturnValue(modesResult.promise)
    locations = [location]

    const connection = platform.connectToApi()
    await vi.waitFor(() =>
      expect(location.supportsLocationModeSwitching).toHaveBeenCalled(),
    )
    homebridge.emit('shutdown')
    modesResult.resolve(true)
    await connection

    expect(characteristic.listenerCount('set')).toBe(0)
    expect(device.onData.observers).toHaveLength(0)
    expect(homebridge.registerPlatformAccessories).not.toHaveBeenCalled()
  })

  it('adds Panic Buttons and location mode accessories only when enabled', async () => {
    locations = [fakeLocation([panel()], { supportsModes: true })]
    await createPlatform().connectToApi()
    expect(registeredNames()).toEqual(['Alarm', 'Home Mode'])

    homebridge.registerPlatformAccessories.mockClear()
    locations = [fakeLocation([panel()], { supportsModes: true })]
    await createPlatform({
      showPanicButtons: true,
      locationModePollingSeconds: 0,
    }).connectToApi()
    expect(registeredNames()).toEqual(['Alarm', 'Panic Buttons'])
    expect(locations[0].supportsLocationModeSwitching).not.toHaveBeenCalled()
  })

  it.each([
    [
      { hideDeviceIds: [hap.uuid.generate('contact')] },
      ['Lamp', 'All Lights', 'Path Light'],
    ],
    [{ onlyDeviceTypes: [RingDeviceType.ContactSensor] }, ['Front Door']],
    [
      { onlyDeviceTypes: [] },
      ['Front Door', 'Lamp', 'All Lights', 'Path Light'],
    ],
    [{ hideLightGroups: true }, ['Front Door', 'Lamp', 'Path Light']],
  ])('applies config filter %j', async (config, expected) => {
    locations = [
      fakeLocation([
        contact(),
        outlet(),
        createRingDevice({
          zid: 'group',
          name: 'All Lights',
          deviceType: RingDeviceType.BeamsLightGroupSwitch,
          groupId: 'group-1',
        }),
        createRingDevice({
          zid: 'beam',
          name: 'Path Light',
          deviceType: RingDeviceType.BeamsSwitch,
        }),
      ]),
    ]
    await createPlatform(config).connectToApi()
    expect(registeredNames()).toEqual(expected)
  })

  it('reuses cached accessories, prunes their unused services, and removes stale ones', async () => {
    const platform = createPlatform(),
      cachedContact = createPlatformAccessory('Front Door', 'contact'),
      staleAccessory = createPlatformAccessory('Removed Device', 'removed')
    cachedContact.addService(hap.Service.Lightbulb, 'Leftover')
    platform.configureAccessory(cachedContact)
    platform.configureAccessory(staleAccessory)

    locations = [fakeLocation([contact(), outlet()])]
    await platform.connectToApi()

    expect(registeredNames()).toEqual(['Lamp'])
    expect(cachedContact.getService(hap.Service.ContactSensor)).toBeDefined()
    expect(cachedContact.getService(hap.Service.Lightbulb)).toBeUndefined()
    expect(homebridge.unregisterPlatformAccessories).toHaveBeenCalledWith(
      'homebridge-ring',
      'Ring',
      [staleAccessory],
    )
  })

  it('persists refreshed tokens to the homebridge config', async () => {
    await createPlatform().connectToApi()
    const onRefreshTokenUpdated = (getLocations.mock.contexts[0] as any)
      .restClient.onRefreshTokenUpdated

    // Initial auth with no previous token should not touch the config
    onRefreshTokenUpdated.next({ newRefreshToken: 'first-token' })
    expect(readFileSync(configPath, 'utf8')).toBe(
      '{"refreshToken":"old-token"}',
    )

    onRefreshTokenUpdated.next({
      oldRefreshToken: 'old-token',
      newRefreshToken: 'new-token',
    })
    expect(readFileSync(configPath, 'utf8')).toBe(
      '{"refreshToken":"new-token"}',
    )
  })

  it('persists an in-flight OAuth rotation that completes after shutdown', async () => {
    const locationsResult =
        Promise.withResolvers<ReturnType<typeof fakeLocation>[]>(),
      platform = createPlatform()
    getLocations.mockReturnValue(locationsResult.promise as any)

    homebridge.emit('didFinishLaunching')
    const ringApi = getLocations.mock.contexts[0] as RingApi
    homebridge.emit('shutdown')
    ringApi.restClient.onRefreshTokenUpdated.next({
      oldRefreshToken: 'old-token',
      newRefreshToken: 'rotated-token',
    })
    locationsResult.resolve([])
    await new Promise((resolve) => setImmediate(resolve))

    expect(platform.config.refreshToken).toBe('rotated-token')
    expect(readFileSync(configPath, 'utf8')).toBe(
      '{"refreshToken":"rotated-token"}',
    )
    expect(homebridge.registerPlatformAccessories).not.toHaveBeenCalled()
  })

  it('persists rotated tokens before discovery fails and retries with the new token', async () => {
    vi.useFakeTimers()
    const platform = createPlatform()
    getLocations.mockImplementationOnce(function (this: RingApi) {
      this.restClient.refreshToken = 'first-rotated-token'
      this.restClient.onRefreshTokenUpdated.next({
        oldRefreshToken: 'old-token',
        newRefreshToken: 'first-rotated-token',
      })
      this.restClient.refreshToken = 'rotated-token'
      this.restClient.onRefreshTokenUpdated.next({
        oldRefreshToken: 'first-rotated-token',
        newRefreshToken: 'rotated-token',
      })
      throw transientHttpError()
    })

    homebridge.emit('didFinishLaunching')
    await vi.waitFor(() =>
      expect(log.info).toHaveBeenCalledWith(
        'Retrying connection to Ring in 5 seconds',
      ),
    )

    expect(platform.config.refreshToken).toBe('rotated-token')
    expect(readFileSync(configPath, 'utf8')).toBe(
      '{"refreshToken":"rotated-token"}',
    )

    await vi.advanceTimersByTimeAsync(5000)
    await vi.waitFor(() => expect(getLocations).toHaveBeenCalledTimes(2))

    expect(
      (getLocations.mock.contexts[1] as RingApi).restClient.refreshToken,
    ).toBe('rotated-token')
    homebridge.emit('shutdown')
  })

  it('shares pending OAuth across discovery retries and persists the late rotation', async () => {
    let firstAuth: ReturnType<RingRestClient['getCurrentAuth']> | undefined
    const pending = Promise.withResolvers<void>(),
      platform = createPlatform(),
      getAuth = vi
        .spyOn(RingRestClient.prototype, 'getAuth')
        .mockImplementation(async function (this: RingRestClient) {
          await pending.promise
          const oldRefreshToken = this.refreshToken
          this.refreshToken = 'rotated-token'
          this.onRefreshTokenUpdated.next({
            oldRefreshToken,
            newRefreshToken: this.refreshToken,
          })
          return {
            access_token: 'access-token',
            expires_in: 3600,
            refresh_token: this.refreshToken,
            scope: 'client',
            token_type: 'Bearer',
          }
        })
    getLocations
      .mockImplementationOnce(function (this: RingApi) {
        firstAuth = this.restClient.getCurrentAuth()
        throw transientHttpError()
      })
      .mockImplementationOnce(async function (this: RingApi) {
        await this.restClient.getCurrentAuth()
        return locations as any
      })

    await expect(platform.connectToApi()).rejects.toThrow('Ring request failed')
    const retry = platform.connectToApi()
    await new Promise((resolve) => setImmediate(resolve))
    expect(getAuth).toHaveBeenCalledTimes(1)
    expect((getLocations.mock.contexts[0] as RingApi).restClient).toBe(
      (getLocations.mock.contexts[1] as RingApi).restClient,
    )
    pending.resolve()
    await Promise.all([firstAuth, retry])
    expect(platform.config.refreshToken).toBe('rotated-token')
    expect(readFileSync(configPath, 'utf8')).toBe(
      '{"refreshToken":"rotated-token"}',
    )
    homebridge.emit('shutdown')
  })

  it('closes the shared REST client on shutdown between retry attempts', async () => {
    vi.useFakeTimers()
    getLocations.mockRejectedValueOnce(transientHttpError())
    createPlatform()
    homebridge.emit('didFinishLaunching')
    await vi.waitFor(() =>
      expect(log.info).toHaveBeenCalledWith(
        'Retrying connection to Ring in 5 seconds',
      ),
    )
    const restClient = (getLocations.mock.contexts[0] as RingApi).restClient,
      close = vi.spyOn(restClient, 'close')

    homebridge.emit('shutdown')
    await vi.advanceTimersByTimeAsync(5000)
    expect(close).toHaveBeenCalledTimes(1)
    expect(getLocations).toHaveBeenCalledTimes(1)
  })

  it('persists push credentials from the shared client after retry', async () => {
    const token = Buffer.from(
        JSON.stringify({ rt: 'refresh-token', hid: 'hardware-id' }),
      ).toString('base64'),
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
        config: { projectId: 'project', vapidKey: 'vapid', bundleId: 'ring' },
      }
    writeFileSync(configPath, JSON.stringify({ refreshToken: token }))
    const platform = createPlatform({ refreshToken: token })
    getLocations.mockRejectedValueOnce(transientHttpError())

    await expect(platform.connectToApi()).rejects.toThrow('Ring request failed')
    await platform.connectToApi()
    const restClient = (getLocations.mock.contexts[1] as RingApi).restClient
    restClient._internalOnly_pushNotificationCredentials = credentials

    const persistedToken = JSON.parse(
      readFileSync(configPath, 'utf8'),
    ).refreshToken
    expect(platform.config.refreshToken).toBe(persistedToken)
    expect(
      JSON.parse(Buffer.from(persistedToken, 'base64').toString()),
    ).toEqual({ rt: 'refresh-token', hid: 'hardware-id', pnc: credentials })
    homebridge.emit('shutdown')
  })

  it('continues retrying with a rotated token when persistence fails', async () => {
    vi.useFakeTimers()
    const platform = createPlatform()
    rmSync(configPath)
    getLocations
      .mockImplementationOnce(function (this: RingApi) {
        this.restClient.refreshToken = 'first-rotated-token'
        this.restClient.onRefreshTokenUpdated.next({
          oldRefreshToken: 'old-token',
          newRefreshToken: 'first-rotated-token',
        })
        throw transientHttpError()
      })
      .mockImplementationOnce(function (this: RingApi) {
        this.restClient.refreshToken = 'rotated-token'
        this.restClient.onRefreshTokenUpdated.next({
          oldRefreshToken: 'first-rotated-token',
          newRefreshToken: 'rotated-token',
        })
        return Promise.resolve(locations as any)
      })

    homebridge.emit('didFinishLaunching')
    await vi.waitFor(() =>
      expect(log.info).toHaveBeenCalledWith(
        'Retrying connection to Ring in 5 seconds',
      ),
    )

    expect(platform.config.refreshToken).toBe('first-rotated-token')
    expect(log.error).toHaveBeenCalledWith(
      'Failed to persist the refreshed Ring token',
    )
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('ENOENT'))

    writeFileSync(configPath, '{"refreshToken":"old-token"}')
    await vi.advanceTimersByTimeAsync(5000)
    await vi.waitFor(() => expect(getLocations).toHaveBeenCalledTimes(2))
    await vi.waitFor(() =>
      expect(readFileSync(configPath, 'utf8')).toBe(
        '{"refreshToken":"rotated-token"}',
      ),
    )

    expect(platform.config.refreshToken).toBe('rotated-token')
    expect(
      (getLocations.mock.contexts[1] as RingApi).restClient.refreshToken,
    ).toBe('rotated-token')
    homebridge.emit('shutdown')
  })

  it('logs instead of throwing when config.json cannot be written', async () => {
    await createPlatform().connectToApi()
    const onRefreshTokenUpdated = (getLocations.mock.contexts[0] as any)
      .restClient.onRefreshTokenUpdated
    rmSync(configPath)
    mkdirSync(configPath) // reading it as a file now fails

    expect(() =>
      onRefreshTokenUpdated.next({
        oldRefreshToken: 'old-token',
        newRefreshToken: 'new-token',
      }),
    ).not.toThrow()
    expect(log.error).toHaveBeenCalled()
  })

  it('says why an accessory is hidden', async () => {
    locations = [
      fakeLocation([
        contact(),
        createRingDevice({
          zid: 'odd',
          name: 'Odd Device',
          deviceType: 'made-up.type' as RingDeviceType,
        }),
      ]),
    ]
    await createPlatform({
      disableLogs: false,
      hideDeviceIds: [hap.uuid.generate('contact')],
    }).connectToApi()
    const lines = log.info.mock.calls.map((c) => String(c[0]))

    expect(lines).toContainEqual(
      expect.stringMatching(
        /Hidden accessory .*Front Door.*hidden by your settings/,
      ),
    )
    expect(lines).toContainEqual(
      expect.stringMatching(
        /Hidden accessory .*Odd Device.*not supported by this plugin/,
      ),
    )
  })

  it('tells the user to pair a configured camera in the Home app', async () => {
    const camera = Object.create(RingCamera.prototype, {
      id: { value: 1002 },
      name: { value: 'Garage Cam' },
      deviceType: { value: 'stickup_cam_mini' },
    })
    locations = [{ ...fakeLocation([]), cameras: [camera] } as any]
    await createPlatform({ disableLogs: false }).connectToApi()
    const lines = log.info.mock.calls.map((c) => String(c[0]))

    expect(lines).toContainEqual(expect.stringContaining('Configured camera'))
    expect(lines).toContainEqual(
      expect.stringMatching(
        /Garage Cam is a separate accessory.*Home app.*setup code/,
      ),
    )
  })

  it('gives one plain instruction when Ring rejects the saved token', async () => {
    getLocations.mockRejectedValue(new Error('Refresh token is not valid.'))
    createPlatform()
    homebridge.emit('didFinishLaunching')
    await vi.waitFor(() => expect(log.error).toHaveBeenCalled())

    expect(log.error).toHaveBeenCalledTimes(1)
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('Generate New Refresh Token'),
    )
  })

  it('logs one plain error at startup when config.json is not writable, and carries on', async () => {
    vi.mocked(isConfigWritable).mockReturnValueOnce(false) // root can write anything
    createPlatform()
    homebridge.emit('didFinishLaunching')
    await vi.waitFor(() => expect(getLocations).toHaveBeenCalled())

    expect(log.error).toHaveBeenCalledTimes(1)
    const message = String(log.error.mock.calls[0][0])
    expect(message).toContain(configPath)
    expect(message).toContain('not writable')
    expect(message).toContain('Docker')
  })

  it('does not warn at startup when config.json is writable, and logs the token fingerprint', async () => {
    createPlatform({ disableLogs: false })
    homebridge.emit('didFinishLaunching')
    await vi.waitFor(() => expect(getLocations).toHaveBeenCalled())

    expect(log.error).not.toHaveBeenCalled()
    const lines = log.info.mock.calls.map((c) => String(c[0]))
    expect(lines).toContain(
      `Using the Ring login token saved in config.json (fingerprint ${tokenFingerprint('old-token')})`,
    )
    expect(lines.join('\n')).not.toContain('old-token')
  })

  it('logs the fingerprint when a rotated token is saved, never the token', async () => {
    await createPlatform().connectToApi()
    ;(
      getLocations.mock.contexts[0] as any
    ).restClient.onRefreshTokenUpdated.next({
      oldRefreshToken: 'old-token',
      newRefreshToken: 'secret-new-token',
    })

    expect(log.info).toHaveBeenCalledWith(
      `Ring login token saved to config.json (fingerprint ${tokenFingerprint('secret-new-token')})`,
    )
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(
      'secret-new-token',
    )
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('warns when the new token is not in config.json after saving', async () => {
    await createPlatform().connectToApi()
    // As if something outside the plugin put the old file back
    vi.mocked(configContainsToken).mockReturnValueOnce(false)
    ;(
      getLocations.mock.contexts[0] as any
    ).restClient.onRefreshTokenUpdated.next({
      oldRefreshToken: 'old-token',
      newRefreshToken: 'new-token',
    })

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('is not in config.json when read back'),
    )
  })

  describe('token backup in .ring.json', () => {
    const backupPath = () => join(storagePath, '.ring.json'),
      rotate = (newRefreshToken: string) =>
        (
          getLocations.mock.contexts[0] as any
        ).restClient.onRefreshTokenUpdated.next({
          oldRefreshToken: 'old-token',
          newRefreshToken,
        }),
      startToken = () =>
        (getLocations.mock.contexts[0] as any).restClient.refreshToken

    function writeBackup(backup: Record<string, unknown>) {
      writeFileSync(
        backupPath(),
        JSON.stringify({ systemId: 'sys', tokenBackups: [backup] }),
      )
    }

    async function start() {
      createPlatform()
      homebridge.emit('didFinishLaunching')
      await vi.waitFor(() => expect(getLocations).toHaveBeenCalled())
    }

    it('starts with the newer backup token when config.json still has the replaced one', async () => {
      writeBackup({
        refreshToken: 'token-c',
        replacedRefreshToken: 'old-token',
      })
      await start()

      expect(startToken()).toBe('token-c')
      expect(readFileSync(configPath, 'utf8')).toBe(
        '{"refreshToken":"token-c"}',
      )
      const lines = log.info.mock.calls.map((c) => String(c[0])).join('\n')
      expect(lines).toContain('using the newer backup')
      expect(lines).toContain(tokenFingerprint('token-c'))
      expect(lines).not.toContain('token-c')
      expect(lines).not.toContain('old-token')
    })

    it('still starts with the newer token when config.json cannot be updated', async () => {
      writeBackup({
        refreshToken: 'token-c',
        replacedRefreshToken: 'old-token',
      })
      rmSync(configPath)
      mkdirSync(configPath) // reading it as a file now fails
      await start()

      expect(startToken()).toBe('token-c')
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('config.json could not be updated'),
      )
    })

    it('does nothing when the backup does not replace the configured token', async () => {
      writeBackup({
        refreshToken: 'token-c',
        replacedRefreshToken: 'some-other-token',
      })
      await start()

      expect(startToken()).toBe('old-token')
      expect(readFileSync(configPath, 'utf8')).toBe(
        '{"refreshToken":"old-token"}',
      )
    })

    it('ignores a corrupt backup, logs it once and carries on', async () => {
      writeFileSync(backupPath(), '{not json')
      await start()

      expect(startToken()).toBe('old-token')
      expect(
        log.warn.mock.calls.filter((c) => String(c[0]).includes('.ring.json')),
      ).toHaveLength(1)
    })

    it('ignores a backup with the wrong kind of values', async () => {
      writeBackup({ refreshToken: 5, replacedRefreshToken: 'old-token' })
      await start()

      expect(startToken()).toBe('old-token')
      expect(log.warn).toHaveBeenCalledTimes(1)
    })

    it('saves the newest token and the one it replaced, readable only by the owner, keeping the system id', async () => {
      await createPlatform().connectToApi()
      const systemId = JSON.parse(readFileSync(backupPath(), 'utf8')).systemId
      rotate('token-b')

      expect(JSON.parse(readFileSync(backupPath(), 'utf8'))).toEqual({
        systemId,
        tokenBackups: [
          { refreshToken: 'token-b', replacedRefreshToken: 'old-token' },
        ],
      })
      expect(statSync(backupPath()).mode & 0o777).toBe(0o600)
    })

    it('keeps the backup even when config.json cannot be written', async () => {
      await createPlatform().connectToApi()
      rmSync(configPath)
      mkdirSync(configPath)
      rotate('token-b')

      expect(JSON.parse(readFileSync(backupPath(), 'utf8'))).toMatchObject({
        tokenBackups: [
          { refreshToken: 'token-b', replacedRefreshToken: 'old-token' },
        ],
      })
    })

    it("keeps another account's backup", async () => {
      writeBackup({
        refreshToken: 'other-new',
        replacedRefreshToken: 'other-old',
      })
      await createPlatform().connectToApi()
      rotate('token-b')
      ;(
        getLocations.mock.contexts[0] as any
      ).restClient.onRefreshTokenUpdated.next({
        oldRefreshToken: 'token-b',
        newRefreshToken: 'token-c',
      })

      expect(
        JSON.parse(readFileSync(backupPath(), 'utf8')).tokenBackups,
      ).toEqual([
        { refreshToken: 'other-new', replacedRefreshToken: 'other-old' },
        { refreshToken: 'token-c', replacedRefreshToken: 'token-b' },
      ])
    })

    it('repairs config.json on a later rotation when the startup repair failed', async () => {
      writeBackup({
        refreshToken: 'token-c',
        replacedRefreshToken: 'old-token',
      })
      // fail only the startup repair by making the path unusable
      rmSync(configPath)
      mkdirSync(configPath)
      await start()
      rmSync(configPath, { recursive: true })
      writeFileSync(configPath, '{"refreshToken":"old-token"}')
      ;(
        getLocations.mock.contexts[0] as any
      ).restClient.onRefreshTokenUpdated.next({
        oldRefreshToken: 'token-c',
        newRefreshToken: 'token-d',
      })

      expect(readFileSync(configPath, 'utf8')).toBe(
        '{"refreshToken":"token-d"}',
      )
    })
  })

  it('replaces every copy of the old token in config.json', async () => {
    writeFileSync(
      configPath,
      '{"platforms":[{"refreshToken":"old-token"},{"refreshToken":"old-token","x":"old-token"}]}',
    )
    await createPlatform().connectToApi()
    ;(
      getLocations.mock.contexts[0] as any
    ).restClient.onRefreshTokenUpdated.next({
      oldRefreshToken: 'old-token',
      newRefreshToken: 'new-token',
    })

    const saved = readFileSync(configPath, 'utf8')
    expect(saved).not.toContain('old-token')
    expect(saved.split('new-token')).toHaveLength(4)
  })

  it('still warns when the old token is not in config.json at all', async () => {
    writeFileSync(configPath, '{"refreshToken":"something-else"}')
    await createPlatform().connectToApi()
    ;(
      getLocations.mock.contexts[0] as any
    ).restClient.onRefreshTokenUpdated.next({
      oldRefreshToken: 'old-token',
      newRefreshToken: 'new-token',
    })

    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining('Could not find the previous Ring refresh token'),
    )
    expect(readFileSync(configPath, 'utf8')).toBe(
      '{"refreshToken":"something-else"}',
    )
  })

  it('warns about hideDeviceIds entries that match no device, and only those', async () => {
    const platform = createPlatform({
      hideDeviceIds: [hap.uuid.generate('contact'), 'not-a-real-id'],
    })
    locations = [fakeLocation([contact()])]
    await platform.connectToApi()

    const warnings = log.warn.mock.calls.map((c) => String(c[0]))
    expect(warnings.some((w) => w.includes('"not-a-real-id"'))).toBe(true)
    expect(
      warnings.filter((w) => w.includes('matches no device')),
    ).toHaveLength(1)
  })

  it('skips a device that cannot be set up and keeps its cached tile', async () => {
    outletState.broken = true
    try {
      const platform = createPlatform(),
        cachedOutlet = createPlatformAccessory('Lamp', 'outlet')
      platform.configureAccessory(cachedOutlet)

      locations = [fakeLocation([contact(), outlet()])]
      await platform.connectToApi()

      expect(registeredNames()).toEqual(['Front Door'])
      expect(log.error).toHaveBeenCalledWith(
        'Could not set up Lamp (switch): boom; skipping it',
      )
      expect(homebridge.unregisterPlatformAccessories).not.toHaveBeenCalled()
    } finally {
      outletState.broken = false
    }
  })

  it('does not register a new device whose setup failed', async () => {
    outletState.broken = true
    try {
      locations = [fakeLocation([contact(), outlet()])]
      await createPlatform().connectToApi()

      expect(registeredNames()).toEqual(['Front Door'])
    } finally {
      outletState.broken = false
    }
  })

  it('keeps the device name when pruning an unused service', async () => {
    const platform = createPlatform({ disableLogs: false }),
      cachedContact = createPlatformAccessory('Front Door', 'contact')
    cachedContact.addService(hap.Service.Lightbulb, 'Leftover')
    platform.configureAccessory(cachedContact)

    locations = [fakeLocation([contact()])]
    await platform.connectToApi()

    expect(log.info).toHaveBeenCalledWith(
      expect.stringMatching(/Pruning unused service .* from Front Door/),
    )
  })

  it('logs one summary line per location', async () => {
    const platform = createPlatform({
        disableLogs: false,
        hideDeviceIds: [hap.uuid.generate('outlet')],
      }),
      camera = Object.create(RingCamera.prototype, {
        id: { value: 1002 },
        name: { value: 'Garage Cam' },
        deviceType: { value: 'stickup_cam_mini' },
      })
    platform.configureAccessory(createPlatformAccessory('Gone', 'removed'))

    locations = [
      {
        ...fakeLocation([
          contact(),
          outlet(),
          createRingDevice({
            zid: 'odd',
            name: 'Odd Device',
            deviceType: 'made-up.type' as RingDeviceType,
          }),
        ]),
        cameras: [camera],
      } as any,
    ]
    await platform.connectToApi()
    const lines = log.info.mock.calls.map((c) => String(c[0]))

    expect(lines).toContain(
      'Ring: 2 in HomeKit (1 cameras), 1 hidden by your settings, 1 not supported, 1 removed.',
    )
    expect(lines).toContainEqual(
      expect.stringMatching(/^Configuring 1 cameras and 4 devices/),
    )
  })

  describe('status file', () => {
    const statusPath = () => join(storagePath, 'homebridge-ring-devices.json'),
      readStatus = () => JSON.parse(readFileSync(statusPath(), 'utf8'))

    it('is written after a successful connection', async () => {
      locations = [fakeLocation([contact(), outlet()])]
      await createPlatform({
        hideDeviceIds: [hap.uuid.generate('outlet')],
      }).connectToApi()

      const status = readStatus()
      expect(status.lastConnect.result).toBe('ok')
      expect(status.devices.map((d: any) => [d.name, d.status])).toEqual([
        ['Front Door', 'in-homekit'],
        ['Lamp', 'hidden-by-settings'],
      ])
      expect(status.devices[1].id).toBe(hap.uuid.generate('outlet'))
      expect(JSON.stringify(status)).not.toContain('old-token')
    })

    it('is written after a token-rejected connection and keeps old devices', async () => {
      locations = [fakeLocation([contact()])]
      await createPlatform().connectToApi()

      getLocations.mockRejectedValue(
        new Error('Refresh token is not valid.  Unable to authenticate'),
      )
      await expect(createPlatform().connectToApi()).rejects.toThrow()

      const status = readStatus()
      expect(status.lastConnect.result).toBe('token-rejected')
      expect(status.devices.map((d: any) => d.name)).toEqual(['Front Door'])
    })

    it('does not crash the plugin when the file cannot be written', async () => {
      locations = [fakeLocation([contact()])]
      mkdirSync(statusPath())
      await createPlatform().connectToApi()
      expect(log.warn).toHaveBeenCalledWith(
        expect.stringContaining('Could not write'),
      )
    })

    it('replaces an old token-rejected record when a later setup step fails', async () => {
      getLocations.mockRejectedValueOnce(
        new Error('Refresh token is not valid.'),
      )
      await expect(createPlatform().connectToApi()).rejects.toThrow()

      const location = fakeLocation([])
      location.getDevices.mockRejectedValue(new Error('device list failed'))
      locations = [location]
      await expect(createPlatform().connectToApi()).rejects.toThrow()

      expect(readStatus().lastConnect.result).toBe('error')
    })
  })
})
