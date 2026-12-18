// Battery and power fields of a wired (USB) Indoor Cam shared with the account,
// as returned by device_info/v3.  Taken from a real, sanitized response.  The
// camera has no battery, but still reports battery_life: 100, and there is no
// settings.power_mode, ext_power_state or transformer data.  Like the real
// camera, it has siren_status but no led_status.
import { stickupCamera } from './ring-devices.ts'

/** A copy of `object` without `key` */
export function omit<T extends object>(object: T, key: keyof T) {
  return Object.fromEntries(
    Object.entries(object).filter(([k]) => k !== key),
  ) as Omit<T, typeof key>
}

export const sharedWiredIndoorCam = {
  // The real camera reports siren_status but no led_status (it has no light)
  ...omit(stickupCamera, 'led_status'),
  id: 6101,
  kind: 'stickup_cam_mini',
  description: 'Shared Indoor Cam',
  location_id: 'loc-shared-001',
  owned: false,
  operation_set: '4234',
  battery_life: 100,
  external_connection: false,
  settings: omit(stickupCamera.settings, 'power_mode'),
  health: {
    battery_percentage_category: 'unknown',
    battery_voltage_category: 'unknown',
    second_battery_percentage_category: 'unknown',
    second_battery_voltage_category: 'unknown',
    battery_error: false,
    firmware_version: '24.0.4',
    firmware_version_status: 'Up to Date',
    last_update_time: 1796689313,
    network_connection_value: 'wifi',
    rssi: -25,
    rssi_category: 'good',
  },
}
