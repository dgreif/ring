import { describe, expect, it } from 'vitest'
import { findUnknownSettings, readSchemaKeys } from '../unknown-settings.ts'

const schemaKeys = ['refreshToken', 'hideDeviceIds', 'debug']

describe('findUnknownSettings', () => {
  it('suggests the closest setting for a typo', () => {
    expect(findUnknownSettings({ hideDeviceId: [] }, schemaKeys)).toEqual([
      'Not a Ring setting, ignored: hideDeviceId (did you mean hideDeviceIds?)',
    ])
  })

  it('has no suggestion when nothing is close', () => {
    expect(findUnknownSettings({ banana: 1 }, schemaKeys)).toEqual([
      'Not a Ring setting, ignored: banana',
    ])
  })

  it('is silent for known keys, Homebridge keys and code-only keys', () => {
    expect(
      findUnknownSettings(
        {
          platform: 'Ring',
          name: 'Ring',
          _bridge: {},
          refreshToken: 'x',
          debug: true,
          externalPorts: { start: 1, end: 2 },
          controlCenterDisplayName: 'x',
        },
        schemaKeys,
      ),
    ).toEqual([])
  })

  it('does not look inside nested objects', () => {
    expect(
      findUnknownSettings({ externalPorts: { bogus: 1 } }, schemaKeys),
    ).toEqual([])
  })

  it('accepts every real setting in config.schema.json', () => {
    const keys = readSchemaKeys()
    expect(keys).toContain('refreshToken')
    expect(
      findUnknownSettings(
        Object.fromEntries(keys!.map((key) => [key, 1])),
        keys!,
      ),
    ).toEqual([])
  })
})
