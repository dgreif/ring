import type { AlarmMode, RingApiOptions } from 'ring-client-api'
import {
  accessSync,
  chmodSync,
  constants,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import type { API } from 'homebridge'
import { createHash, randomBytes } from 'crypto'
import { join } from 'path'

const systemIdFileName = '.ring.json'
export const controlCenterDisplayName = 'homebridge-ring'

export interface CameraOverride {
  deviceId: string
  hideLight?: boolean
  hideSirenSwitch?: boolean
  hideMotionSensor?: boolean
  hideDoorbellSwitch?: boolean
  hideInHomeDoorbellSwitch?: boolean
}

export interface RingPlatformConfig extends RingApiOptions {
  alarmOnEntryDelay?: boolean
  beamDurationSeconds?: number
  ffmpegPath?: string
  hideLightGroups?: boolean
  hideDoorbellSwitch?: boolean
  hideCameraLight?: boolean
  hideCameraMotionSensor?: boolean
  hideCameraSirenSwitch?: boolean
  hideInHomeDoorbellSwitch?: boolean
  hideAlarmSirenSwitch?: boolean
  hideDeviceIds?: string[]
  cameraOverrides?: CameraOverride[]
  nightModeBypassFor: AlarmMode
  onlyDeviceTypes?: string[]
  showPanicButtons?: boolean
  disableLogs?: boolean
  showOfflineCameraFault?: boolean
}

/**
 * Writes to a temporary file in the same folder and renames it over the real
 * file, so a crash part-way through cannot leave a half-written config.json.
 * Some setups cannot do that (for example a single file shared into Docker, which
 * cannot be replaced), so on any failure it writes straight to the file instead.
 */
function writeConfigFile(requestedPath: string, contents: string) {
  // If config.json is a link to another file, write to the file it points to,
  // so the link itself is kept and the real file stays up to date.
  let configPath = requestedPath
  try {
    configPath = realpathSync(requestedPath)
  } catch {
    // fall back to the path as given
  }

  const tempPath = `${configPath}.${process.pid}.tmp`

  try {
    const mode = statSync(configPath).mode & 0o777
    writeFileSync(tempPath, contents, { mode })
    chmodSync(tempPath, mode) // the write above is subject to umask; this is not
    renameSync(tempPath, configPath)
    return
  } catch {
    try {
      unlinkSync(tempPath)
    } catch {
      // there may be no temporary file to remove
    }
  }

  writeFileSync(configPath, contents)
}

export function updateHomebridgeConfig(
  homebridge: API,
  update: (config: string) => string,
) {
  const configPath = homebridge.user.configPath(),
    config = readFileSync(configPath).toString(),
    updatedConfig = update(config)

  if (config !== updatedConfig) {
    writeConfigFile(configPath, updatedConfig)
    return true
  }

  return false
}

/**
 * A short label for a token that is safe to put in logs: the first 8 characters
 * of its SHA-256 hash. It cannot be turned back into the token.
 */
export function tokenFingerprint(token: string) {
  return createHash('sha256').update(token).digest('hex').slice(0, 8)
}

/** True when config.json can be written to, so a new Ring token can be saved. */
export function isConfigWritable(homebridge: API) {
  try {
    accessSync(homebridge.user.configPath(), constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** Re-reads config.json from disk and says whether the given token is in it. */
export function configContainsToken(homebridge: API, token: string) {
  try {
    return readFileSync(homebridge.user.configPath()).toString().includes(token)
  } catch {
    return false
  }
}

function createSystemId() {
  return createHash('sha256').update(randomBytes(32)).digest('hex')
}

interface RingContext {
  systemId: string
  /** The newest Ring login token, kept as a backup in case config.json misses it. */
  refreshToken?: string
  /** The token that was in config.json when `refreshToken` replaced it. */
  replacedRefreshToken?: string
}

function ringContextPath(homebridgeStoragePath: string) {
  return join(homebridgeStoragePath, systemIdFileName)
}

/** Writes .ring.json so only its owner can read it (it holds a login token). */
function writeRingContext(filePath: string, ringContext: RingContext) {
  writeFileSync(filePath, JSON.stringify(ringContext), { mode: 0o600 })
  // the mode above only applies to a new file, and is subject to umask
  chmodSync(filePath, 0o600)
}

export function getSystemId(homebridgeStoragePath: string) {
  const filePath = ringContextPath(homebridgeStoragePath)
  let existing: Partial<RingContext> = {}

  try {
    const ringContext = JSON.parse(readFileSync(filePath).toString())
    if (ringContext && typeof ringContext === 'object') {
      existing = ringContext
      if (ringContext.systemId) {
        return ringContext.systemId as string
      }
    }
  } catch {
    // expect errors if file doesn't exist or is in a bad format
  }

  // keep any saved token backup that sits in a file with no system id
  const systemId = createSystemId(),
    ringContext: RingContext = { ...existing, systemId }

  writeRingContext(filePath, ringContext)

  return systemId
}

export interface RefreshTokenBackup {
  refreshToken: string
  replacedRefreshToken: string
}

/**
 * Keeps a copy of the newest Ring login token in .ring.json, with the token it
 * replaced, so a failed save to config.json can be repaired at the next start.
 */
export function saveRefreshTokenBackup(
  homebridgeStoragePath: string,
  backup: RefreshTokenBackup,
) {
  // makes sure the file exists and has a system id before adding to it
  const systemId = getSystemId(homebridgeStoragePath),
    filePath = ringContextPath(homebridgeStoragePath)
  let existing: Partial<RingContext> = {}

  try {
    existing = JSON.parse(readFileSync(filePath).toString()) ?? {}
  } catch {
    // getSystemId has just written a good file, so this is not expected
  }

  writeRingContext(filePath, { ...existing, ...backup, systemId })
}

/**
 * Reads the token backup from .ring.json. Returns undefined when there is no
 * backup. Calls `onProblem` once when the file cannot be read or the backup in
 * it is not usable, so the caller can log it.
 */
export function readRefreshTokenBackup(
  homebridgeStoragePath: string,
  onProblem?: () => void,
): RefreshTokenBackup | undefined {
  const filePath = ringContextPath(homebridgeStoragePath)
  let text: string

  try {
    text = readFileSync(filePath).toString()
  } catch (e: any) {
    if (e?.code !== 'ENOENT') {
      onProblem?.()
    }
    return undefined
  }

  try {
    const { refreshToken, replacedRefreshToken } = JSON.parse(text) ?? {}
    if (refreshToken === undefined && replacedRefreshToken === undefined) {
      return undefined
    }
    if (
      typeof refreshToken === 'string' &&
      typeof replacedRefreshToken === 'string' &&
      refreshToken &&
      replacedRefreshToken
    ) {
      return { refreshToken, replacedRefreshToken }
    }
  } catch {
    // falls through to the report below
  }

  onProblem?.()
  return undefined
}

/**
 * The device identity every Ring login from this plugin must use, so that the
 * 'send code' and 'enter code' steps look like the same device to Ring.
 */
export function loginIdentity(homebridgeStoragePath?: string) {
  return {
    controlCenterDisplayName,
    systemId: homebridgeStoragePath
      ? getSystemId(homebridgeStoragePath)
      : undefined,
  }
}

export const debug = process.env.RING_DEBUG === 'true'
