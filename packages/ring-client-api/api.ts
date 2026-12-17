import type { RefreshTokenAuth, SessionOptions } from './rest-client.ts'
import { clientApi, deviceApi, RingRestClient } from './rest-client.ts'
import { Location } from './location.ts'
import type {
  BaseStation,
  BeamBridge,
  CameraData,
  ChimeData,
  IntercomHandsetData,
  OnvifCameraData,
  ProfileResponse,
  PushNotification,
  ThirdPartyGarageDoorOpener,
  UnknownDevice,
  UserLocation,
} from './ring-types.ts'
import { PushNotificationAction, RingDeviceType } from './ring-types.ts'
import type { AnyCameraData } from './ring-camera.ts'
import { RingCamera } from './ring-camera.ts'
import { RingChime } from './ring-chime.ts'
import { combineLatest, EMPTY, from, merge, Subject } from 'rxjs'
import {
  catchError,
  concatMap,
  debounceTime,
  startWith,
  switchMap,
  tap,
  throttleTime,
} from 'rxjs/operators'
import { clearTimeouts, enableDebug, logDebug, logError } from './util.ts'
import { setFfmpegPath } from './ffmpeg.ts'
import { Subscribed } from './subscribed.ts'
import { PushReceiver } from '@eneris/push-receiver'
import { RingIntercom } from './ring-intercom.ts'
import JSONbig from 'json-bigint'

export interface RingApiOptions extends SessionOptions {
  locationIds?: string[]
  cameraStatusPollingSeconds?: number
  locationModePollingSeconds?: number
  avoidSnapshotBatteryDrain?: boolean
  debug?: boolean
  ffmpegPath?: string
  externalPorts?: {
    start: number
    end: number
  }
}

function destroyPushReceiver(pushReceiver: PushReceiver) {
  // destroy() is provided at runtime but omitted from the package's declarations.
  pushReceiver.whenReady.catch(() => {})
  const receiver = pushReceiver as PushReceiver & { destroy: () => void }
  receiver.destroy()
}

class PushRegistrationCancelled extends Error {}

export class RingApi extends Subscribed {
  public readonly restClient
  public readonly onRefreshTokenUpdated
  public readonly options
  private pushReceiver?: PushReceiver
  private disconnected = false

  constructor(
    options: RingApiOptions & RefreshTokenAuth,
    restClient?: RingRestClient,
  ) {
    super()

    this.options = options
    this.restClient = restClient ?? new RingRestClient(this.options)
    this.onRefreshTokenUpdated =
      this.restClient.onRefreshTokenUpdated.asObservable()

    if (options.debug) {
      enableDebug()
    }

    const { locationIds, ffmpegPath } = options

    if (locationIds && !locationIds.length) {
      logError(
        'Your Ring config has `"locationIds": []`, which means no locations will be used and no devices will be found.',
      )
    }

    if (ffmpegPath) {
      setFfmpegPath(ffmpegPath)
    }
  }

  async fetchRingDevices() {
    const {
        doorbots,
        chimes,
        authorized_doorbots: authorizedDoorbots,
        stickup_cams: stickupCams,
        base_stations: baseStations,
        beams_bridges: beamBridges,
        other: otherDevices,
      } = await this.restClient.request<{
        doorbots: CameraData[]
        chimes: ChimeData[]
        authorized_doorbots: CameraData[]
        stickup_cams: CameraData[]
        base_stations: BaseStation[]
        beams_bridges: BeamBridge[]
        other: (
          | IntercomHandsetData
          | OnvifCameraData
          | ThirdPartyGarageDoorOpener
          | UnknownDevice
        )[]
      }>({ url: clientApi('ring_devices') }),
      onvifCameras = [] as OnvifCameraData[],
      intercoms = [] as IntercomHandsetData[],
      thirdPartyGarageDoorOpeners = [] as ThirdPartyGarageDoorOpener[],
      unknownDevices = [] as UnknownDevice[]

    otherDevices.forEach((device) => {
      switch (device.kind) {
        case RingDeviceType.OnvifCamera:
          onvifCameras.push(device as OnvifCameraData)
          break
        case RingDeviceType.IntercomHandsetVideo:
        case RingDeviceType.IntercomHandsetAudio:
          intercoms.push(device as IntercomHandsetData)
          break
        case RingDeviceType.ThirdPartyGarageDoorOpener:
          thirdPartyGarageDoorOpeners.push(device as ThirdPartyGarageDoorOpener)
          break
        default:
          unknownDevices.push(device)
          break
      }
    })

    return {
      doorbots,
      chimes,
      authorizedDoorbots,
      stickupCams,
      allCameras: [
        ...doorbots,
        ...stickupCams,
        ...authorizedDoorbots,
        ...onvifCameras,
      ] as AnyCameraData[],
      baseStations,
      beamBridges,
      onvifCameras,
      thirdPartyGarageDoorOpeners,
      intercoms,
      unknownDevices,
    }
  }

