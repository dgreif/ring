import type { StatusDevice, StatusFile } from './status-file.ts'

/** Adds an id to the hidden list. The order is kept, an id already there is not added twice, and every other entry stays. */
export function hideDeviceId(hideDeviceIds: string[], id: string): string[] {
  return hideDeviceIds.includes(id)
    ? [...hideDeviceIds]
    : [...hideDeviceIds, id]
}

/** Removes an id (every copy of it) from the hidden list. Every other entry stays, in order, including ids no known device uses. */
export function showDeviceId(hideDeviceIds: string[], id: string): string[] {
  return hideDeviceIds.filter((existing) => existing !== id)
}

export type DevicePickerAction = 'hide' | 'show'

export function applyDeviceAction(
  hideDeviceIds: string[],
  action: DevicePickerAction,
  id: string,
): string[] {
  return action === 'hide'
    ? hideDeviceId(hideDeviceIds, id)
    : showDeviceId(hideDeviceIds, id)
}

/** The saved setting may be missing or hold something odd. Only text entries are used. */
export function cleanHideDeviceIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((x): x is string => typeof x === 'string')
    : []
}

export interface DeviceRow extends StatusDevice {
  /** True when the id is in the hidden list (so the device will not be in HomeKit after a restart) */
  inHiddenList: boolean
  /** What the button on this row does. Unsupported devices have no button because Ring devices the plugin cannot handle are never in HomeKit anyway. */
  action: DevicePickerAction | null
}

export function buildRows(
  devices: StatusDevice[],
  hideDeviceIds: string[],
): DeviceRow[] {
  return devices.map((device) => {
    const inHiddenList = hideDeviceIds.includes(device.id)
    return {
      ...device,
      inHiddenList,
      action:
        device.status === 'unsupported' ? null : inHiddenList ? 'show' : 'hide',
    }
  })
}

/** The one-line summary of what the hidden list will do after the next restart. */
export function previewHidden(
  devices: StatusDevice[],
  hideDeviceIds: string[],
): string {
  const hidden = devices.filter((d) => hideDeviceIds.includes(d.id)),
    unknown = hideDeviceIds.filter((id) => !devices.some((d) => d.id === id)),
    extra = unknown.length
      ? `; ${unknown.length} saved ${unknown.length === 1 ? 'ID matches' : 'IDs match'} no device in the last list and ${unknown.length === 1 ? 'is' : 'are'} kept`
      : ''

  if (!hidden.length) {
    return `Will be hidden: nothing from this list${extra}`
  }

  return `Will be hidden: ${hidden.map((d) => d.name).join(', ')} (listed in Hide Device ID, applied after you save and restart Homebridge)${extra}`
}

export interface DevicePickerRequest {
  hideDeviceIds?: unknown
  change?: { action?: unknown; id?: unknown }
}

/** Everything the settings page needs, in one answer. Used by the settings server. */
export function getDevicePickerView(
  status: StatusFile | null,
  request: DevicePickerRequest,
) {
  let hideDeviceIds = cleanHideDeviceIds(request.hideDeviceIds)
  const { action, id } = request.change ?? {}

  if ((action === 'hide' || action === 'show') && typeof id === 'string') {
    hideDeviceIds = applyDeviceAction(hideDeviceIds, action, id)
  }

  const devices = status?.devices ?? []
  return {
    hideDeviceIds,
    hasStatus: Boolean(status),
    rows: buildRows(devices, hideDeviceIds),
    preview: previewHidden(devices, hideDeviceIds),
  }
}
