import { describe, expect, it, vi } from 'vitest'
import { BehaviorSubject } from 'rxjs'
import type { PlatformAccessory } from 'homebridge'
import { useLogger } from 'ring-client-api/util'
import { BaseDataAccessory } from '../base-data-accessory.ts'
import { CameraSource } from '../camera-source.ts'
import type { RingPlatformConfig } from '../config.ts'
import { createPlatformAccessory, emptyConfig, hap } from './harness.ts'

function captureLogs() {
  const infos: string[] = [],
    errors: unknown[] = []
  useLogger({
    logInfo: (...m: any[]) => infos.push(m.join(' ')),
    logError: (m: any) => errors.push(m),
  })
  return { infos, errors }
}

describe('BaseDataAccessory', () => {
  class Data extends BaseDataAccessory<any> {
    readonly device: any
    readonly accessory: PlatformAccessory
    readonly config: RingPlatformConfig = emptyConfig
    constructor(
      accessory: PlatformAccessory,
      device: any,
      getValue: (data: any) => any,
      setValue?: (v: any) => any,
    ) {
      super()
      this.accessory = accessory
      this.device = device
      this.getService(hap.Service.AccessoryInformation)
      this.registerCharacteristic({
        characteristicType: hap.Characteristic.On,
        serviceType: hap.Service.Switch,
        getValue,
        setValue,
      })
    }
  }

  function setup(getValue: (data: any) => any, setValue?: (v: any) => any) {
    const device = {
        name: 'Lamp',
        data: { on: false },
        onData: new BehaviorSubject({ on: false }),
      },
      platformAccessory = createPlatformAccessory('Lamp', 'data-1'),
      accessory = new Data(platformAccessory, device, getValue, setValue)
    accessory.initBase()
    return {
      device,
      on: platformAccessory
        .getService(hap.Service.Switch)!
        .getCharacteristic(hap.Characteristic.On),
    }
  }

  it('logs one line and keeps the last value when getValue throws', () => {
    const { errors } = captureLogs(),
      { device, on } = setup((data) => {
        if ((data as any).explode) {
          throw new Error('cannot read')
        }
        return data.on
      })

    device.onData.next({ on: true })
    expect(on.value).toBe(true)

    expect(() =>
      device.onData.next({ on: true, explode: true } as any),
    ).not.toThrow()
    expect(errors).toEqual(['Could not update Lamp On: cannot read'])
    expect(on.value).toBe(true)

    // the characteristic must keep following later good values
    device.onData.next({ on: false })
    expect(on.value).toBe(false)
  })

  it('names the device and characteristic when a command fails', async () => {
    const { errors } = captureLogs(),
      failure = new Error('hub offline'),
      { on } = setup(
        (data) => data.on,
        () => Promise.reject(failure),
      )

    on.setValue(true)
    await vi.waitFor(() => expect(errors).toHaveLength(2))
    expect(errors[0]).toBe('Could not change Lamp On: hub offline')
    expect(errors[1]).toBe(failure)
  })
})

describe('CameraSource snapshot logging', () => {
  it('logs only when snapshots change between failing and working', async () => {
    const { infos } = captureLogs(),
      getSnapshot = vi.fn<(...args: any[]) => Promise<Buffer>>(),
      camera: any = {
        name: 'Garage Cam',
        snapshotLifeTime: 1000,
        getSnapshot,
      },
      source = new CameraSource(camera)

    getSnapshot.mockRejectedValue(new Error('Snapshot failed'))
    await source.loadSnapshot()
    await source.loadSnapshot()
    expect(infos).toEqual([
      'Snapshots for Garage Cam are failing: Snapshot failed',
    ])

    getSnapshot.mockResolvedValue(Buffer.from('x'))
    await source.loadSnapshot()
    await source.loadSnapshot()
    expect(infos).toEqual([
      'Snapshots for Garage Cam are failing: Snapshot failed',
      'Snapshots for Garage Cam are working again',
    ])
  })

  it('copes with a failure that has no message string', async () => {
    const { infos } = captureLogs(),
      camera: any = {
        name: 'Garage Cam',
        snapshotLifeTime: 1000,
        getSnapshot: () => Promise.reject(undefined),
      },
      source = new CameraSource(camera)

    await expect(source.loadSnapshot()).resolves.toBeUndefined()
    expect(infos).toHaveLength(1)
  })
})
