import type { AlarmMode, RingApiOptions } from 'ring-client-api'
import {
  accessSync,
  chmodSync,
  chownSync,
  constants,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import type { API } from 'homebridge'
import { createHash, randomBytes } from 'crypto'
import { basename, dirname, join } from 'path'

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

function isWritable(filePath: string) {
  try {
    accessSync(filePath, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Writes to a temporary file in the same folder and renames it over the real
 * file, so a crash part-way through cannot leave a half-written file.
 * Some setups cannot do that (for example a single file shared into Docker, which
 * cannot be replaced), so on any failure it writes straight to the file instead.
 */
function writeFileSafely(
  requestedPath: string,
  contents: string,
  newMode?: number,
) {
  // If the path is a link to another file, write to the file it points to,
  // so the link itself is kept and the real file stays up to date.
  let filePath = requestedPath
  try {
    filePath = realpathSync(requestedPath)
  } catch {
    // fall back to the path as given
  }

  let existing: ReturnType<typeof statSync> | undefined
  try {
    existing = statSync(filePath)
  } catch {
    // the file does not exist yet
  }

  // A rename would replace a file that was deliberately made read-only, so write
  // straight to it and let that fail
  if (existing && !isWritable(filePath)) {
    writeFileSync(filePath, contents)
    return
  }

  const tempPath = `${filePath}.${process.pid}.tmp`

  try {
    const mode = newMode ?? (existing ? Number(existing.mode) & 0o777 : 0o600)
    writeFileSync(tempPath, contents, { mode })
    chmodSync(tempPath, mode) // the write above is subject to umask; this is not
    if (existing) {
      try {
        // keep the owner, for example when running as root on a mounted folder
        chownSync(tempPath, Number(existing.uid), Number(existing.gid))
      } catch {
        // only root may give a file away; the new file is ours either way
      }
    }
    renameSync(tempPath, filePath)
    return
  } catch {
    try {
      unlinkSync(tempPath)
    } catch {
      // there may be no temporary file to remove
    }
  }

  writeFileSync(filePath, contents)
}

/**
 * Removes temporary files that a crash left behind between writing and renaming.
 * They can hold a login token.
 */
export function removeLeftoverTempFiles(filePath: string) {
  let target = filePath
  try {
    target = realpathSync(filePath)
  } catch {
    // fall back to the path as given
  }

  const directory = dirname(target),
    prefix = `${basename(target)}.`

  try {
    for (const name of readdirSync(directory)) {
      if (
        name.startsWith(prefix) &&
        /^\d+\.tmp$/.test(name.slice(prefix.length))
      ) {
        unlinkSync(join(directory, name))
      }
    }
  } catch {
    // tidying up is best effort
  }
}

export function updateHomebridgeConfig(
  homebridge: API,
  update: (config: string) => string,
) {
  const configPath = homebridge.user.configPath(),
    config = readFileSync(configPath).toString(),
    updatedConfig = update(config)

  if (config !== updatedConfig) {
    writeFileSafely(configPath, updatedConfig)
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
  return isWritable(homebridge.user.configPath())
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
  /**
   * The newest Ring login tokens, kept as a backup in case config.json misses
   * one. There is one entry per Ring account (platform block).
   */
  tokenBackups?: RefreshTokenBackup[]
}

const maxTokenBackups = 5

function ringContextPath(homebridgeStoragePath: string) {
  return join(homebridgeStoragePath, systemIdFileName)
}

/** Writes .ring.json so only its owner can read it (it holds a login token). */
function writeRingContext(filePath: string, ringContext: RingContext) {
  writeFileSafely(filePath, JSON.stringify(ringContext), 0o600)
  try {
    // covers the direct-write fallback on a file that already existed
    chmodSync(filePath, 0o600)
  } catch {
    // the file belongs to another user; the contents are saved all the same
  }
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

function isRefreshTokenBackup(value: any): value is RefreshTokenBackup {
  return (
    typeof value?.refreshToken === 'string' &&
    typeof value?.replacedRefreshToken === 'string' &&
    Boolean(value.refreshToken) &&
    Boolean(value.replacedRefreshToken)
  )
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

  // Drop this account's earlier entry (the same starting token, or the one this
  // rotation follows on from) and leave other accounts' entries alone
  const others = (
    Array.isArray(existing.tokenBackups) ? existing.tokenBackups : []
  ).filter(
    (entry) =>
      isRefreshTokenBackup(entry) &&
      entry.replacedRefreshToken !== backup.replacedRefreshToken &&
      entry.refreshToken !== backup.replacedRefreshToken,
  )

  writeRingContext(filePath, {
    ...existing,
    systemId,
    tokenBackups: [...others, backup].slice(-maxTokenBackups),
  })
}

/**
 * Returns the backup that replaced `currentToken`, if there is one. Calls
 * `onProblem` once when the file cannot be read or what is in it is not usable,
 * so the caller can log it.
 */
export function readRefreshTokenBackup(
  homebridgeStoragePath: string,
  currentToken: string,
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
    const { tokenBackups } = JSON.parse(text) ?? {}
    if (tokenBackups === undefined) {
      return undefined
    }
    if (
      Array.isArray(tokenBackups) &&
      tokenBackups.every(isRefreshTokenBackup)
    ) {
      return tokenBackups.find(
        (entry) => entry.replacedRefreshToken === currentToken,
      )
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
