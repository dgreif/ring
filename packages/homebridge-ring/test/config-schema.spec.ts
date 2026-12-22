import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// Every property in RingPlatformConfig / RingApiOptions, kept in step by hand.
// If you add one to the TypeScript, this list and config.schema.json must follow.
const configKeys = [
    'refreshToken',
    'alarmOnEntryDelay',
    'beamDurationSeconds',
    'ffmpegPath',
    'hideLightGroups',
    'hideDoorbellSwitch',
    'hideCameraLight',
    'hideCameraMotionSensor',
    'hideCameraSirenSwitch',
    'hideInHomeDoorbellSwitch',
    'hideAlarmSirenSwitch',
    'hideDeviceIds',
    'cameraOverrides',
    'nightModeBypassFor',
    'onlyDeviceTypes',
    'showPanicButtons',
    'disableLogs',
    'locationIds',
    'cameraStatusPollingSeconds',
    'locationModePollingSeconds',
    'avoidSnapshotBatteryDrain',
    'debug',
    'controlCenterDisplayName',
    'externalPorts',
    'showOfflineCameraFault',
  ],
  // In the TypeScript but deliberately not in the settings screen
  notInSchema = ['externalPorts', 'controlCenterDisplayName'],
  // In the schema but not a Ring option (set by Homebridge itself)
  notInConfig = ['name']

function sourceKeys(file: string, iface: string) {
  const text = readFileSync(new URL(file, import.meta.url), 'utf8'),
    body = text.match(
      new RegExp(`interface ${iface}[^{]*\\{([\\s\\S]*?)\\n\\}`),
    )
  return [...(body?.[1] ?? '').matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1])
}

describe('config.schema.json', () => {
  const schema = JSON.parse(
      readFileSync(new URL('../config.schema.json', import.meta.url), 'utf8'),
    ),
    schemaKeys = Object.keys(schema.schema.properties) as string[]

  it('matches the config interfaces in both directions', () => {
    const tsKeys = [
      ...sourceKeys('../config.ts', 'RingPlatformConfig'),
      ...sourceKeys('../../ring-client-api/api.ts', 'RingApiOptions'),
      ...sourceKeys('../../ring-client-api/rest-client.ts', 'SessionOptions'),
      'refreshToken',
    ]
    expect([...new Set(tsKeys)].sort()).toEqual([...configKeys].sort())
    expect(
      schemaKeys.filter(
        (k) => !configKeys.includes(k) && !notInConfig.includes(k),
      ),
    ).toEqual([])
    expect(
      configKeys.filter(
        (k) => !schemaKeys.includes(k) && !notInSchema.includes(k),
      ),
    ).toEqual([])
  })

  it('describes every setting', () => {
    expect(
      schemaKeys.filter((k) => !schema.schema.properties[k].description),
    ).toEqual([])
  })
})
