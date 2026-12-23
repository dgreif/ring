import { describe, expect, it, vi } from 'vitest'
import { BehaviorSubject, defer, of, Subject } from 'rxjs'
import type { PlatformAccessory } from 'homebridge'
import { useLogger } from 'ring-client-api/util'
import { BaseAccessory } from '../base-accessory.ts'
import { BaseDataAccessory } from '../base-data-accessory.ts'
import type { RingPlatformConfig } from '../config.ts'
import { createPlatformAccessory, emptyConfig, hap } from './harness.ts'

function captureLogs() {
  const errors: unknown[] = []
  useLogger({
    logInfo: () => {},
    logError: (m: any) => errors.push(m),
  })
  return { errors }
}

describe('BaseAccessory when a value source fails', () => {
  class TestAccessory extends BaseAccessory<{ name: string }> {
    readonly device = { name: 'Test Device' }
    readonly config: RingPlatformConfig = emptyConfig
    readonly onValue = new Subject<boolean>()
    subscriptions = 0
    readonly accessory: PlatformAccessory

    constructor(accessory: PlatformAccessory) {
      super()
      this.accessory = accessory
      this.getService(hap.Service.AccessoryInformation)
      this.registerObservableCharacteristic({
        characteristicType: hap.Characteristic.On,
        serviceType: hap.Service.Switch,
        // the first subscription follows onValue; a re-subscription after an error reports false
        onValue: defer(() => (this.subscriptions++ ? of(false) : this.onValue)),
      })
    }
  }

  it('logs, pauses and recovers instead of crashing or freezing', async () => {
    vi.useFakeTimers()
    try {
      const { errors } = captureLogs(),
        platformAccessory = createPlatformAccessory('Test', 'base-err'),
        accessory = new TestAccessory(platformAccessory)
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
})

describe('BaseDataAccessory when getValue throws', () => {
  class Data extends BaseDataAccessory<any> {
    readonly device: any
    readonly accessory: PlatformAccessory
    readonly config: RingPlatformConfig = emptyConfig
    constructor(
      accessory: PlatformAccessory,
      device: any,
      getValue: (data: any) => any,
    ) {
      super()
      this.accessory = accessory
      this.device = device
      this.getService(hap.Service.AccessoryInformation)
      this.registerCharacteristic({
        characteristicType: hap.Characteristic.On,
        serviceType: hap.Service.Switch,
        getValue,
      })
    }
  }

  function setup(getValue: (data: any) => any) {
    const device = {
        name: 'Lamp',
        data: { on: false },
        onData: new BehaviorSubject<any>({ on: false }),
      },
      platformAccessory = createPlatformAccessory('Lamp', 'data-1'),
      accessory = new Data(platformAccessory, device, getValue)
    accessory.initBase()
    return {
      device,
      on: platformAccessory
        .getService(hap.Service.Switch)!
        .getCharacteristic(hap.Characteristic.On),
    }
  }

  it('logs one line, keeps the last value, and follows later good values', () => {
    const { errors } = captureLogs(),
      { device, on } = setup((data) => {
        if (data.explode) {
          throw new Error('cannot read')
        }
        return data.on
      })

    device.onData.next({ on: true })
    expect(on.value).toBe(true)

    expect(() => device.onData.next({ on: true, explode: true })).not.toThrow()
    expect(errors).toEqual(['Could not update Lamp On: cannot read'])
    expect(on.value).toBe(true)

    // the characteristic must keep following later good values
    device.onData.next({ on: false })
    expect(on.value).toBe(false)
    device.onData.next({ on: true })
    expect(on.value).toBe(true)
  })

  it('skips undefined values and keeps the last one', () => {
    const { on, device } = setup((data) => data.on)

    device.onData.next({ on: true })
    device.onData.next({})
    expect(on.value).toBe(true)
  })
})
