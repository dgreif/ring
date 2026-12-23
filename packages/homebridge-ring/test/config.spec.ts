import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { API } from 'homebridge'
import {
  getSystemId,
  loginIdentity,
  readRefreshTokenBackup,
  saveRefreshTokenBackup,
  tokenFingerprint,
  updateHomebridgeConfig,
} from '../config.ts'

describe('config', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'homebridge-ring-config-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('loginIdentity gives both login steps the same device identity', () => {
    const first = loginIdentity(dir),
      second = loginIdentity(dir)

    expect(first).toEqual(second)
    expect(first.controlCenterDisplayName).toBe('homebridge-ring')
    expect(first.systemId).toBe(getSystemId(dir))
    expect(loginIdentity(undefined).systemId).toBeUndefined()
  })

  it('getSystemId persists a stable id and regenerates a corrupt one', () => {
    const systemId = getSystemId(dir)

    expect(systemId).toMatch(/^[0-9a-f]{64}$/)
    expect(getSystemId(dir)).toBe(systemId)

    writeFileSync(join(dir, '.ring.json'), 'not json')
    const regenerated = getSystemId(dir)
    expect(regenerated).not.toBe(systemId)
    expect(JSON.parse(readFileSync(join(dir, '.ring.json'), 'utf8'))).toEqual({
      systemId: regenerated,
    })
  })

  it('updateHomebridgeConfig only writes when the contents change', () => {
    const configPath = join(dir, 'config.json'),
      homebridge = { user: { configPath: () => configPath } } as API
    writeFileSync(configPath, 'token-a')

    expect(updateHomebridgeConfig(homebridge, (c) => c)).toBe(false)
    expect(updateHomebridgeConfig(homebridge, (c) => c.replace('a', 'b'))).toBe(
      true,
    )
    expect(readFileSync(configPath, 'utf8')).toBe('token-b')
  })

  it('tokenFingerprint is 8 hex characters and never contains the token', () => {
    const token = 'abcdef0123456789-secret-refresh-token',
      fingerprint = tokenFingerprint(token)

    expect(fingerprint).toMatch(/^[0-9a-f]{8}$/)
    expect(fingerprint).toBe(tokenFingerprint(token))
    expect(fingerprint).not.toBe(tokenFingerprint(token + 'x'))
    expect(token).not.toContain(fingerprint)
    expect(fingerprint).not.toContain(token)
  })

  it('saveRefreshTokenBackup writes both tokens with owner-only permissions and keeps the system id', () => {
    const systemId = getSystemId(dir)
    saveRefreshTokenBackup(dir, {
      refreshToken: 'token-b',
      replacedRefreshToken: 'token-a',
    })

    expect(JSON.parse(readFileSync(join(dir, '.ring.json'), 'utf8'))).toEqual({
      systemId,
      tokenBackups: [
        { refreshToken: 'token-b', replacedRefreshToken: 'token-a' },
      ],
    })
    expect(statSync(join(dir, '.ring.json')).mode & 0o777).toBe(0o600)
    expect(getSystemId(dir)).toBe(systemId)
    expect(readRefreshTokenBackup(dir, 'token-a')).toEqual({
      refreshToken: 'token-b',
      replacedRefreshToken: 'token-a',
    })
  })

  it('saveRefreshTokenBackup creates the file when there is none', () => {
    saveRefreshTokenBackup(dir, {
      refreshToken: 'token-b',
      replacedRefreshToken: 'token-a',
    })

    const saved = JSON.parse(readFileSync(join(dir, '.ring.json'), 'utf8'))
    expect(saved.systemId).toMatch(/^[0-9a-f]{64}$/)
    expect(statSync(join(dir, '.ring.json')).mode & 0o777).toBe(0o600)
  })

  it('readRefreshTokenBackup treats a missing backup as none, and a bad one as a problem', () => {
    const onProblem = vi.fn()

    expect(readRefreshTokenBackup(dir, 'token-a', onProblem)).toBeUndefined()
    writeFileSync(join(dir, '.ring.json'), '{"systemId":"abc"}')
    expect(readRefreshTokenBackup(dir, 'token-a', onProblem)).toBeUndefined()
    expect(onProblem).not.toHaveBeenCalled()

    writeFileSync(join(dir, '.ring.json'), 'not json')
    expect(readRefreshTokenBackup(dir, 'token-a', onProblem)).toBeUndefined()
    writeFileSync(
      join(dir, '.ring.json'),
      '{"tokenBackups":[{"refreshToken":"only-one"}]}',
    )
    expect(readRefreshTokenBackup(dir, 'token-a', onProblem)).toBeUndefined()
    expect(onProblem).toHaveBeenCalledTimes(2)
  })

  it('the settings-page login identity never carries a stored token', () => {
    saveRefreshTokenBackup(dir, {
      refreshToken: 'token-b',
      replacedRefreshToken: 'token-a',
    })

    expect(JSON.stringify(loginIdentity(dir))).not.toMatch(/token-[ab]/)
    expect(Object.keys(loginIdentity(dir)).sort()).toEqual([
      'controlCenterDisplayName',
      'systemId',
    ])
  })
})
