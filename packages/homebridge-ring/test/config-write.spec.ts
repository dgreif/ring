import {
  chmodSync,
  mkdtempSync,
  lstatSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as FsModule from 'fs'
import type { API } from 'homebridge'
import { accessSync, renameSync } from 'fs'
import { removeLeftoverTempFiles, updateHomebridgeConfig } from '../config.ts'

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>()
  return {
    ...actual,
    accessSync: vi.fn(actual.accessSync),
    renameSync: vi.fn(actual.renameSync),
  }
})

describe('updateHomebridgeConfig writing', () => {
  let dir: string, configPath: string, homebridge: API

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'homebridge-ring-write-'))
    configPath = join(dir, 'config.json')
    homebridge = { user: { configPath: () => configPath } } as API
    writeFileSync(configPath, 'token-a')
    chmodSync(configPath, 0o640)
  })
  afterEach(() => {
    vi.mocked(renameSync).mockClear()
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps a symlinked config.json and updates the file it points to', () => {
    const target = join(dir, 'real-config.json'),
      link = join(dir, 'linked-config.json')
    writeFileSync(target, 'token-a')
    symlinkSync(target, link)
    homebridge = { user: { configPath: () => link } } as API

    expect(updateHomebridgeConfig(homebridge, () => 'token-b')).toBe(true)

    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(readFileSync(target, 'utf8')).toBe('token-b')
  })

  it('swaps in a temporary file, keeps the file mode and leaves nothing behind', () => {
    expect(updateHomebridgeConfig(homebridge, () => 'token-b')).toBe(true)

    expect(renameSync).toHaveBeenCalledTimes(1)
    expect(readFileSync(configPath, 'utf8')).toBe('token-b')
    expect(statSync(configPath).mode & 0o777).toBe(0o640)
    expect(readdirSync(dir)).toEqual(['config.json'])
  })

  it.each(['EBUSY', 'EXDEV', 'EPERM'])(
    'falls back to a direct write when the rename fails with %s',
    (code) => {
      vi.mocked(renameSync).mockImplementationOnce(() => {
        throw Object.assign(new Error(code), { code })
      })

      expect(updateHomebridgeConfig(homebridge, () => 'token-b')).toBe(true)

      expect(readFileSync(configPath, 'utf8')).toBe('token-b')
      expect(statSync(configPath).mode & 0o777).toBe(0o640)
      expect(readdirSync(dir)).toEqual(['config.json'])
    },
  )

  it('writes a read-only file directly instead of replacing it', () => {
    vi.mocked(accessSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    }) // root can write anything, so fake the check

    updateHomebridgeConfig(homebridge, () => 'token-b')

    expect(renameSync).not.toHaveBeenCalled()
  })

  it('removes temporary files left by a crash, and nothing else', () => {
    writeFileSync(`${configPath}.123.tmp`, 'token-a')
    writeFileSync(`${configPath}.backup`, 'keep')

    removeLeftoverTempFiles(configPath)

    expect(readdirSync(dir).sort()).toEqual([
      'config.json',
      'config.json.backup',
    ])
  })
})
