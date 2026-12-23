import {
  RingApi,
  RingCamera,
  RingChime,
  RingDevice,
  RingDeviceCategory,
  RingDeviceType,
  RingIntercom,
} from 'ring-client-api'
import { join } from 'node:path'
import { hap } from './hap.ts'
import type {
  API,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
} from 'homebridge'
import { SecurityPanel } from './security-panel.ts'
import { Chime } from './chime.ts'
import { BrightnessOnly } from './brightness-only.ts'
import { ContactSensor } from './contact-sensor.ts'
import { MotionSensor } from './motion-sensor.ts'
import { Lock } from './lock.ts'
import { SmokeAlarm } from './smoke-alarm.ts'
import { CoAlarm } from './co-alarm.ts'
import { SmokeCoListener } from './smoke-co-listener.ts'
import type { RingPlatformConfig } from './config.ts'
import {
  controlCenterDisplayName,
  debug,
  getSystemId,
  configContainsToken,
  isConfigWritable,
  readRefreshTokenBackup,
  removeLeftoverTempFiles,
  saveRefreshTokenBackup,
  tokenFingerprint,
  updateHomebridgeConfig,
} from './config.ts'
import { Beam } from './beam.ts'
import { MultiLevelSwitch } from './multi-level-switch.ts'
import { Fan } from './fan.ts'
import { Outlet } from './outlet.ts'
import { Switch } from './switch.ts'
import { Camera } from './camera.ts'
import { PanicButtons } from './panic-buttons.ts'
import type {
  RefreshTokenAuth,
  RingRestClient,
} from 'ring-client-api/rest-client'
import { clearTimeouts, logInfo, useLogger } from 'ring-client-api/util'
import type { BaseAccessory } from './base-accessory.ts'
import { FloodFreezeSensor } from './flood-freeze-sensor.ts'
import { FreezeSensor } from './freeze-sensor.ts'
import { TemperatureSensor } from './temperature-sensor.ts'
import { WaterSensor } from './water-sensor.ts'
import { LocationModeSwitch } from './location-mode-switch.ts'
import { Thermostat } from './thermostat.ts'
import { UnknownZWaveSwitchSwitch } from './unknown-zwave-switch.ts'
import { Intercom } from './intercom.ts'
import { Valve } from './valve.ts'
import type { StatusDevice } from './status-file.ts'
import {
  buildStatusFile,
  classifyConnectError,
  getPluginVersion,
  readStatusFile,
  writeStatusFile,
} from './status-file.ts'
import { findUnknownSettings, readSchemaKeys } from './unknown-settings.ts'

const ignoreHiddenDeviceTypes: string[] = [
  RingDeviceType.RingNetAdapter,
  RingDeviceType.ZigbeeAdapter,
  RingDeviceType.CodeVault,
  RingDeviceType.SecurityAccessCode,
  RingDeviceType.ZWaveAdapter,
  RingDeviceType.ZWaveExtender,
  RingDeviceType.BeamsDevice,
  RingDeviceType.PanicButton,
]

export const platformName = 'Ring'
export const pluginName = 'homebridge-ring'
const initialConnectionRetryDelay = 5000,
  maxConnectionRetryDelay = 5 * 60 * 1000

function isTransientConnectionError(error: unknown) {
  const seen = new Set<object>()
  let current = error

  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const { cause, response } = current as {
        cause?: unknown
        response?: { status?: unknown }
      },
      status = response?.status
    if (
      typeof status === 'number' &&
      (status === 408 || status === 429 || status >= 500)
    ) {
      return true
    }
    current = cause
  }

  return false
}

