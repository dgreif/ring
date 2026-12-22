import { hap } from './hap.ts'
import type { RingPlatformConfig } from './config.ts'
import { getUsableSnapshotUuid, type RingCamera } from 'ring-client-api'
import { BaseDataAccessory } from './base-data-accessory.ts'
import { filter, map, switchMap, throttleTime } from 'rxjs/operators'
import { CameraSource } from './camera-source.ts'
import type { PlatformAccessory } from 'homebridge'
import { TargetValueTimer } from './target-value-timer.ts'
import { delay, logError, logInfo } from 'ring-client-api/util'
import { firstValueFrom } from 'rxjs'

export class Camera extends BaseDataAccessory<RingCamera> {
  private inHomeDoorbellStatus: boolean | undefined
  private cameraSource

  public readonly device
  public readonly accessory
  public readonly config

  constructor(
    device: RingCamera,
    accessory: PlatformAccessory,
    config: RingPlatformConfig,
  ) {
    super()

    this.device = device
    this.accessory = accessory
    this.config = config
    this.cameraSource = new CameraSource(this.device)

    if (!hap.CameraController) {
      const error =
        'HAP CameraController not found.  Please make sure you are on homebridge version 1.0.0 or newer'
      logError(error)
      throw new Error(error)
    }

    const { Characteristic, Service } = hap,
      { ChargingState, StatusLowBattery } = Characteristic,
      override = config.cameraOverrides?.find(
        (o) =>
          o.deviceId === accessory.UUID || o.deviceId === String(device.id),
      ),
      hideMotionSensor =
        override?.hideMotionSensor ?? config.hideCameraMotionSensor,
      hideDoorbellSwitch =
        override?.hideDoorbellSwitch ?? config.hideDoorbellSwitch,
      hideLight = override?.hideLight ?? config.hideCameraLight,
      hideSirenSwitch =
        override?.hideSirenSwitch ?? config.hideCameraSirenSwitch,
      hideInHomeDoorbellSwitch =
        override?.hideInHomeDoorbellSwitch ?? config.hideInHomeDoorbellSwitch

    accessory.configureController(this.cameraSource.controller)

    this.registerCharacteristic({
      characteristicType: Characteristic.Mute,
      serviceType: Service.Microphone,
      getValue: () => false,
    })

    this.registerCharacteristic({
      characteristicType: Characteristic.Mute,
      serviceType: Service.Speaker,
      getValue: () => false,
    })

    if (!hideMotionSensor) {
      this.registerObservableCharacteristic({
        characteristicType: Characteristic.MotionDetected,
        serviceType: Service.MotionSensor,
        onValue: device.onMotionDetected.pipe(
          switchMap((motion) => {
            if (!motion) {
              return Promise.resolve(false)
            }

            return this.loadSnapshotForEvent('Detected Motion', true)
          }),
        ),
      })
    }

    if (!hideMotionSensor && config.showOfflineCameraFault) {
      this.registerObservableCharacteristic({
        characteristicType: Characteristic.StatusFault,
        serviceType: Service.MotionSensor,
        onValue: device.onData.pipe(
          map(() =>
            device.isOffline
              ? Characteristic.StatusFault.GENERAL_FAULT
              : Characteristic.StatusFault.NO_FAULT,
          ),
        ),
      })
    }

    if (device.isDoorbot) {
      this.registerObservableCharacteristic({
        characteristicType: Characteristic.ProgrammableSwitchEvent,
        serviceType: Service.Doorbell,
        onValue: device.onDoorbellPressed.pipe(
          throttleTime(15000),
          switchMap(() => {
            return this.loadSnapshotForEvent(
              'Doorbell Pressed',
              Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS,
            )
          }),
        ),
      })

      if (!hideDoorbellSwitch) {
        this.registerObservableCharacteristic({
          characteristicType: Characteristic.ProgrammableSwitchEvent,
          serviceType: Service.StatelessProgrammableSwitch,
          onValue: device.onDoorbellPressed.pipe(
            map(() => Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS),
          ),
        })

        // Hide long and double press events by setting max value
        this.getService(Service.StatelessProgrammableSwitch)
          .getCharacteristic(Characteristic.ProgrammableSwitchEvent)
          .setProps({
            maxValue: Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS,
          })
      }
    }

    if (device.hasLight && !hideLight) {
      const lightTargetTimer = new TargetValueTimer<boolean>()
      let lightTargetRequestId = 0
      this.registerCharacteristic({
        characteristicType: Characteristic.On,
        serviceType: Service.Lightbulb,
        getValue: (data) => {
          const value = lightTargetTimer.hasTarget()
            ? lightTargetTimer.getTarget()
            : data.led_status === 'on'

          return value
        },
        setValue: (value: boolean) => {
          const requestId = ++lightTargetRequestId
          // Allow 30 seconds for the light value to update in our status updates from Ring
          lightTargetTimer.setTarget(value, 30000)
          return device.setLight(value).catch((e) => {
            if (requestId === lightTargetRequestId) {
              lightTargetTimer.reset()
            }
            throw e
          })
        },
        requestUpdate: () => device.requestUpdate(),
      })
    }

    if (device.hasSiren && !hideSirenSwitch) {
      // Hold the requested value for a few seconds so a status poll that lands
      // while the command is still in flight cannot flip the switch back.
      const sirenTargetTimer = new TargetValueTimer<boolean>()
      this.registerCharacteristic({
        characteristicType: Characteristic.On,
        serviceType: Service.Switch,
        serviceSubType: 'Siren',
        name: device.name + ' Siren',
        getValue: (data) => {
          return sirenTargetTimer.hasTarget()
            ? sirenTargetTimer.getTarget()
            : Boolean(data.siren_status && data.siren_status.seconds_remaining)
        },
        setValue: async (value: boolean) => {
          sirenTargetTimer.setTarget(value, 5000)
          try {
            await device.setSiren(value)
          } catch (e) {
            // a rejected command must show Ring's real state straight away
            sirenTargetTimer.reset()
            throw e
          }
        },
        requestUpdate: () => device.requestUpdate(),
      })
    }

    if (device.hasInHomeDoorbell && !hideInHomeDoorbellSwitch) {
      this.device.onInHomeDoorbellStatus.subscribe(
        (data: boolean | undefined) => {
          this.inHomeDoorbellStatus = data
        },
      )
      this.registerObservableCharacteristic({
        characteristicType: Characteristic.On,
        serviceType: Service.Switch,
        serviceSubType: 'In-Home Doorbell',
        name: device.name + ' In-Home Doorbell',
        onValue: device.onInHomeDoorbellStatus,
        setValue: (value) => device.setInHomeDoorbell(value),
        requestUpdate: () => device.requestUpdate(),
      })
    }

    this.registerCharacteristic({
      characteristicType: Characteristic.Manufacturer,
      serviceType: Service.AccessoryInformation,
      getValue: (data) => {
        if ('metadata' in data && 'third_party_manufacturer' in data.metadata) {
          return data.metadata.third_party_manufacturer
        }
        return 'Ring'
      },
    })
    this.registerCharacteristic({
      characteristicType: Characteristic.Model,
      serviceType: Service.AccessoryInformation,
      getValue: (data) => {
        if ('metadata' in data && 'third_party_model' in data.metadata) {
          return data.metadata.third_party_model
        }
        return `${device.model} (${data.kind})`
      },
    })
    this.registerCharacteristic({
      characteristicType: Characteristic.SerialNumber,
      serviceType: Service.AccessoryInformation,
      getValue: (data) => data.device_id,
    })

    if (device.hasBattery) {
      this.registerCharacteristic({
        characteristicType: Characteristic.StatusLowBattery,
        serviceType: Service.Battery,
        getValue: () => {
          return device.hasLowBattery
            ? StatusLowBattery.BATTERY_LEVEL_LOW
            : StatusLowBattery.BATTERY_LEVEL_NORMAL
        },
      })

      this.registerCharacteristic({
        characteristicType: Characteristic.ChargingState,
        serviceType: Service.Battery,
        getValue: () => {
          return device.isCharging
            ? ChargingState.CHARGING
            : ChargingState.NOT_CHARGING
        },
      })

      this.registerObservableCharacteristic({
        characteristicType: Characteristic.BatteryLevel,
        serviceType: Service.Battery,
        onValue: device.onBatteryLevel.pipe(
          map((batteryLevel) => {
            return batteryLevel === null ? 100 : batteryLevel
          }),
        ),
      })
    }
  }

