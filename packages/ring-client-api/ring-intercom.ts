import type { IntercomHandsetData, PushNotification } from './ring-types.ts'
import { PushNotificationAction } from './ring-types.ts'
import type { RingRestClient } from './rest-client.ts'
import { clientApi, commandsApi } from './rest-client.ts'
import { BehaviorSubject, Subject } from 'rxjs'
import { distinctUntilChanged, map } from 'rxjs/operators'
import { getBatteryLevel } from './ring-camera.ts'
import { logError } from './util.ts'

export class RingIntercom {
  id
  deviceType
  onData
  onRequestUpdate = new Subject()
  onBatteryLevel
  onDing = new Subject<void>()
  onUnlocked = new Subject<void>()
  private initialData
  private restClient
  private dingEventsEnabled
  private dingEventsRequest: Promise<unknown> = Promise.resolve()

  constructor(initialData: IntercomHandsetData, restClient: RingRestClient) {
    this.initialData = initialData
    this.restClient = restClient
    this.id = initialData.id
    this.deviceType = initialData.kind
    this.dingEventsEnabled = initialData.subscribed
    this.onData = new BehaviorSubject<IntercomHandsetData>(this.initialData)

    this.onBatteryLevel = this.onData.pipe(
      map((data) => getBatteryLevel(data)),
      distinctUntilChanged(),
    )

    if (!initialData.subscribed) {
      this.subscribeToDingEvents().catch((e) => {
        logError(
          'Failed to subscribe ' + initialData.description + ' to ding events',
        )
        logError(e)
      })
    }
  }

  updateData(update: IntercomHandsetData) {
    this.onData.next(update)
  }

  requestUpdate() {
    this.onRequestUpdate.next(null)
  }

  get data() {
    return this.onData.getValue()
  }

  get name() {
    return this.data.description
  }

  get isOffline() {
    return this.data.alerts.connection === 'offline'
  }

  get batteryLevel() {
    return getBatteryLevel(this.data)
  }

  get shouldSubscribeToDingEvents() {
    return this.dingEventsEnabled
  }

  unlock(signal?: AbortSignal) {
    return this.restClient.request<unknown>({
      method: 'PUT',
      url: commandsApi(`devices/${this.id}/device_rpc`),
      signal,
      // A transport failure or gateway timeout can follow an accepted unlock.
      retryOnUncertainOutcome: !signal,
      json: {
        command_name: 'device_rpc',
        request: {
          jsonrpc: '2.0',
          method: 'unlock_door',
          params: {
            door_id: 0,
            user_id: 0,
          },
        },
      },
    })
  }

  private doorbotUrl(path = '') {
    return clientApi(`doorbots/${this.id}/${path}`)
  }

  private setDingEventsEnabled(enabled: boolean) {
    this.dingEventsEnabled = enabled
    const request = this.dingEventsRequest.then(() =>
      this.restClient.request({
        method: 'POST',
        url: this.doorbotUrl(enabled ? 'subscribe' : 'unsubscribe'),
      }),
    )
    this.dingEventsRequest = request.catch(() => {})
    return request
  }

  subscribeToDingEvents() {
    return this.setDingEventsEnabled(true)
  }

  unsubscribeFromDingEvents() {
    return this.setDingEventsEnabled(false)
  }

  processPushNotification(notification: PushNotification) {
    if (
      'android_config' in notification &&
      notification.android_config.category ===
        PushNotificationAction.IntercomDing
    ) {
      this.onDing.next()
    } else if (
      'gcmData' in notification.data &&
      notification.data.gcmData.action === PushNotificationAction.IntercomUnlock
    ) {
      this.onUnlocked.next()
    }
  }
}