export function getAccessoryClass(
  device: RingDevice,
): (new (...args: any[]) => BaseAccessory<RingDevice>) | null {
  const { deviceType } = device

  if (device.data.status === 'disabled') {
    return null
  }

  switch (deviceType) {
    case RingDeviceType.ContactSensor:
    case RingDeviceType.RetrofitZone:
    case RingDeviceType.TiltSensor:
    case RingDeviceType.GlassbreakSensor:
      return ContactSensor
    case RingDeviceType.MotionSensor:
      return MotionSensor
    case RingDeviceType.FloodFreezeSensor:
      return FloodFreezeSensor
    case RingDeviceType.FreezeSensor:
      return FreezeSensor
    case RingDeviceType.SecurityPanel:
      return SecurityPanel
    case RingDeviceType.BaseStation:
    case RingDeviceType.BaseStationPro:
    case RingDeviceType.Keypad:
      return BrightnessOnly
    case RingDeviceType.SmokeAlarm:
      return SmokeAlarm
    case RingDeviceType.CoAlarm:
      return CoAlarm
    case RingDeviceType.SmokeCoListener:
    case RingDeviceType.KiddeSmokeCoAlarm:
      return SmokeCoListener
    case RingDeviceType.BeamsMotionSensor:
    case RingDeviceType.BeamsSwitch:
    case RingDeviceType.BeamsMultiLevelSwitch:
    case RingDeviceType.BeamsTransformerSwitch:
    case RingDeviceType.BeamsLightGroupSwitch:
      return Beam
    case RingDeviceType.MultiLevelSwitch:
      return device instanceof RingDevice &&
        device.categoryId === RingDeviceCategory.Fans
        ? Fan
        : MultiLevelSwitch
    case RingDeviceType.MultiLevelBulb:
      return MultiLevelSwitch
    case RingDeviceType.Switch:
      return device instanceof RingDevice &&
        device.categoryId === RingDeviceCategory.Outlets
        ? Outlet
        : Switch
    case RingDeviceType.TemperatureSensor:
      return TemperatureSensor
    case RingDeviceType.WaterSensor:
      return WaterSensor
    case RingDeviceType.Thermostat:
      return Thermostat
    case RingDeviceType.WaterValve:
      return Valve
    case RingDeviceType.UnknownZWave:
      return UnknownZWaveSwitchSwitch
  }

  if (/^lock($|\.)/.test(deviceType)) {
    return Lock
  }

  if (deviceType === RingDeviceType.Sensor) {
    // Generic sensor that could be any type of sensor, but should at least have `faulted`
    if (device.name.toLowerCase().includes('motion')) {
      return MotionSensor
    }
    return ContactSensor
  }

  return null
}

export class RingPlatform implements DynamicPlatformPlugin {
  private readonly homebridgeAccessories: {
    [uuid: string]: PlatformAccessory
  } = {}
  private connectionRetryAttempt = 0
  private connectionRetryTimeout?: ReturnType<typeof setTimeout>
  private connectionPromise?: Promise<void>
  private activeRingApi?: RingApi
  private restClient?: RingRestClient
  private isShuttingDown = false
  private isConnected = false
  private lastPersistedRefreshToken?: string

  public log
  public config
  public api

  constructor(
    log: Logging,
    config: PlatformConfig & RingPlatformConfig & RefreshTokenAuth,
    api: API,
  ) {
    this.log = log
    this.config = config
    this.api = api
    this.lastPersistedRefreshToken =
      typeof config.refreshToken === 'string' ? config.refreshToken : undefined

    if (!config.disableLogs) {
      useLogger({
        logInfo(...m) {
          log.info(m.join(' '))
        },
        logError(message) {
          log.error(message)
        },
      })
    }

    if (!config) {
      logInfo('No configuration found for platform Ring')
      return
    }

    const schemaKeys = readSchemaKeys()
    if (schemaKeys) {
      findUnknownSettings(config, schemaKeys).forEach((message) =>
        log.warn(message),
      )
    }

    config.cameraStatusPollingSeconds = config.cameraStatusPollingSeconds ?? 20
    config.locationModePollingSeconds = config.locationModePollingSeconds ?? 20

    this.api.on('didFinishLaunching', () => {
      this.log.debug('didFinishLaunching')
      if (config.refreshToken) {
        removeLeftoverTempFiles(api.user.configPath())
        removeLeftoverTempFiles(join(api.user.storagePath(), '.ring.json'))
        this.checkConfigWritable()
        this.useNewerBackupToken()
        logInfo(
          `Using the Ring login token saved in config.json (fingerprint ${tokenFingerprint(config.refreshToken)})`,
        )
        this.connectToApiOnLaunch()
      } else {
        this.log.warn(
          'Plugin is not configured. Visit https://github.com/dgreif/ring/tree/main/packages/homebridge-ring#homebridge-configuration for more information.',
        )
      }
    })
    this.api.on('shutdown', () => this.shutdown())

    this.homebridgeAccessories = {}
  }

