import { describe, expect, it } from 'vitest'
import {
  buildSupportInfo,
  readPluginVersion,
  redactConfig,
} from '../homebridge-ui/support-info.ts'

const config = {
  platform: 'Ring',
  name: 'Ring',
  refreshToken: 'eyJSECRET-TOKEN-VALUE',
  email: 'me@example.com',
  Password: 'hunter2-PASSWORD',
  nested: {
    deep: { clientSecret: 'SECRET-123', ok: 1, apiToken: 'TOKEN-XYZ' },
    list: [
      { userEmail: 'a@b.co', keep: 'fine' },
      'contact@example.org',
      ['plain'],
      { passphrase: 'PASS-in-array' },
    ],
  },
  hideDoorbellSwitch: true,
}

describe('redactConfig', () => {
  it('replaces refreshToken with set or missing', () => {
    expect((redactConfig(config) as any).refreshToken).toBe('set')
    expect((redactConfig({ refreshToken: '' }) as any).refreshToken).toBe(
      'missing',
    )
    expect((redactConfig({}) as any).refreshToken).toBeUndefined()
    expect((redactConfig({ refreshToken: 5 }) as any).refreshToken).toBe(
      'missing',
    )
  })

  it('removes every secret string, including nested and in arrays', () => {
    const text = JSON.stringify(redactConfig(config))

    for (const secret of [
      'eyJSECRET',
      'me@example.com',
      'hunter2',
      'SECRET-123',
      'TOKEN-XYZ',
      'a@b.co',
      'contact@example.org',
      'PASS-in-array',
    ]) {
      expect(text).not.toContain(secret)
    }
  })

  it('keeps harmless settings and does not change the input', () => {
    const before = JSON.stringify(config),
      result = redactConfig(config) as any

    expect(result.platform).toBe('Ring')
    expect(result.hideDoorbellSwitch).toBe(true)
    expect(result.nested.deep.ok).toBe(1)
    expect(result.nested.list[0].keep).toBe('fine')
    expect(result.nested.list[2]).toEqual(['plain'])
    expect(JSON.stringify(config)).toBe(before)
  })

  it('handles null and primitives', () => {
    expect(redactConfig(null)).toBeNull()
    expect(redactConfig(3)).toBe(3)
    expect(redactConfig(undefined)).toBeUndefined()
  })
})

describe('buildSupportInfo', () => {
  it('builds a report without secrets', () => {
    const text = buildSupportInfo({
      pluginVersion: '1.2.3',
      nodeVersion: 'v24.0.0',
      platform: 'linux',
      arch: 'arm64',
      docker: true,
      config,
    })

    expect(text).toContain('homebridge-ring: 1.2.3')
    expect(text).toContain('Node.js: v24.0.0')
    expect(text).toContain('Platform: linux arm64')
    expect(text).toContain('Docker: yes')
    expect(text).toContain('"refreshToken": "set"')
    expect(text).not.toContain('hunter2')
    expect(text).not.toContain('me@example.com')
  })

  it('copes with a missing config', () => {
    expect(
      buildSupportInfo({
        pluginVersion: 'x',
        nodeVersion: 'x',
        platform: 'x',
        arch: 'x',
        docker: false,
        config: undefined,
      }),
    ).toContain('null')
  })
})

describe('readPluginVersion', () => {
  it('reads the version from package.json', () => {
    expect(readPluginVersion()).toMatch(/^\d+\.\d+\.\d+/)
  })
})
