import { describe, expect, it } from 'vitest'
import {
  applyDeviceAction,
  buildRows,
  cleanHideDeviceIds,
  getDevicePickerView,
  hideDeviceId,
  previewHidden,
  showDeviceId,
} from '../device-picker.ts'
import { buildStatusFile, type StatusDevice } from '../status-file.ts'

const device = (
    id: string,
    name = id,
    status: StatusDevice['status'] = 'in-homekit',
  ): StatusDevice => ({
    locationName: 'Home',
    name,
    deviceType: 'sensor.contact',
    id,
    isCamera: false,
    status,
  }),
  devices = [
    device('a', 'Front Door'),
    device('b', 'Lamp'),
    device('c', 'X', 'unsupported'),
  ]

describe('device-picker', () => {
  it('hide adds once, keeps order and unknown ids', () => {
    expect(hideDeviceId(['old', 'b'], 'a')).toEqual(['old', 'b', 'a'])
    expect(hideDeviceId(['a', 'old'], 'a')).toEqual(['a', 'old'])
    expect(hideDeviceId([], 'a')).toEqual(['a'])
  })

  it('hide and show do not change the list they are given', () => {
    const ids = ['a']
    hideDeviceId(ids, 'b')
    showDeviceId(ids, 'a')
    expect(ids).toEqual(['a'])
  })

  it('show removes every copy and keeps the rest in order', () => {
    expect(showDeviceId(['x', 'a', 'unknown', 'a'], 'a')).toEqual([
      'x',
      'unknown',
    ])
    expect(showDeviceId(['x'], 'a')).toEqual(['x'])
  })

  it('applyDeviceAction picks the right change', () => {
    expect(applyDeviceAction([], 'hide', 'a')).toEqual(['a'])
    expect(applyDeviceAction(['a'], 'show', 'a')).toEqual([])
  })

  it('cleanHideDeviceIds tolerates a missing or odd setting', () => {
    expect(cleanHideDeviceIds(undefined)).toEqual([])
    expect(cleanHideDeviceIds('a')).toEqual([])
    expect(cleanHideDeviceIds(['a', 1, null, 'b'])).toEqual(['a', 'b'])
  })

  it('builds rows with the right action for each device', () => {
    expect(
      buildRows(devices, ['b']).map((r) => [r.id, r.inHiddenList, r.action]),
    ).toEqual([
      ['a', false, 'hide'],
      ['b', true, 'show'],
      ['c', false, null],
    ])
  })

  it('previews what will be hidden', () => {
    expect(previewHidden(devices, ['b', 'a'])).toBe(
      'Will be hidden: Front Door, Lamp (listed in Hide Device ID, applied after you save and restart Homebridge)',
    )
    expect(previewHidden(devices, [])).toBe(
      'Will be hidden: nothing from this list',
    )
    expect(previewHidden(devices, ['gone'])).toContain(
      '1 saved ID matches no device in the last list and is kept',
    )
  })

  it('getDevicePickerView applies a change and reports the result', () => {
    const status = buildStatusFile({
        pluginVersion: '1',
        result: 'ok',
        devices,
      }),
      view = getDevicePickerView(status, {
        hideDeviceIds: ['gone'],
        change: { action: 'hide', id: 'a' },
      })
    expect(view.hideDeviceIds).toEqual(['gone', 'a'])
    expect(view.rows[0]).toMatchObject({ id: 'a', action: 'show' })
    expect(view.preview).toContain('Front Door')

    expect(
      getDevicePickerView(status, {
        hideDeviceIds: ['a'],
        change: { action: 'bogus', id: 'a' },
      }).hideDeviceIds,
    ).toEqual(['a'])
  })

  it('getDevicePickerView copes with no status file', () => {
    expect(getDevicePickerView(null, {})).toMatchObject({
      hideDeviceIds: [],
      hasStatus: false,
      rows: [],
    })
  })
})
