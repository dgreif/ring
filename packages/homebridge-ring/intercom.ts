import type { RingIntercom } from 'ring-client-api'
import { hap } from './hap.ts'
import type { RingPlatformConfig } from './config.ts'
import type { PlatformAccessory } from 'homebridge'
import { BaseDataAccessory } from './base-data-accessory.ts'
import { logError, logInfo } from 'ring-client-api/util'
import { map, throttleTime } from 'rxjs/operators'

type IntercomUnlockResponse = {
  result?: { code?: number }
  error?: { code?: number }
}

export class Intercom extends BaseDataAccessory<RingIntercom> {
  private unlocking = false
  private unlockTimeout?: ReturnType<typeof setTimeout>

  public readonly device
  public readonly accessory
  public readonly config

  constructor(
    device: RingIntercom,
    accessory: PlatformAccessory,
    config: RingPlatformConfig,
  ) {
    super()

    this.device = device
    this.accessory = accessory
    this.config = config

    const { Characteristic, Service, HapStatusError, HAPStatus } = hap,
      lockService = this.getService(Service.LockMechanism),
      { LockCurrentState, LockTargetState, ProgrammableSwitchEvent } =
        Characteristic,
      programableSwitchService = this.getService(
        Service.StatelessProgrammableSwitch,
      ),
      onDoorbellPressed = device.onDing.pipe(
        throttleTime(15000),
        map(() => ProgrammableSwitchEvent.SINGLE_PRESS),
      ),
      syncLockState = () => {
        const state = this.getLockState()
        lockService
          .getCharacteristic(Characteristic.LockCurrentState)
          .updateValue(state)
        lockService
          .getCharacteristic(Characteristic.LockTargetState)
          .updateValue(state)
      },
      markAsUnlocked = () => {
        // Mark the lock as unlocked, wait 5 seconds, then mark it as locked again
        clearTimeout(this.unlockTimeout)
        this.unlocking = true

        // Update current state to reflect that the lock is unlocked
        syncLockState()

        // Leave the door in an "unlocked" state for 5 seconds
        // After that, set the lock back to "locked" for both current and target state
        this.unlockTimeout = setTimeout(() => {
          this.unlocking = false
          syncLockState()
        }, 5000)
      }

    // Subscribe to unlock events coming from push notifications, which will catch an unlock from the Ring app
    device.onUnlocked.subscribe(markAsUnlocked)

    // Lock Service
    this.registerCharacteristic({
      characteristicType: LockCurrentState,
      serviceType: lockService,
      getValue: () => this.getLockState(),
      requestUpdate: () => device.requestUpdate(),
    })
    this.registerCharacteristic({
      characteristicType: LockTargetState,
      serviceType: lockService,
      getValue: () => this.getLockState(),
    })

    let pendingUnlock:
      { controller: AbortController; request: Promise<void> } | undefined

    const requestUnlock = async (signal: AbortSignal) => {
      logInfo(`Unlocking ${device.name}`)

      try {
        const response = (await device.unlock(signal)) as
          IntercomUnlockResponse | undefined
        signal.throwIfAborted()
        if (response?.error || response?.result?.code !== 0) {
          const code = response?.error?.code ?? response?.result?.code
          throw new Error(
            `Ring Intercom unlock failed (code: ${code ?? 'missing'})`,
          )
        }
      } catch (error) {
        logError(error)
        throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
      }

      markAsUnlocked()
    }

    // Wait for Ring before acknowledging the HomeKit write.
    lockService
      .getCharacteristic(LockTargetState)
      .onGet(() => this.getLockState())
      .onSet(async (state) => {
        if (state === LockTargetState.SECURED) {
          const previousUnlock = pendingUnlock
          pendingUnlock = undefined
          previousUnlock?.controller.abort(
            new Error('Ring Intercom unlock superseded by a logical lock'),
          )
          clearTimeout(this.unlockTimeout)
          this.unlocking = false
          syncLockState()
          return
        }

        if (!pendingUnlock) {
          const controller = new AbortController(),
            // Return a HAP error before Homebridge's write timeout.
            timeout = setTimeout(() => {
              controller.abort(new Error('Ring Intercom unlock timed out'))
            }, 7500),
            request = requestUnlock(controller.signal).finally(() => {
              clearTimeout(timeout)
            })
          pendingUnlock = { controller, request }
        }

        const operation = pendingUnlock
        try {
          await operation.request
          if (operation.controller.signal.aborted) {
            throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
          }
        } finally {
          if (pendingUnlock === operation) {
            pendingUnlock = undefined
          }
        }
      })
    lockService.setPrimaryService(true)

    // Doorbell Service
    this.registerObservableCharacteristic({
      characteristicType: ProgrammableSwitchEvent,
      serviceType: Service.Doorbell,
      onValue: onDoorbellPressed,
    })

    // Programmable Switch Service
    this.registerObservableCharacteristic({
      characteristicType: ProgrammableSwitchEvent,
      serviceType: programableSwitchService,
      onValue: onDoorbellPressed,
    })

    // Hide long and double press events by setting max value
    programableSwitchService
      .getCharacteristic(ProgrammableSwitchEvent)
      .setProps({
        maxValue: ProgrammableSwitchEvent.SINGLE_PRESS,
      })

    // Battery Service
    if (device.batteryLevel !== null) {
      this.registerObservableCharacteristic({
        characteristicType: Characteristic.BatteryLevel,
        serviceType: Service.Battery,
        onValue: device.onBatteryLevel.pipe(
          map((batteryLevel) => {
            return batteryLevel === null ? 100 : batteryLevel
          }),
        ),
        requestUpdate: () => device.requestUpdate(),
      })
    }

    // Accessory Information Service
    this.registerCharacteristic({
      characteristicType: Characteristic.Manufacturer,
      serviceType: Service.AccessoryInformation,
      getValue: () => 'Ring',
    })
    this.registerCharacteristic({
      characteristicType: Characteristic.Model,
      serviceType: Service.AccessoryInformation,
      getValue: () => 'Intercom Handset Audio',
    })
    this.registerCharacteristic({
      characteristicType: Characteristic.SerialNumber,
      serviceType: Service.AccessoryInformation,
      getValue: (data) => data.device_id || 'Unknown',
    })
  }

  private getLockState() {
    const {
      Characteristic: { LockCurrentState: State },
    } = hap
    return this.unlocking ? State.UNSECURED : State.SECURED
  }
}
