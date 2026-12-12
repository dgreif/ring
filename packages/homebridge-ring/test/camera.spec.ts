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
    const loadSnapshot = vi.fn(() => Promise.resolve())
    Object.defineProperty(accessory, 'cameraSource', {
      value: { loadSnapshot },
    })

    device.onMotionDetected.next(true)
    await vi.waitFor(() => expect(motion.value).toBe(true))
    expect(loadSnapshot).toHaveBeenCalledTimes(1)
  })

  it('sends camera events without loading snapshots when rich notifications are disabled', async () => {
    const device = Object.assign(mockRingCamera(), {
        isDoorbot: true,
        latestNotificationSnapshotUuid: 'snapshot-uuid',
      }),
      { platformAccessory, accessory } = initAccessory(
        Camera,
        device,
        'Front Door',
        'camera-no-rich-notifications',
        { ...emptyConfig, enableRichNotifications: false },
      ),
      motion = getCharacteristic(
        platformAccessory,
        hap.Service.MotionSensor,
        hap.Characteristic.MotionDetected,
      ),
      loadSnapshot = vi.fn(() => Promise.resolve())

    Object.defineProperty(accessory, 'cameraSource', {
      value: { loadSnapshot },
    })

    device.onMotionDetected.next(true)
    await vi.waitFor(() => expect(motion.value).toBe(true))

    const doorbell = getCharacteristic(
      platformAccessory,
      hap.Service.Doorbell,
      hap.Characteristic.ProgrammableSwitchEvent,
    )
    device.onDoorbellPressed.next(null)
    await vi.waitFor(() =>
      expect(doorbell.value).toBe(
        hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS,
      ),
    )

    expect(loadSnapshot).not.toHaveBeenCalled()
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
})
