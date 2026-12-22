import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildStatusFile,
  classifyConnectError,
  getPluginVersion,
  readStatusFile,
  statusFileName,
  writeStatusFile,
  type StatusDevice,
} from '../status-file.ts'

const device: StatusDevice = {
  locationName: 'Home',
  name: 'Front Door',
  deviceType: 'sensor.contact',
  id: 'abc',
  isCamera: false,
  status: 'in-homekit',
}

describe('status-file', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'homebridge-ring-status-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('builds a successful status', () => {
    const now = new Date('2026-01-02T03:04:05.000Z')
    expect(
      buildStatusFile({
        pluginVersion: '1.2.3',
        result: 'ok',
        devices: [device],
        now,
      }),
    ).toEqual({
      writtenAt: '2026-01-02T03:04:05.000Z',
      pluginVersion: '1.2.3',
      lastConnect: { at: '2026-01-02T03:04:05.000Z', result: 'ok' },
      devices: [device],
    })
  })

  it('keeps the previous devices on a failure, or an empty list', () => {
    const previous = buildStatusFile({
        pluginVersion: '1',
        result: 'ok',
        devices: [device],
      }),
      failed = buildStatusFile({
        pluginVersion: '1',
        result: 'unreachable',
        message: 'Ring could not be reached',
        previous,
      })
    expect(failed.devices).toEqual([device])
    expect(failed.lastConnect.result).toBe('unreachable')
    expect(
      buildStatusFile({ pluginVersion: '1', result: 'error' }).devices,
    ).toEqual([])
  })

  it('classifies errors and never copies the error text', () => {
    expect(
      classifyConnectError(new Error('Refresh token is not valid. secret')),
    ).toEqual({
      result: 'token-rejected',
      message: 'Ring rejected the refresh token',
    })
    expect(
      classifyConnectError(
        new Error('Failed to refresh Ring access token (HTTP 503).'),
      ).result,
    ).toBe('unreachable')
    expect(
      classifyConnectError(Object.assign(new Error('x'), { code: 'ENOTFOUND' }))
        .result,
    ).toBe('unreachable')
    expect(classifyConnectError(new Error('boom')).result).toBe('error')
    expect(classifyConnectError(undefined).result).toBe('error')
  })

  it('never puts token, email or password style text in the file', () => {
    const secretError = new Error(
        'Refresh token is not valid for me@example.com password=hunter2 token=eyJhbGciOi',
      ),
      { result, message } = classifyConnectError(secretError),
      status = buildStatusFile({
        pluginVersion: '1',
        result,
        message,
        devices: [device],
      }),
      text = JSON.stringify(status)
    expect(text).not.toMatch(/@|password|hunter2|eyJ|refreshToken/i)
    expect(Object.keys(status)).toEqual([
      'writtenAt',
      'pluginVersion',
      'lastConnect',
      'devices',
    ])
  })

  it('writes and reads back, tolerating missing and corrupt files', () => {
    expect(readStatusFile(dir)).toBeNull()
    const status = buildStatusFile({
      pluginVersion: '1',
      result: 'ok',
      devices: [device],
    })
    writeStatusFile(dir, status)
    expect(readStatusFile(dir)).toEqual(status)
    writeFileSync(join(dir, statusFileName), 'not json')
    expect(readStatusFile(dir)).toBeNull()
    writeFileSync(join(dir, statusFileName), '{"devices":1}')
    expect(readStatusFile(dir)).toBeNull()
    expect(readFileSync(join(dir, statusFileName), 'utf8')).toContain('devices')
  })

  it('reads the plugin version from package.json', () => {
    expect(getPluginVersion()).toMatch(/^\d+\.\d+\.\d+/)
  })
})
