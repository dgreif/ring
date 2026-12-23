import { afterEach, describe, expect, it, vi } from 'vitest'
import { Camera } from '../camera.ts'
import * as util from 'ring-client-api/util'
import {
  emptyConfig,
  getCharacteristic,
  hap,
  initAccessory,
  mockRingCamera,
  expectSet,
} from './harness.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Camera', () => {
  it('light + siren Ring ↔ Homebridge without exercising RTP', async () => {
    const device = mockRingCamera(),
      { platformAccessory } = initAccessory(
        Camera,
        device,
        'Garage Cam',
        'camera-1',
        emptyConfig,
      ),
      light = getCharacteristic(
        platformAccessory,
        hap.Service.Lightbulb,
        hap.Characteristic.On,
      ),
      siren = getCharacteristic(
        platformAccessory,
        hap.Service.Switch,
        hap.Characteristic.On,
        'Siren',
      )

    expect(light.value).toBe(false)
    expect(siren.value).toBe(false)

    device.updateData({ led_status: 'on' })
    expect(light.value).toBe(true)

    device.updateData({ siren_status: { seconds_remaining: 30 } })
    expect(siren.value).toBe(true)

    await expectSet(light, false, device.setLight, false)

    await expectSet(siren, true, device.setSiren, true)
  })

  it('motion Observable updates MotionDetected', async () => {
    const device = mockRingCamera(),
      { platformAccessory, accessory } = initAccessory(
        Camera,
        device,
        'Garage Cam',
        'camera-2',
      ),
      motion = getCharacteristic(
        platformAccessory,
        hap.Service.MotionSensor,
        hap.Characteristic.MotionDetected,
      )
    expect(motion.value).toBe(false)

    // Avoid snapshot load hanging: patch cameraSource.loadSnapshot
    ;(accessory as any).cameraSource.loadSnapshot = vi.fn(() =>
      Promise.resolve(),
    )

    device.onMotionDetected.next(true)
    await vi.waitFor(() => expect(motion.value).toBe(true))
  })

  it('holds the light target for 30s so stale polls do not flip it back', async () => {
    vi.useFakeTimers()
    try {
      const device = mockRingCamera({ led_status: 'on' }),
        { platformAccessory } = initAccessory(
          Camera,
          device,
          'Garage Cam',
          'camera-3',
        ),
        light = getCharacteristic(
          platformAccessory,
          hap.Service.Lightbulb,
          hap.Characteristic.On,
        )

      await light.setValue(false)
      expect(device.setLight).toHaveBeenCalledWith(false)

      // Polled status still reports the old value before Ring catches up
      device.updateData({ led_status: 'on' })
      expect(light.value).toBe(false)

      await vi.advanceTimersByTimeAsync(29000)
      device.updateData({ led_status: 'on' })
      expect(light.value).toBe(false)

      await vi.advanceTimersByTimeAsync(1000)
      device.updateData({ led_status: 'on' })
      expect(light.value).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('restores the reported light state when the command fails', async () => {
    const device = mockRingCamera({ led_status: 'off' }),
      { platformAccessory } = initAccessory(
        Camera,
        device,
        'Garage Cam',
        'camera-rollback',
      ),
      light = getCharacteristic(
        platformAccessory,
        hap.Service.Lightbulb,
        hap.Characteristic.On,
      )

    vi.spyOn(util, 'logError').mockImplementation(() => {})
    device.setLight.mockRejectedValueOnce(new Error('Ring said no'))

    await light.setValue(true)
    await vi.waitFor(() => expect(light.value).toBe(false))
  })

  it('keeps the newer light target when an older command fails', async () => {
    vi.useFakeTimers()
    try {
      const device = mockRingCamera({ led_status: 'off' }),
        { platformAccessory } = initAccessory(
          Camera,
          device,
          'Garage Cam',
          'camera-overlapping-writes',
        ),
        light = getCharacteristic(
          platformAccessory,
          hap.Service.Lightbulb,
          hap.Characteristic.On,
        )
      let rejectFirst!: (error: Error) => void, secondSucceeded!: () => void
      const secondSuccess = new Promise<void>((resolve) => {
          secondSucceeded = resolve
        }),
        logError = vi.spyOn(util, 'logError').mockImplementation(() => {})
      device.setLight
        .mockImplementationOnce(
          () =>
            new Promise((_, reject) => {
              rejectFirst = reject
            }),
        )
        .mockImplementationOnce(() =>
          Promise.resolve(true).then(() => {
            secondSucceeded()
            return true
          }),
        )

      await light.setValue(true)
      await light.setValue(true)
      await secondSuccess
      const error = new Error('older request failed')
      rejectFirst(error)
      await vi.waitFor(() => expect(logError).toHaveBeenCalledWith(error))

      device.updateData({ led_status: 'off' })
      expect(light.value).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('GET returns the cached value and requests a fresh update', async () => {
    const device = mockRingCamera({ led_status: 'on' }),
      { platformAccessory } = initAccessory(
        Camera,
        device,
        'Garage Cam',
        'camera-4',
      ),
      light = getCharacteristic(
        platformAccessory,
        hap.Service.Lightbulb,
        hap.Characteristic.On,
      )

    expect(await light.handleGetRequest()).toBe(true)
    expect(device.requestUpdate).toHaveBeenCalledTimes(1)
  })

  it('cameraOverrides hide the siren on one camera and leave another', () => {
    const config = {
        hideCameraLight: true,
        cameraOverrides: [
          {
            deviceId: hap.uuid.generate('camera-a'),
            hideSirenSwitch: true,
            hideLight: false,
          },
        ],
      } as any,
      a = initAccessory(Camera, mockRingCamera(), 'Cam A', 'camera-a', config),
      b = initAccessory(Camera, mockRingCamera(), 'Cam B', 'camera-b', config)

    expect(
      a.platformAccessory.getServiceById(hap.Service.Switch, 'Siren'),
    ).toBeUndefined()
    expect(
      b.platformAccessory.getServiceById(hap.Service.Switch, 'Siren'),
    ).toBeDefined()
    // per-camera value beats the global flag in both directions
    expect(a.platformAccessory.getService(hap.Service.Lightbulb)).toBeDefined()
    expect(
      b.platformAccessory.getService(hap.Service.Lightbulb),
    ).toBeUndefined()
  })

  it('shows an offline camera as faulty only when showOfflineCameraFault is on', () => {
    const on = initAccessory(
        Camera,
        mockRingCamera({ alerts: { connection: 'offline' } }),
        'Cam On',
        'camera-fault-on',
        { showOfflineCameraFault: true } as any,
      ),
      off = initAccessory(
        Camera,
        mockRingCamera({ alerts: { connection: 'offline' } }),
        'Cam Off',
        'camera-fault-off',
      ),
      fault = (a: typeof on) =>
        a.platformAccessory
          .getService(hap.Service.MotionSensor)!
          .testCharacteristic(hap.Characteristic.StatusFault)

    expect(
      on.platformAccessory
        .getService(hap.Service.MotionSensor)!
        .getCharacteristic(hap.Characteristic.StatusFault).value,
    ).toBe(hap.Characteristic.StatusFault.GENERAL_FAULT)
    expect(fault(off)).toBe(false)
  })

  it('clears the fault when the camera comes back online', () => {
    const device = mockRingCamera({ alerts: { connection: 'offline' } }),
      { platformAccessory } = initAccessory(
        Camera,
        device,
        'Cam',
        'camera-fault-clear',
        { showOfflineCameraFault: true } as any,
      ),
      statusFault = platformAccessory
        .getService(hap.Service.MotionSensor)!
        .getCharacteristic(hap.Characteristic.StatusFault)

    device.updateData({ alerts: { connection: 'online' } })
    expect(statusFault.value).toBe(hap.Characteristic.StatusFault.NO_FAULT)
  })

  it('holds a requested siren value for 5s so a poll cannot flip it back', async () => {
    vi.useFakeTimers()
    try {
      const device = mockRingCamera(),
        { platformAccessory } = initAccessory(
          Camera,
          device,
          'Cam',
          'camera-siren-hold',
        ),
        siren = getCharacteristic(
          platformAccessory,
          hap.Service.Switch,
          hap.Characteristic.On,
          'Siren',
        )

      await siren.setValue(true)
      device.updateData({ siren_status: { seconds_remaining: 0 } })
      expect(siren.value).toBe(true)

      await vi.advanceTimersByTimeAsync(5000)
      device.updateData({ siren_status: { seconds_remaining: 0 } })
      expect(siren.value).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows the real siren state at once when the siren command fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const device = mockRingCamera(),
      { platformAccessory } = initAccessory(
        Camera,
        device,
        'Cam',
        'camera-siren-fail',
      ),
      siren = getCharacteristic(
        platformAccessory,
        hap.Service.Switch,
        hap.Characteristic.On,
        'Siren',
      )
    device.setSiren.mockRejectedValueOnce(new Error('Ring said no'))

    await siren.setValue(true)
    await vi.waitFor(() => expect(siren.value).toBe(false))
  })
})