  private connectToApiOnLaunch() {
    if (
      this.isShuttingDown ||
      this.isConnected ||
      this.connectionRetryTimeout ||
      this.connectionPromise
    ) {
      return
    }

    this.connectToApi()
      .then(() => {
        if (!this.isShuttingDown) {
          this.connectionRetryAttempt = 0
        }
      })
      .catch((e) => {
        if (
          /refresh token is not valid|corrupted/i.test(String(e?.message ?? e))
        ) {
          this.log.error(
            'Ring rejected the saved refresh token. Open the Ring plugin settings in Homebridge, click "Generate New Refresh Token", save, and restart Homebridge. See https://github.com/dgreif/ring/wiki/Refresh-Tokens',
          )
          return
        }

        this.log.error('Error connecting to API')
        this.log.error(e)

        if (this.isShuttingDown || !isTransientConnectionError(e)) {
          return
        }

        const delay = Math.min(
          initialConnectionRetryDelay * 2 ** this.connectionRetryAttempt,
          maxConnectionRetryDelay,
        )
        this.connectionRetryAttempt++
        this.log.info(
          `Retrying connection to Ring in ${Math.round(delay / 1000)} seconds`,
        )
        this.connectionRetryTimeout = setTimeout(() => {
          this.connectionRetryTimeout = undefined
          this.connectToApiOnLaunch()
        }, delay)
      })
  }

  private shutdown() {
    this.isShuttingDown = true
    if (this.connectionRetryTimeout) {
      clearTimeout(this.connectionRetryTimeout)
      this.connectionRetryTimeout = undefined
    }

    const ringApi = this.activeRingApi
    this.activeRingApi = undefined
    if (ringApi) {
      ringApi.disconnect()
    } else if (this.restClient) {
      this.restClient.close()
      clearTimeouts()
    }
  }

  private isConnectionActive(ringApi: RingApi) {
    return !this.isShuttingDown && this.activeRingApi === ringApi
  }

  /**
   * Ring replaces the login token as it is used, and the new one is saved to
   * config.json. Warn up front if that file cannot be written, but carry on.
   */
  private checkConfigWritable() {
    if (!isConfigWritable(this.api)) {
      this.log.error(
        `The new Ring login token cannot be saved because ${this.api.user.configPath()} is not writable, so Homebridge will need a new token after the next restart. The usual cause is file permissions or a read-only Docker mount.`,
      )
    }
  }

  /**
   * If config.json still holds a token that a newer one has replaced (the save
   * to config.json failed, or the settings page wrote an old config back), use
   * the newer token from the backup in .ring.json and try to fix config.json.
   * The old token no longer works with Ring, so keeping it would mean a 401.
   */
  private useNewerBackupToken() {
    const current = this.config.refreshToken
    if (!current) {
      return
    }

    const backup = readRefreshTokenBackup(
      this.api.user.storagePath(),
      current,
      () =>
        this.log.warn(
          'Could not read the Ring login token backup in .ring.json, so it will not be used. This is only a problem if config.json holds an out-of-date token.',
        ),
    )

    if (!backup || backup.refreshToken === current) {
      return
    }

    const newer = backup.refreshToken,
      note = `config.json holds an out-of-date Ring login token (fingerprint ${tokenFingerprint(current)}); using the newer backup (fingerprint ${tokenFingerprint(newer)}).`
    this.config.refreshToken = newer

    try {
      updateHomebridgeConfig(this.api, (contents) =>
        contents.split(current).join(newer),
      )
      this.lastPersistedRefreshToken = newer
      this.log.info(`${note} config.json has been updated.`)
    } catch {
      this.log.warn(
        `${note} config.json could not be updated, so this will happen again at the next restart.`,
      )
    }
  }

  private persistRefreshTokens(ringApi: RingApi) {
    ringApi.onRefreshTokenUpdated.subscribe(
      ({ oldRefreshToken, newRefreshToken }) => {
        if (typeof oldRefreshToken !== 'string' || !oldRefreshToken) {
          return
        }
        if (typeof newRefreshToken !== 'string') {
          this.log.error('Received an invalid refreshed Ring token')
          return
        }

        this.config.refreshToken = newRefreshToken
        try {
          const refreshTokenToReplace =
            this.lastPersistedRefreshToken ?? oldRefreshToken
          let hasRefreshToken = false

          // Keep a second copy first, so a failed save to config.json can be
          // repaired at the next start
          try {
            saveRefreshTokenBackup(this.api.user.storagePath(), {
              refreshToken: newRefreshToken,
              replacedRefreshToken: refreshTokenToReplace,
            })
          } catch {
            this.log.warn(
              'Could not save the backup copy of the Ring login token in .ring.json.',
            )
          }
          const updated = updateHomebridgeConfig(this.api, (configContents) => {
            if (configContents.includes(refreshTokenToReplace)) {
              hasRefreshToken = true
              // every copy of the old token (for example two Ring blocks)
              // must change
              return configContents
                .split(refreshTokenToReplace)
                .join(newRefreshToken)
            }
            hasRefreshToken = configContents.includes(newRefreshToken)
            return configContents
          })
          if (updated || hasRefreshToken) {
            this.lastPersistedRefreshToken = newRefreshToken
            const fingerprint = tokenFingerprint(newRefreshToken)
            if (configContainsToken(this.api, newRefreshToken)) {
              this.log.info(
                `Ring login token saved to config.json (fingerprint ${fingerprint})`,
              )
            } else {
              this.log.warn(
                `The new Ring login token (fingerprint ${fingerprint}) was written but is not in config.json when read back. If Ring stops connecting after a restart, generate a new refresh token in the plugin settings.`,
              )
            }
          } else {
            this.log.warn(
              'Could not find the previous Ring refresh token in Homebridge config to replace',
            )
          }
        } catch (error) {
          this.log.error('Failed to persist the refreshed Ring token')
          this.log.error(
            error instanceof Error
              ? (error.stack ?? error.message)
              : String(error),
          )
        }
      },
    )
  }