  private listenForDeviceUpdates(
    cameras: RingCamera[],
    chimes: RingChime[],
    intercoms: RingIntercom[],
  ) {
    const { cameraStatusPollingSeconds } = this.options
    if (!cameraStatusPollingSeconds) {
      return
    }
    const devices = [...cameras, ...chimes, ...intercoms],
      onDeviceRequestUpdate = merge(
        ...devices.map((device) => device.onRequestUpdate),
      ),
      onUpdateReceived = new Subject(),
      onPollForStatusUpdate = cameraStatusPollingSeconds
        ? onUpdateReceived.pipe(debounceTime(cameraStatusPollingSeconds * 1000))
        : EMPTY,
      camerasById = cameras.reduce(
        (byId, camera) => {
          byId[camera.id] = camera
          return byId
        },
        {} as { [id: number]: RingCamera },
      ),
      chimesById = chimes.reduce(
        (byId, chime) => {
          byId[chime.id] = chime
          return byId
        },
        {} as { [id: number]: RingChime },
      ),
      intercomsById = intercoms.reduce(
        (byId, intercom) => {
          byId[intercom.id] = intercom
          return byId
        },
        {} as { [id: number]: RingIntercom },
      )

    if (!cameras.length && !chimes.length && !intercoms.length) {
      return
    }

    this.addSubscriptions(
      merge(onDeviceRequestUpdate, onPollForStatusUpdate)
        .pipe(
          throttleTime(500),
          switchMap(() => this.fetchRingDevices().catch(() => null)),
        )
        .subscribe((response) => {
          onUpdateReceived.next(null)

          if (!response) {
            return
          }

          response.allCameras.forEach((data) => {
            const camera = camerasById[data.id]
            if (camera) {
              camera.updateData(data)
            }
          })

          response.chimes.forEach((data) => {
            const chime = chimesById[data.id]
            if (chime) {
              chime.updateData(data)
            }
          })

          response.intercoms.forEach((data) => {
            const intercom = intercomsById[data.id]
            if (intercom) {
              intercom.updateData(data)
            }
          })
        }),
    )

    if (cameraStatusPollingSeconds) {
      onUpdateReceived.next(null) // kick off polling
    }
  }

