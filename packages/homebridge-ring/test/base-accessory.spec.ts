import { describe, expect, it, vi } from 'vitest'
import { defer, of, Subject } from 'rxjs'
import { useLogger } from 'ring-client-api/util'
import type { PlatformAccessory } from 'homebridge'
import { BaseAccessory } from '../base-accessory.ts'
import type { RingPlatformConfig } from '../config.ts'
import { createPlatformAccessory, emptyConfig, hap } from './harness.ts'

class TestAccessory extends BaseAccessory<{ name: string }> {
  readonly device = { name: 'Test Device' }
  readonly config: RingPlatformConfig = emptyConfig
  readonly onValue = new Subject<boolean>()
  subscriptions = 0
  readonly accessory: PlatformAccessory

  constructor(
    accessory: PlatformAccessory,
    setValue: (value: boolean) => unknown,
  ) {
    super()
    this.accessory = accessory
    this.getService(hap.Service.AccessoryInformation)
    this.registerObservableCharacteristic({
      characteristicType: hap.Characteristic.On,
      serviceType: hap.Service.Switch,
      // the first subscription follows onValue; a re-subscription after an error reports false
      onValue: defer(() => (this.subscriptions++ ? of(false) : this.onValue)),
      setValue,
    })
  }
}

describe('BaseAccessory', () => {
  it('prunes cached services that are no longer registered, except camera streams', () => {
    const platformAccessory = createPlatformAccessory('Test', 'base-1')
    platformAccessory.addService(hap.Service.Lightbulb, 'Old Light')
    platformAccessory.addService(
      new hap.Service.CameraRTPStreamManagement('Stream', 'stream-0'),
    )

    new TestAccessory(platformAccessory, vi.fn()).initBase()

    expect(platformAccessory.getService(hap.Service.Lightbulb)).toBeUndefined()
    expect(platformAccessory.getService(hap.Service.Switch)).toBeDefined()
    expect(
      platformAccessory.getService(hap.Service.AccessoryInformation),
    ).toBeDefined()
    expect(
      platformAccessory.getService(hap.Service.CameraRTPStreamManagement),
    ).toBeDefined()
  })

  it('acks SET immediately and swallows async Ring failures', async () => {
    const platformAccessory = createPlatformAccessory('Test', 'base-2'),
      setValue = vi.fn(() => Promise.reject(new Error('Ring API down'))),
      accessory = new TestAccessory(platformAccessory, setValue)
    accessory.initBase()

    const on = platformAccessory
      .getService(hap.Service.Switch)!
      .getCharacteristic(hap.Characteristic.On)

    // A rejected setValue must be logged, not surface as an unhandled rejection
    expect(() => on.setValue(true)).not.toThrow()
    await vi.waitFor(() => expect(setValue).toHaveBeenCalledWith(true))

    accessory.onValue.next(false)
    expect(on.value).toBe(false)
  })
})

describe('BaseAccessory error handling and logs', () => {
  function captureLogs() {
    const infos: string[] = [],
      errors: unknown[] = []
    useLogger({
      logInfo: (...m: any[]) => infos.push(m.join(' ')),
      logError: (m: any) => errors.push(m),
    })
    return { infos, errors }
  }

  it('logs, pauses and recovers instead of crashing or freezing when a value source fails', async () => {
    vi.useFakeTimers()
    try {
      const { errors } = captureLogs(),
        platformAccessory = createPlatformAccessory('Test', 'base-err'),
        accessory = new TestAccessory(platformAccessory, vi.fn())
      accessory.initBase()
      const on = platformAccessory
        .getService(hap.Service.Switch)!
        .getCharacteristic(hap.Characteristic.On)

      accessory.onValue.next(true)
      expect(on.value).toBe(true)
      expect(() =>
        accessory.onValue.error(new Error('bad value')),
      ).not.toThrow()
      expect(errors).toEqual(['Could not update Test Device On: bad value'])
      expect(on.value).toBe(true)

      // after the pause the source is subscribed again and updates continue
      await vi.advanceTimersByTimeAsync(30_000)
      expect(accessory.subscriptions).toBe(2)
      expect(on.value).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('names the device and characteristic when a command fails, then logs the raw error', async () => {
    const { errors } = captureLogs(),
      failure = new Error('Ring API down'),
      platformAccessory = createPlatformAccessory('Test', 'base-cmd'),
      accessory = new TestAccessory(
        platformAccessory,
        vi.fn(() => Promise.reject(failure)),
      )
    accessory.initBase()

    platformAccessory
      .getService(hap.Service.Switch)!
      .getCharacteristic(hap.Characteristic.On)
      .setValue(true)

    await vi.waitFor(() => expect(errors).toHaveLength(2))
    expect(errors[0]).toBe('Could not change Test Device On: Ring API down')
    expect(errors[1]).toBe(failure)
  })

  it('keeps the device name when pruning an unused service', () => {
    const { infos } = captureLogs(),
      platformAccessory = createPlatformAccessory('Test', 'base-prune')
    platformAccessory.addService(hap.Service.Lightbulb, 'Old Light')
    new TestAccessory(platformAccessory, vi.fn()).initBase()

    expect(infos).toContainEqual(
      expect.stringMatching(/Pruning unused service .* from Test Device/),
    )
  })
})
