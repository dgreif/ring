import { describe, expect, it } from 'vitest'
import { TemperatureSensor } from '../temperature-sensor.ts'
import {
  emptyConfig,
  getCharacteristic,
  hap,
  initAccessory,
  createRingDevice,
  pushUpdate,
} from './harness.ts'
import { RingDeviceType } from 'ring-client-api'

describe('TemperatureSensor', () => {
  it('celsius → CurrentTemperature', () => {
    const tempDevice = createRingDevice({
        name: 'Temp',
        zid: 'zid-temp',
        deviceType: RingDeviceType.TemperatureSensor,
        batteryStatus: 'ok',
        tamperStatus: 'ok',
        celsius: 20,
        manufacturerName: 'Ring',
      }),
      { platformAccessory: tempAcc } = initAccessory(
        TemperatureSensor,
        tempDevice,
        'Temp',
        'temp-1',
        emptyConfig,
      ),
      temp = getCharacteristic(
        tempAcc,
        hap.Service.TemperatureSensor,
        hap.Characteristic.CurrentTemperature,
      )
    expect(temp.value).toBe(20)
    pushUpdate(tempDevice, { celsius: 22.5 })
    expect(temp.value).toBe(22.5)
  })

  it('clamps readings to the HomeKit range and ignores a missing reading', () => {
    const device = createRingDevice({
        name: 'Temp',
        zid: 'zid-temp-2',
        deviceType: RingDeviceType.TemperatureSensor,
        celsius: 20,
      }),
      { platformAccessory } = initAccessory(
        TemperatureSensor,
        device,
        'Temp',
        'temp-2',
        emptyConfig,
      ),
      temp = getCharacteristic(
        platformAccessory,
        hap.Service.TemperatureSensor,
        hap.Characteristic.CurrentTemperature,
      )

    pushUpdate(device, { celsius: -300 })
    expect(temp.value).toBe(-270)
    pushUpdate(device, { celsius: 150 })
    expect(temp.value).toBe(100)
    pushUpdate(device, { celsius: undefined })
    expect(temp.value).toBe(100)
  })
})