  private async registerPushReceiver(
    cameras: RingCamera[],
    intercoms: RingIntercom[],
  ) {
    if (this.disconnected) {
      return
    }

    const credentials =
        this.restClient._internalOnly_pushNotificationCredentials?.config &&
        this.restClient._internalOnly_pushNotificationCredentials,
      pushReceiver = new PushReceiver({
        firebase: {
          apiKey: 'AIzaSyCv-hdFBmmdBBJadNy-TFwB-xN_H5m3Bk8',
          projectId: 'ring-17770',
          messagingSenderId: '876313859327', // for Ring android app.  703521446232 for ring-site
          appId: '1:876313859327:android:e10ec6ddb3c81f39',
        },
        credentials,
        debug: false,
      }),
      devicesById: { [id: number]: RingCamera | RingIntercom | undefined } = {},
      sendToDevice = (id: number, notification: PushNotification) => {
        devicesById[id]?.processPushNotification(notification)
      },
      onPushNotificationToken = new Subject<string>(),
      registerIfNeeded = pushReceiver.registerIfNeeded.bind(pushReceiver),
      connect = pushReceiver.connect.bind(pushReceiver)

    // connect() awaits this public method before opening its socket. Guard the
    // registration boundary because destroy() cannot cancel an in-flight one.
    pushReceiver.registerIfNeeded = async () => {
      try {
        const registeredCredentials = await registerIfNeeded()
        if (this.disconnected) {
          throw new PushRegistrationCancelled()
        }
        return registeredCredentials
      } finally {
        // Cover disconnect between registration settling and connect resuming.
        setImmediate(() => {
          if (this.disconnected) {
            destroyPushReceiver(pushReceiver)
          }
        })
      }
    }
    // The receiver's own reconnect timeout calls connect() without handling a
    // rejection. Swallow only our expected shutdown cancellation there.
    pushReceiver.connect = async () => {
      try {
        await connect()
      } catch (error) {
        if (!(error instanceof PushRegistrationCancelled)) {
          throw error
        }
      }
    }

    for (const camera of cameras) {
      devicesById[camera.id] = camera
    }
    for (const intercom of intercoms) {
      devicesById[intercom.id] = intercom
    }

    let credentialsChanged = false
    pushReceiver.onCredentialsChanged(({ newCredentials }) => {
      if (this.disconnected) {
        return
      }

      // Store the new credentials in the rest client so that it can be used for subsequent restarts
      this.restClient._internalOnly_pushNotificationCredentials = newCredentials

      credentialsChanged = true
      onPushNotificationToken.next(newCredentials.fcm.token)
    })

    this.addSubscriptions(
      combineLatest([
        onPushNotificationToken,
        this.restClient.onSession.pipe(startWith(undefined)), // combined but not used here, just to trigger another request when session is updated
      ])
        .pipe(
          concatMap(([token]) =>
            from(
              this.restClient.request({
                url: clientApi('device'),
                method: 'PATCH',
                json: {
                  device: {
                    metadata: {
                      ...this.restClient.baseSessionMetadata,
                      pn_dict_version: '2.0.0',
                      pn_service: 'fcm',
                    },
                    os: 'android',
                    push_notification_token: token,
                  },
                },
              }),
            ).pipe(
              catchError((e) => {
                logError(e)
                return EMPTY
              }),
              concatMap(() => {
                const subscriptions = [
                  ...cameras.flatMap((camera) => [
                    camera.subscribeToDingEvents(),
                    camera.subscribeToMotionEvents(),
                  ]),
                  ...intercoms
                    .filter((intercom) => intercom.shouldSubscribeToDingEvents)
                    .map((intercom) => intercom.subscribeToDingEvents()),
                ]

                return from(Promise.allSettled(subscriptions)).pipe(
                  tap((results) => {
                    results.forEach((result) => {
                      if (result.status === 'rejected') {
                        logError(result.reason)
                      }
                    })
                  }),
                )
              }),
            ),
          ),
        )
        .subscribe(),
    )

    pushReceiver.on('ON_DISCONNECT', () => {
      pushReceiver.whenReady.catch((e) => {
        logError(
          'Connection to the push notification server has failed unexpectedly',
        )
        logError(
          'If this happens repeatedly, verify connections to TCP/5228 are not blocked by firewall or IDS/IPS policies, and that DNS Adblock rules allow mtalk.google.com',
        )
        logError(e.message)
      })
    })

    this.pushReceiver = pushReceiver

    try {
      await pushReceiver.connect()
    } catch (e) {
      if (!(e instanceof PushRegistrationCancelled)) {
        logError('Failed to connect push notification receiver')
        logError(e)
      }
    }

    if (this.disconnected) {
      destroyPushReceiver(pushReceiver)
      return
    }

    const startTime = Date.now()
    pushReceiver.onNotification(({ message }) => {
      // Ignore messages received in the first two seconds after connecting
      // These are likely duplicates, and we aren't currently storying persistent ids anywhere to avoid re-processing them
      if (Date.now() - startTime < 2000) {
        logDebug(
          'Ignoring push notification received in first two seconds after starting up',
        )
        return
      }

      try {
        const messageData = {} as any
        // Each message field is a JSON string, so we need to parse them each individually
        for (const p in message.data) {
          try {
            // If it's a JSON string, parse it into an object
            messageData[p] = JSONbig({ storeAsString: true }).parse(
              message.data[p] as string,
            )
          } catch {
            // Otherwise just assign the value directly
            messageData[p] = message.data[p]
          }
        }

        const notification = messageData as PushNotification

        if ('android_config' in notification) {
          const deviceId = notification.data?.device?.id

          if (deviceId) {
            sendToDevice(deviceId, notification)
          }

          const eventCategory = notification.android_config.category

          if (
            eventCategory !== PushNotificationAction.Ding &&
            eventCategory !== PushNotificationAction.Motion &&
            eventCategory !== PushNotificationAction.IntercomDing
          ) {
            logDebug(
              'Received v2 push notification with unknown category: ' +
                eventCategory,
            )
            logDebug(JSON.stringify(message))
          }
        } else if (
          'data' in notification &&
          'gcmData' in notification.data &&
          'alarm_meta' in notification.data.gcmData
        ) {
          const deviceId = notification.data.gcmData.alarm_meta.device_zid

          if (deviceId) {
            sendToDevice(deviceId, notification)
          }
        } else {
          // This is not a v1 or v2 style notification, so we can't process it
          logDebug('Received push notification in unknown format')
          logDebug(JSON.stringify(message))
          return
        }
      } catch (e) {
        logError(e)
      }
    })

    // Refreshing the FCM installation can emit credentials with the same
    // delivery token. Only use the saved token if the receiver stayed silent.
    if (
      !credentialsChanged &&
      credentials &&
      credentials?.fcm?.token ===
        this.restClient._internalOnly_pushNotificationCredentials?.fcm?.token
    ) {
      onPushNotificationToken.next(credentials.fcm.token)
    }
  }

