import { describe, expect, it } from 'vitest'
import { getBanner, renderBannerText } from '../status-banner.ts'
import { buildStatusFile, type StatusDevice } from '../status-file.ts'

const at = '2026-01-02T03:04:05.000Z',
  now = new Date(at),
  device = (id: string): StatusDevice => ({
    locationName: 'Home',
    name: id,
    deviceType: 'sensor.contact',
    id,
    isCamera: false,
    status: 'in-homekit',
  }),
  format = (iso: string) => `T(${iso})`

describe('getBanner', () => {
  it('asks for a restart when there is no status yet', () => {
    expect(getBanner(null)).toEqual({
      level: 'info',
      text: 'No connection recorded yet. Restart Homebridge after saving.',
    })
  })

  it('reports a good connection with the device count', () => {
    const banner = getBanner(
      buildStatusFile({
        pluginVersion: '1',
        result: 'ok',
        devices: [device('a'), device('b')],
        now,
      }),
    )
    expect(banner.level).toBe('success')
    expect(renderBannerText(banner, format)).toBe(
      `Connected at T(${at}), 2 devices`,
    )
  })

  it('uses the singular for one device', () => {
    const banner = getBanner(
      buildStatusFile({
        pluginVersion: '1',
        result: 'ok',
        devices: [device('a')],
        now,
      }),
    )
    expect(renderBannerText(banner, format)).toContain('1 device')
    expect(renderBannerText(banner, format)).not.toContain('1 devices')
  })

  it('tells the user to generate a new token when Ring rejects it', () => {
    const banner = getBanner(
      buildStatusFile({ pluginVersion: '1', result: 'token-rejected', now }),
    )
    expect(banner).toMatchObject({ level: 'danger', at })
    expect(renderBannerText(banner, format)).toBe(
      'Ring rejected your token: click Generate New Refresh Token',
    )
  })

  it('reports Ring being unreachable with the time', () => {
    const banner = getBanner(
      buildStatusFile({ pluginVersion: '1', result: 'unreachable', now }),
    )
    expect(banner.level).toBe('warning')
    expect(renderBannerText(banner, format)).toBe(
      `Ring could not be reached at T(${at})`,
    )
  })

  it('reports other failures', () => {
    const banner = getBanner(
      buildStatusFile({ pluginVersion: '1', result: 'error', now }),
    )
    expect(banner.level).toBe('danger')
    expect(renderBannerText(banner, format)).toContain('failed at T(')
  })
})
