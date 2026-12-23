import { describe, expect, it, vi } from 'vitest'
import { BehaviorSubject } from 'rxjs'
import type { PlatformAccessory } from 'homebridge'
import { useLogger } from 'ring-client-api/util'
import { BaseDataAccessory } from '../base-data-accessory.ts'
import type { RingPlatformConfig } from '../config.ts'
import { createPlatformAccessory, emptyConfig, hap } from './harness.ts'

class Data extends BaseDataAccessory<any> {
  readonly device: any
  readonly accessory: PlatformAccessory
  readonly config: RingPlatformConfig = emptyConfig
  constructor(
    accessory: PlatformAccessory,
    device: any,
    setValue: (v: any) => any,
  ) {
    super()
    this.accessory = accessory
    this.device = device
    this.getService(hap.Service.AccessoryInformation)
    this.registerCharacteristic({
      characteristicType: hap.Characteristic.On,
      serviceType: hap.Service.Switch,
      getValue: (data) => data.on,
      setValue,
    })
  }
}

describe('BaseDataAccessory command failures', () => {
  it('names the device and characteristic when a command fails', async () => {
    const errors: unknown[] = []
    useLogger({ logInfo: () => {}, logError: (m: any) => errors.push(m) })
    const failure = new Error('hub offline'),
      device = {
        name: 'Lamp',
        data: { on: false },
        onData: new BehaviorSubject({ on: false }),
      },
      platformAccessory = createPlatformAccessory('Lamp', 'data-1')
    new Data(
      platformAccessory,
      device,
      vi.fn(() => Promise.reject(failure)),
    ).initBase()

    platformAccessory
      .getService(hap.Service.Switch)!
      .getCharacteristic(hap.Characteristic.On)
      .setValue(true)

    await vi.waitFor(() => expect(errors).toHaveLength(2))
    expect(errors[0]).toBe('Could not change Lamp On: hub offline')
    expect(errors[1]).toBe(failure)
  })
})
