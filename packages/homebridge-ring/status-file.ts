import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

export const statusFileName = 'homebridge-ring-devices.json'

export type ConnectResult = 'ok' | 'token-rejected' | 'unreachable' | 'error'
export type DeviceStatus = 'in-homekit' | 'hidden-by-settings' | 'unsupported'

export interface StatusDevice {
  locationName: string
  name: string
  deviceType: string
  id: string
  isCamera: boolean
  status: DeviceStatus
}

export interface StatusFile {
  writtenAt: string
  pluginVersion: string
  lastConnect: { at: string; result: ConnectResult; message?: string }
  devices: StatusDevice[]
}

const networkErrorCodes = [
  'ENOTFOUND',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]

/**
 * Decide what kind of connection failure an error is, and give a short
 * message that is safe to store. The message is chosen from fixed text, never
 * copied from the error, so it can never contain a token, email or password.
 */
export function classifyConnectError(error: unknown): {
  result: Exclude<ConnectResult, 'ok'>
  message: string
} {
  const e = error as { message?: unknown; code?: unknown; cause?: any },
    message = typeof e?.message === 'string' ? e.message : '',
    code = String(e?.code ?? e?.cause?.code ?? e?.cause?.cause?.code ?? '')

  if (
    /Refresh token is not valid|Verify that your refresh token is correct|invalid_grant|refresh token is corrupted/i.test(
      message,
    )
  ) {
    return {
      result: 'token-rejected',
      message: 'Ring rejected the refresh token',
    }
  }

  if (
    networkErrorCodes.includes(code) ||
    /HTTP 5\d\d|timed? ?out|ENOTFOUND|ECONNREFUSED|ECONNRESET/i.test(message)
  ) {
    return { result: 'unreachable', message: 'Ring could not be reached' }
  }

  return { result: 'error', message: 'Connecting to Ring failed' }
}

export function buildStatusFile({
  pluginVersion,
  result,
  message,
  devices,
  previous,
  now = new Date(),
}: {
  pluginVersion: string
  result: ConnectResult
  message?: string
  devices?: StatusDevice[]
  previous?: StatusFile | null
  now?: Date
}): StatusFile {
  const at = now.toISOString()
  return {
    writtenAt: at,
    pluginVersion,
    lastConnect: message ? { at, result, message } : { at, result },
    // On a failure keep the last known device list, if there is one
    devices: devices ?? previous?.devices ?? [],
  }
}

function isStatusFile(value: any): value is StatusFile {
  return (
    value &&
    typeof value === 'object' &&
    typeof value.lastConnect?.at === 'string' &&
    typeof value.lastConnect?.result === 'string' &&
    Array.isArray(value.devices)
  )
}

/** Returns null when the file is missing, unreadable or not in the expected shape. */
export function readStatusFile(storagePath: string): StatusFile | null {
  try {
    const parsed = JSON.parse(
      readFileSync(join(storagePath, statusFileName)).toString(),
    )
    return isStatusFile(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function writeStatusFile(storagePath: string, status: StatusFile) {
  writeFileSync(
    join(storagePath, statusFileName),
    JSON.stringify(status, null, 2),
  )
}

export function getPluginVersion(): string {
  for (const relative of ['./package.json', '../package.json']) {
    try {
      const { name, version } = JSON.parse(
        readFileSync(new URL(relative, import.meta.url)).toString(),
      )
      if (name === 'homebridge-ring' && typeof version === 'string') {
        return version
      }
    } catch {
      // try the next location (source layout vs built lib/ layout)
    }
  }
  return 'unknown'
}