  configureAccessory(accessory: PlatformAccessory) {
    logInfo(
      `Configuring cached accessory ${accessory.UUID} ${accessory.displayName}`,
    )
    this.log.debug('%j', accessory)
    this.homebridgeAccessories[accessory.UUID] = accessory
  }

  /**
   * Writes homebridge-ring-devices.json for the settings page. A failure to
   * write must never affect the plugin, so it is only logged.
   */
  private writeStatus(
    result: Parameters<typeof buildStatusFile>[0]['result'],
    message?: string,
    devices?: StatusDevice[],
  ) {
    try {
      const storagePath = this.api.user.storagePath()
      writeStatusFile(
        storagePath,
        buildStatusFile({
          pluginVersion: getPluginVersion(),
          result,
          message,
          devices,
          previous: devices ? null : readStatusFile(storagePath),
        }),
      )
    } catch (e: any) {
      this.log.warn(
        `Could not write homebridge-ring-devices.json: ${e?.message ?? e}`,
      )
    }
  }

  private writeConnectFailure(error: unknown) {
    const { result, message } = classifyConnectError(error)
    this.writeStatus(result, message)
  }

  async connectToApi() {
    if (this.isShuttingDown) {
      throw new Error('Cannot connect to Ring after Homebridge has shut down')
    }
    if (this.isConnected) {
      return
    }
    if (this.connectionPromise) {
      return this.connectionPromise
    }

    const { api, config } = this
    let ringApi: RingApi
    try {
      ringApi = new RingApi(
        {
          controlCenterDisplayName,
          ...config,
          systemId: getSystemId(api.user.storagePath()),
        },
        this.restClient,
      )
    } catch (e) {
      // for example a saved token that is corrupted
      this.writeConnectFailure(e)
      throw e
    }
    this.activeRingApi = ringApi
    if (!this.restClient) {
      this.restClient = ringApi.restClient
      this.persistRefreshTokens(ringApi)
    }

    const connectionPromise = this.configureAccessories(ringApi)
      .then(() => {
        if (this.isConnectionActive(ringApi)) {
          this.isConnected = true
        }
      })
      .catch((e) => {
        // Any failure, not only the first request, replaces what an earlier
        // start recorded (such as a rejected token that has since been fixed)
        if (this.isConnectionActive(ringApi)) {
          this.writeConnectFailure(e)
        }
        if (this.activeRingApi === ringApi) {
          this.activeRingApi = undefined
          ringApi.disconnect({ preserveRestClient: true })
        }
        throw e
      })
      .finally(() => {
        if (this.connectionPromise === connectionPromise) {
          this.connectionPromise = undefined
        }
      })

    this.connectionPromise = connectionPromise
    await connectionPromise
  }