  private async loadSnapshotForEvent<T>(
    eventDescription: string,
    characteristicValue: T,
  ) {
    let imageUuid = this.device.latestNotificationSnapshotUuid

    /**
     * Battery cameras may receive an initial notification with no image uuid,
     * followed shortly by a second notification with the image uuid. We need to
     * wait for the second notification before we can load the snapshot.
     */
    if (!this.device.canTakeSnapshotWhileRecording && !imageUuid) {
      await Promise.race([
        firstValueFrom(
          this.device.onNewNotification.pipe(
            filter((notification) =>
              Boolean(getUsableSnapshotUuid(notification.img?.snapshot_uuid)),
            ),
          ),
        ),
        // wait up to 2 seconds for the second notification
        delay(2000),
      ])
      imageUuid = this.device.latestNotificationSnapshotUuid

      if (!imageUuid) {
        // did not receive an image uuid and one can't be taken while recording. Proceed without a snapshot
        logInfo(this.device.name + ' ' + eventDescription)
        return characteristicValue
      }
    }

    logInfo(
      this.device.name +
        ` ${eventDescription}. Loading snapshot before sending event to HomeKit`,
    )

    try {
      if (!(await this.cameraSource.loadSnapshotForEvent(imageUuid))) {
        logInfo(
          this.device.name +
            ' Snapshot is still loading.  Sending event to HomeKit now',
        )
      }
    } catch {
      logInfo(
        this.device.name +
          ' Failed to load snapshot.  Sending event to HomeKit without new snapshot',
      )
    }

    return characteristicValue
  }
}
