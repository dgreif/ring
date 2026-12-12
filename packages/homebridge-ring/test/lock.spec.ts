import { afterEach, describe, expect, it, vi } from 'vitest'
import { Lock } from '../lock.ts'
import * as util from 'ring-client-api/util'
import {
  getCharacteristic,
  hap,
  initAccessory,
  createRingDevice,
  pushUpdate,
  expectSet,
} from './harness.ts'
import { RingDeviceCategory } from 'ring-client-api'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Lock', () => {
  it('locked state + SET → sendCommand', async () => {
    const device = createRingDevice({
        name: 'Front Lock',
        zid: 'zid-lock',
        deviceType: 'lock',
        categoryId: RingDeviceCategory.Locks,
        batteryStatus: 'ok',
        tamperStatus: 'ok',
        locked: 'locked',
        manufacturerName: 'Ring',
      }),
      { platformAccessory } = initAccessory(
        Lock,
        device,
        'Front Lock',
        'lock-1',
      ),
      current = getCharacteristic(
        platformAccessory,
        hap.Service.LockMechanism,
        hap.Characteristic.LockCurrentState,
      ),
      target = getCharacteristic(
        platformAccessory,
        hap.Service.LockMechanism,
        hap.Characteristic.LockTargetState,
      )

    expect(current.value).toBe(hap.Characteristic.LockCurrentState.SECURED)

    pushUpdate(device, { locked: 'unlocked' })
    expect(current.value).toBe(hap.Characteristic.LockCurrentState.UNSECURED)

    await expectSet(
      target,
      hap.Characteristic.LockTargetState.SECURED,
      device.sendCommand,
      'lock.lock',
    )
  })

  it('restores the reported target after a rejected command and unchanged update', async () => {
    const device = createRingDevice({
        name: 'Front Lock',
        zid: 'zid-lock',
        deviceType: 'lock',
        categoryId: RingDeviceCategory.Locks,
        locked: 'unlocked',
      }),
      { platformAccessory } = initAccessory(
        Lock,
        device,
        'Front Lock',
        'lock-rollback',
      ),
      target = getCharacteristic(
        platformAccessory,
        hap.Service.LockMechanism,
        hap.Characteristic.LockTargetState,
      ),
      error = new Error('Ring said no'),
      logError = vi.spyOn(util, 'logError').mockImplementation(() => {})
    device.sendCommand.mockRejectedValueOnce(error)

    await target.setValue(hap.Characteristic.LockTargetState.SECURED)
    await vi.waitFor(() => expect(logError).toHaveBeenCalledWith(error))

    pushUpdate(device, { locked: 'unlocked' })
    expect(target.value).toBe(hap.Characteristic.LockTargetState.UNSECURED)
  })

  it('does not clear a newer target when an earlier command fails', async () => {
    const device = createRingDevice({
        name: 'Front Lock',
        zid: 'zid-lock',
        deviceType: 'lock',
        categoryId: RingDeviceCategory.Locks,
        locked: 'unlocked',
      }),
      { platformAccessory } = initAccessory(
        Lock,
        device,
        'Front Lock',
        'lock-newer-target',
      ),
      target = getCharacteristic(
        platformAccessory,
        hap.Service.LockMechanism,
        hap.Characteristic.LockTargetState,
      )
    let rejectFirst!: (error: Error) => void, resolveSecond!: () => void

    const logError = vi.spyOn(util, 'logError').mockImplementation(() => {})
    device.sendCommand
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirst = reject
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = () => resolve(undefined)
          }),
      )

    await target.setValue(hap.Characteristic.LockTargetState.SECURED)
    await target.setValue(hap.Characteristic.LockTargetState.SECURED)
    await vi.waitFor(() => expect(device.sendCommand).toHaveBeenCalledTimes(2))

    resolveSecond()
    const error = new Error('older request failed')
    rejectFirst(error)
    await vi.waitFor(() => expect(logError).toHaveBeenCalledWith(error))

    pushUpdate(device, { locked: 'unlocked' })
    expect(target.value).toBe(hap.Characteristic.LockTargetState.SECURED)
  })
})
