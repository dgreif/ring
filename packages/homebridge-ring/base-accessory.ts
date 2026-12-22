import { hap } from './hap.ts'
import { shareReplay, take } from 'rxjs/operators'
import type { Observable } from 'rxjs'
import { firstValueFrom, retry, timer } from 'rxjs'
import type { RingPlatformConfig } from './config.ts'
import { debug } from './config.ts'
import type {
  Characteristic,
  PlatformAccessory,
  Service,
  CharacteristicGetCallback,
  CharacteristicValue,
  CharacteristicSetCallback,
  WithUUID,
} from 'homebridge'
import { CharacteristicEventTypes } from 'homebridge'
import { logError, logInfo } from 'ring-client-api/util'

function isServiceInstance(
  serviceType: WithUUID<typeof Service> | Service,
): serviceType is Service {
  return typeof (serviceType as any) === 'object'
}

export type CharacteristicType = WithUUID<{ new (): Characteristic }>
export type ServiceType = WithUUID<typeof Service> | Service

export abstract class BaseAccessory<T extends { name: string }> {
  abstract readonly device: T
  abstract readonly accessory: PlatformAccessory
  abstract readonly config: RingPlatformConfig
  private servicesInUse: Service[] = []

  initBase() {
    this.pruneUnusedServices()
  }

  getService(
    serviceType: ServiceType,
    name = this.device.name,
    subType?: string,
  ) {
    if (isServiceInstance(serviceType)) {
      return serviceType
    }

    if (debug) {
      name = 'TEST ' + name
    }

    const existingService = subType
        ? this.accessory.getServiceById(serviceType, subType)
        : this.accessory.getService(serviceType),
      service =
        existingService ||
        this.accessory.addService(serviceType, name, subType!)

    if (
      debug &&
      existingService &&
      existingService.displayName &&
      name !== existingService.displayName
    ) {
      throw new Error(
        `Overlapping services for device ${this.device.name} - ${name} != ${existingService.displayName} - ${serviceType}`,
      )
    }

    if (!this.servicesInUse.includes(service)) {
      this.servicesInUse.push(service)
    }

    return service
  }

  registerObservableCharacteristic<U extends CharacteristicValue>({
    characteristicType,
    serviceType,
    serviceSubType,
    onValue,
    setValue,
    name,
    requestUpdate,
  }: {
    characteristicType: CharacteristicType
    serviceType: ServiceType
    serviceSubType?: string
    onValue: Observable<U>
    setValue?: (value: U) => any
    name?: string
    requestUpdate?: () => any
  }) {
    const service = this.getService(serviceType, name, serviceSubType),
      characteristic = service.getCharacteristic(characteristicType),
      // If the source fails, log it and try again after a pause rather than
      // freezing this characteristic (or letting rxjs crash Homebridge).
      onCachedValue = onValue.pipe(
        retry({
          delay: (e) => {
            logError(
              `Could not update ${this.device.name} ${characteristic.displayName}: ${e?.message ?? e}`,
            )
            return timer(30_000)
          },
        }),
        shareReplay(1),
      )

    let setRequestId = 0,
      lastReported: U | undefined

    onCachedValue.subscribe((value) => {
      lastReported = value
      characteristic.updateValue(value)
    })

    if (requestUpdate) {
      // Only register for GET if an async request should be made to get an updated value
      onCachedValue.pipe(take(1)).subscribe({
        error: () => {}, // already logged by the subscription above
        next: () => {
          // allow GET once a value is cached
          characteristic.on(
            CharacteristicEventTypes.GET,
            async (callback: CharacteristicGetCallback) => {
              try {
                const value = await firstValueFrom(onCachedValue)
                callback(null, value)
                requestUpdate()
              } catch (e: any) {
                callback(e)
              }
            },
          )
        },
      })
    }

    if (setValue) {
      characteristic.on(
        CharacteristicEventTypes.SET,
        (
          newValue: CharacteristicValue,
          callback: CharacteristicSetCallback,
        ) => {
          const requestId = ++setRequestId
          Promise.resolve()
            .then(() => setValue(newValue as U))
            .catch((e) => {
              logError(
                `Could not change ${this.device.name} ${characteristic.displayName}: ${e?.message ?? e}`,
              )
              logError(e)
              // show what Ring last reported, unless a newer request exists
              if (requestId === setRequestId && lastReported !== undefined) {
                characteristic.updateValue(lastReported)
              }
            })
          callback()
        },
      )
    }
  }

  pruneUnusedServices() {
    const safeServiceUUIDs = [hap.Service.CameraRTPStreamManagement.UUID]

    this.accessory.services.forEach((service) => {
      if (
        !this.servicesInUse.includes(service) &&
        !safeServiceUUIDs.includes(service.UUID)
      ) {
        logInfo(
          'Pruning unused service',
          service.UUID,
          service.displayName || service.name,
          'from',
          this.device.name,
        )

        this.accessory.removeService(service)
      }
    })
  }
}
