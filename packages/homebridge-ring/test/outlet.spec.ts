import { describe, expect, it, vi } from 'vitest'
import { Outlet } from '../outlet.ts'
import {
  getCharacteristic,
  hap,
  initAccessory,
  createRingDevice,
  expectSet,
} from './harness.ts'
import { RingDeviceCategory, RingDeviceType } from 'ring-client-api'

describe('Outlet', () => {
  it('On SET → setInfo', async () => {
    const device = createRingDevice({
        name: 'Lamp Outlet',
        zid: 'zid-outlet',
        deviceType: RingDeviceType.Switch,
        categoryId: RingDeviceCategory.Outlets,
        batteryStatus: 'none',
        tamperStatus: 'ok',
        on: false,
        manufacturerName: 'Ring',
      }),
      { platformAccessory } = initAccessory(
        Outlet,
        device,
        'Lamp Outlet',
        'outlet-1',
      ),
      on = getCharacteristic(
        platformAccessory,
        hap.Service.Outlet,
        hap.Characteristic.On,
      )

    await expectSet(on, true, device.setInfo, {
      device: { v1: { on: true } },
    })
  })

  it('puts the tile back to the reported value when the command fails', async () => {
    const device = createRingDevice({
        name: 'Lamp Outlet',
        zid: 'zid-outlet',
        deviceType: RingDeviceType.Switch,
        categoryId: RingDeviceCategory.Outlets,
        batteryStatus: 'none',
        tamperStatus: 'ok',
        on: false,
        manufacturerName: 'Ring',
      }),
      { platformAccessory } = initAccessory(
        Outlet,
        device,
        'Lamp Outlet',
        'outlet-1',
      ),
      on = getCharacteristic(
        platformAccessory,
        hap.Service.Outlet,
        hap.Characteristic.On,
      )
    vi.spyOn(console, 'error').mockImplementation(() => {})
    device.setInfo.mockRejectedValueOnce(new Error('Ring said no'))

    await on.setValue(true)
    await vi.waitFor(() => expect(on.value).toBe(false))
  })
})