  async fetchRawLocations() {
    const { user_locations: rawLocations } = await this.restClient.request<{
      user_locations: UserLocation[]
    }>({ url: deviceApi('locations') })

    if (!rawLocations) {
      throw new Error(
        'The Ring account which you used to generate a refresh token does not have any associated locations.  Please use an account that has access to at least one location.',
      )
    }

    return rawLocations
  }

  fetchAmazonKeyLocks() {
    return this.restClient.request<any[]>({
      url: 'https://api.ring.com/integrations/amazonkey/v2/devices/lock_associations',
    })
  }

  async fetchAndBuildLocations() {
    const rawLocations = await this.fetchRawLocations()
    if (this.disconnected) {
      return []
    }

    const deviceData = await this.fetchRingDevices()
    if (this.disconnected) {
      return []
    }

    const {
        authorizedDoorbots,
        chimes,
        doorbots,
        allCameras,
        baseStations,
        beamBridges,
        intercoms,
      } = deviceData,
      locationIdsWithHubs = [...baseStations, ...beamBridges].map(
        (x) => x.location_id,
      ),
      cameras = allCameras.map(
        (data) =>
          new RingCamera(
            data,
            doorbots.includes(data as CameraData) ||
              authorizedDoorbots.includes(data as CameraData) ||
              data.kind.startsWith('doorbell'),
            this.restClient,
            this.options.avoidSnapshotBatteryDrain || false,
          ),
      ),
      ringChimes = chimes.map((data) => new RingChime(data, this.restClient)),
      ringIntercoms = intercoms.map(
        (data) => new RingIntercom(data, this.restClient),
      ),
      locations = rawLocations
        .filter((location) => {
          return (
            !Array.isArray(this.options.locationIds) ||
            this.options.locationIds.includes(location.location_id)
          )
        })
        .map(
          (location) =>
            new Location(
              location,
              cameras.filter(
                (x) => x.data.location_id === location.location_id,
              ),
              ringChimes.filter(
                (x) => x.data.location_id === location.location_id,
              ),
              ringIntercoms.filter(
                (x) => x.data.location_id === location.location_id,
              ),
              {
                hasHubs: locationIdsWithHubs.includes(location.location_id),
                hasAlarmBaseStation: baseStations.some(
                  (station) => station.location_id === location.location_id,
                ),
                locationModePollingSeconds:
                  this.options.locationModePollingSeconds,
              },
              this.restClient,
            ),
        )

    this.listenForDeviceUpdates(cameras, ringChimes, ringIntercoms)
    this.registerPushReceiver(cameras, ringIntercoms).catch((e) => {
      logError(e)
    })

    return locations
  }

  private locationsPromise: Promise<Location[]> | undefined
  getLocations() {
    if (!this.locationsPromise) {
      const locationsPromise = this.fetchAndBuildLocations()
      this.locationsPromise = locationsPromise
      locationsPromise.catch(() => {
        if (this.locationsPromise === locationsPromise) {
          this.locationsPromise = undefined
        }
      })
    }

    return this.locationsPromise
  }

  async getCameras() {
    const locations = await this.getLocations()
    return locations.reduce(
      (cameras, location) => [...cameras, ...location.cameras],
      [] as RingCamera[],
    )
  }

  getProfile() {
    return this.restClient.request<ProfileResponse>({
      url: clientApi('profile'),
    })
  }

  disconnect({ preserveRestClient = false } = {}) {
    this.disconnected = true
    if (this.pushReceiver) {
      destroyPushReceiver(this.pushReceiver)
      this.pushReceiver = undefined
    }
    this.unsubscribe()
    if (this.locationsPromise) {
      this.getLocations()
        .then((locations) =>
          locations.forEach((location) => location.disconnect()),
        )
        .catch((e) => {
          logError(e)
        })
    }

    if (!preserveRestClient) {
      this.restClient.close()
      clearTimeouts()
    }
  }
}
