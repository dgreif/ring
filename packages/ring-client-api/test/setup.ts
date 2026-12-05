import { vi } from 'vitest'

// Push notifications need real FCM credentials; tests drive
// processPushNotification directly instead
vi.mock('@eneris/push-receiver', () => ({
  PushReceiver: class {
    // every receiver created, so tests can check they get destroyed
    static instances: { destroy: ReturnType<typeof vi.fn> }[] = []
    constructor() {
      ;(this.constructor as any).instances.push(this)
    }
    destroy = vi.fn()
    on() {
      return this
    }
    onCredentialsChanged() {
      return this
    }
    onNotification() {
      return this
    }
    connect() {
      return Promise.resolve()
    }
    whenReady = Promise.resolve()
  },
}))
