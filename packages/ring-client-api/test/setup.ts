import { vi } from 'vitest'

// Push notifications need real FCM credentials; tests drive
// processPushNotification directly instead
vi.mock('@eneris/push-receiver', () => {
  class MockPushReceiver {
    static instances: MockPushReceiver[] = []
    credentialsChanged?: (event: {
      newCredentials: { fcm: { token: string } }
    }) => void

    constructor() {
      MockPushReceiver.instances.push(this)
    }

    on() {
      return this
    }
    onCredentialsChanged(callback: MockPushReceiver['credentialsChanged']) {
      this.credentialsChanged = callback
      return this
    }
    onNotification() {
      return this
    }
    connect() {
      return Promise.resolve()
    }
    registerIfNeeded() {
      return Promise.resolve()
    }
    destroy() {}
    whenReady = Promise.resolve()

    emitToken(token: string) {
      this.credentialsChanged?.({
        newCredentials: { fcm: { token } },
      })
    }
  }

  return { PushReceiver: MockPushReceiver }
})