  private async configureAccessories(ringApi: RingApi) {
    const { api, config } = this,
      locations = await ringApi.getLocations()
    if (!this.isConnectionActive(ringApi)) {
      return
    }

    const cachedAccessoryIds = Object.keys(this.homebridgeAccessories),
      accessoryCache = { ...this.homebridgeAccessories },
      platformAccessories: PlatformAccessory[] = [],
      externalAccessories: PlatformAccessory[] = [],
      previouslyBridgedCameras: PlatformAccessory[] = [],
      activeAccessoryIds: string[] = []

    logInfo('Found the following locations:')

    locations.forEach((location) => {
      logInfo(`  locationId: ${location.id} - ${location.name}`)
    })

    const discoveredLocations = await Promise.all(
      locations.map(async (location) => {
        if (!this.isConnectionActive(ringApi)) {
          return undefined
        }
        const devices = await location.getDevices()
        if (!this.isConnectionActive(ringApi)) {
          return undefined
        }
        const supportsLocationModes =
          config.locationModePollingSeconds &&
          (await location.supportsLocationModeSwitching())
        return { location, devices, supportsLocationModes }
      }),
    )

    if (!this.isConnectionActive(ringApi)) {
      return
    }

    const statusDevices: StatusDevice[] = [],
      seenUuids = new Set<string>(),
      locationSummaries: {
        configured: number
        cameras: number
        hidden: number
        unsupported: number
      }[] = []

    discoveredLocations.forEach((discovered) => {
      if (!discovered) {
        return
      }
      const { location, devices, supportsLocationModes } = discovered,
        { cameras, chimes, intercoms } = location,
        allDevices = [...devices, ...cameras, ...chimes, ...intercoms],
        securityPanel = devices.find(
          (x) => x.deviceType === RingDeviceType.SecurityPanel,
        ),
        debugPrefix = debug ? 'TEST ' : '',
        hapDevices = allDevices.map((device) => {
          const isCamera = device instanceof RingCamera,
            cameraIdDifferentiator = isCamera ? 'camera' : '', // this forces bridged cameras from old version of the plugin to be seen as "stale"
            AccessoryClass = (
              device instanceof RingCamera
                ? Camera
                : device instanceof RingChime
                  ? Chime
                  : device instanceof RingIntercom
                    ? Intercom
                    : getAccessoryClass(device)
            ) as (new (...args: any[]) => BaseAccessory<any>) | null

          return {
            deviceType: device.deviceType as string,
            device: device as any,
            isCamera,
            id: device.id.toString() + cameraIdDifferentiator,
            name: device.name,
            AccessoryClass,
          }
        }),
        hideDeviceIds = config.hideDeviceIds || [],
        onlyDeviceTypes = config.onlyDeviceTypes?.length
          ? config.onlyDeviceTypes
          : undefined

      if (config.showPanicButtons && securityPanel) {
        hapDevices.push({
          deviceType: securityPanel.deviceType,
          device: securityPanel,
          isCamera: false,
          id: securityPanel.id.toString() + 'panic',
          name: 'Panic Buttons',
          AccessoryClass: PanicButtons,
        })
      }

      if (supportsLocationModes) {
        hapDevices.push({
          deviceType: 'location.mode',
          device: location,
          isCamera: false,
          id: location.id + 'mode',
          name: location.name + ' Mode',
          AccessoryClass: LocationModeSwitch,
        })
      }

      logInfo(
        `Configuring ${cameras.length} cameras and ${hapDevices.length} devices for location "${location.name}" - locationId: ${location.id}`,
      )
      const summary = { configured: 0, cameras: 0, hidden: 0, unsupported: 0 }
      locationSummaries.push(summary)
      hapDevices.forEach(
        ({ deviceType, device, isCamera, id, name, AccessoryClass }) => {
          const uuid = hap.uuid.generate(debugPrefix + id),
            displayName = debugPrefix + name
          seenUuids.add(uuid)

          const statusDevice: StatusDevice = {
            locationName: location.name,
            name,
            deviceType,
            id: uuid,
            isCamera,
            status: 'unsupported',
          }
          if (!ignoreHiddenDeviceTypes.includes(deviceType)) {
            statusDevices.push(statusDevice)
          }

          if (!AccessoryClass) {
            summary.unsupported++
            if (!ignoreHiddenDeviceTypes.includes(deviceType)) {
              logInfo(
                `Hidden accessory ${uuid} ${deviceType} ${displayName}: not supported by this plugin`,
              )
            }
            return
          }

          if (
            (config.hideLightGroups &&
              deviceType === RingDeviceType.BeamsLightGroupSwitch) ||
            hideDeviceIds.includes(uuid) ||
            (onlyDeviceTypes && !onlyDeviceTypes.includes(deviceType))
          ) {
            summary.hidden++
            statusDevice.status = 'hidden-by-settings'
            if (!ignoreHiddenDeviceTypes.includes(deviceType)) {
              logInfo(
                `Hidden accessory ${uuid} ${deviceType} ${displayName}: hidden by your settings (hideDeviceIds / onlyDeviceTypes / hideLightGroups)`,
              )
            }
            return
          }

          if (isCamera && accessoryCache[uuid]) {
            // Camera was previously bridged.  Remove it from the platform so that it can be added as an external accessory
            this.log.warn(
              `Camera ${displayName} was previously bridged. You will need to manually pair it as a new accessory.`,
            )
            previouslyBridgedCameras.push(accessoryCache[uuid])
            delete accessoryCache[uuid]
          }

          const cachedAccessory = accessoryCache[uuid]

          try {
            const homebridgeAccessory =
                cachedAccessory ||
                new api.platformAccessory(
                  displayName,
                  uuid,
                  isCamera
                    ? hap.Categories.CAMERA
                    : hap.Categories.SECURITY_SYSTEM,
                ),
              accessory = new AccessoryClass(
                device as any,
                homebridgeAccessory,
                config,
              )
            accessory.initBase()

            // Only register a new accessory once its setup has worked, so a
            // broken device never leaves an empty tile behind.
            if (!cachedAccessory) {
              if (isCamera) {
                logInfo(
                  `Configured camera ${uuid} ${deviceType} ${displayName}`,
                )
                logInfo(
                  `Camera ${displayName} is a separate accessory. In the Home app, add it with the Homebridge setup code (Add Accessory, then More options).`,
                )
                externalAccessories.push(homebridgeAccessory)
              } else {
                logInfo(
                  `Adding new accessory ${uuid} ${deviceType} ${displayName}`,
                )
                platformAccessories.push(homebridgeAccessory)
              }
            }

            accessoryCache[uuid] = homebridgeAccessory
            activeAccessoryIds.push(uuid)
            summary.configured++
            statusDevice.status = 'in-homekit'
            if (isCamera) {
              summary.cameras++
            }
          } catch (e: any) {
            this.log.error(
              `Could not set up ${displayName} (${deviceType}): ${
                e?.message ?? e
              }; skipping it`,
            )
            // Keep its cached tile so a temporary fault does not remove it
            if (cachedAccessory) {
              activeAccessoryIds.push(uuid)
            }
          }
        },
      )
    })

    if (!this.isConnectionActive(ringApi)) {
      return
    }

    // Log only: help someone whose hideDeviceIds entry never matches anything
    // (a typo, a short Ring id instead of the long id, or a removed device).
    ;(config.hideDeviceIds || [])
      .filter((id) => !seenUuids.has(id))
      .forEach((id) => {
        this.log.warn(
          `hideDeviceIds contains "${id}", which matches no device. Use the long id shown in the "Hidden accessory" or "Configured ..." log lines.`,
        )
      })

    if (previouslyBridgedCameras.length) {
      api.unregisterPlatformAccessories(
        pluginName,
        platformName,
        previouslyBridgedCameras,
      )
    }

    if (platformAccessories.length) {
      api.registerPlatformAccessories(
        pluginName,
        platformName,
        platformAccessories,
      )
    }

    if (externalAccessories.length) {
      api.publishExternalAccessories(pluginName, externalAccessories)
    }

    const previouslyBridgedCameraIds = new Set(
        previouslyBridgedCameras.map(({ UUID }) => UUID),
      ),
      staleAccessories = cachedAccessoryIds
        .filter(
          (cachedId) =>
            !activeAccessoryIds.includes(cachedId) &&
            !previouslyBridgedCameraIds.has(cachedId),
        )
        .map((id) => this.homebridgeAccessories[id])

    // A cached tile does not record which location it came from, so the removed
    // count is the overall one and is the same on every location's line.
    locationSummaries.forEach(
      ({ configured, cameras, hidden, unsupported }) => {
        logInfo(
          `Ring: ${configured} in HomeKit (${cameras} cameras), ${hidden} hidden by your settings, ${unsupported} not supported, ${staleAccessories.length} removed.`,
        )
      },
    )

    staleAccessories.forEach((staleAccessory) => {
      logInfo(
        `Removing stale cached accessory ${staleAccessory.UUID} ${staleAccessory.displayName}`,
      )
    })

    if (staleAccessories.length) {
      this.api.unregisterPlatformAccessories(
        pluginName,
        platformName,
        staleAccessories,
      )
    }

    this.writeStatus('ok', undefined, statusDevices)

    cachedAccessoryIds.forEach((cachedId) => {
      if (!activeAccessoryIds.includes(cachedId)) {
        delete this.homebridgeAccessories[cachedId]
      }
    })
    activeAccessoryIds.forEach((activeAccessoryId) => {
      this.homebridgeAccessories[activeAccessoryId] =
        accessoryCache[activeAccessoryId]
    })
  }
}
