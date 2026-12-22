import { BaseDeviceAccessory } from './base-device-accessory.ts'
import type { RingDevice } from 'ring-client-api'
import { hap } from './hap.ts'
import type { RingPlatformConfig } from './config.ts'
import { distinctUntilChanged, filter, map } from 'rxjs/operators'
import type { PlatformAccessory } from 'homebridge'
import { clampToProps } from './util.ts'

export class TemperatureSensor extends BaseDeviceAccessory {
  public readonly device
  public readonly accessory
  public readonly config

  constructor(
    device: RingDevice,
    accessory: PlatformAccessory,
    config: RingPlatformConfig,
  ) {
    super()

    this.device = device
    this.accessory = accessory
    this.config = config

    const {
      Characteristic: { CurrentTemperature },
      Service: { TemperatureSensor: TempSensorService },
    } = hap

    this.registerObservableCharacteristic({
      characteristicType: CurrentTemperature,
      serviceType: TempSensorService,
      onValue: device.onData.pipe(
        map((data) => data.celsius),
        // no reading yet: keep showing the last one
        filter((celsius): celsius is number => typeof celsius === 'number'),
        map((celsius) =>
          clampToProps(
            this.getService(TempSensorService).getCharacteristic(
              CurrentTemperature,
            ).props,
            celsius,
          ),
        ),
        distinctUntilChanged(),
      ),
    })

    this.initSensorService(TempSensorService)
  }
}
