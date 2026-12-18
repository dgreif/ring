// Endpoints used for devices shared with this account through Ring's User
// Permissions (Standard or Advanced roles).  The legacy clients_api device
// endpoints answer 404 for those devices, so these use the v3 endpoints that
// the Ring app uses instead.
import type {
  CameraEvent,
  CameraEventOptions,
  CameraEventResponse,
  CameraHealth,
  DingKind,
  EventHistoryEvent,
  EventHistoryResponse,
  SharedDeviceData,
  SharedDeviceHealth,
} from './ring-types.ts'
import type { RingRestClient } from './rest-client.ts'
import { deviceInfoApi, evmApi } from './rest-client.ts'
import { logDebug } from './util.ts'

function isMissing(value: unknown) {
  return value === null || value === undefined
}

function parseBatteryPercentage(value: unknown) {
  // Categories such as 'unknown' or 'good' are not levels
  const level =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())
        ? Number(value)
        : NaN

  return Number.isFinite(level) ? level : null
}

/**
 * device_info/v3 can report a battery level only as `health.battery_percentage`
 * (and `second_battery_percentage`), without the legacy `battery_life` fields
 * that RingCamera reads.  Copies numeric percentages into the missing legacy
 * fields.  Legacy values are never overridden, and nothing is derived from
 * category strings.
 */
export function normalizeSharedDeviceBattery(
  device: SharedDeviceData,
): SharedDeviceData {
  const health = device.health as SharedDeviceHealth | undefined,
    level = parseBatteryPercentage(health?.battery_percentage),
    secondLevel = parseBatteryPercentage(health?.second_battery_percentage),
    normalized = { ...device }

  if (level !== null && isMissing(device.battery_life)) {
    normalized.battery_life = level
  }
  if (secondLevel !== null && isMissing(device.battery_life_2)) {
    normalized.battery_life_2 = secondLevel
  }
  if (
    health &&
    (level !== null || secondLevel !== null) &&
    isMissing(health.battery_present)
  ) {
    // A reported percentage shows a battery is present.  Without this, a
    // level of 0 would read as "no battery" in getBatteryLevel, hiding a dead
    // battery.
    normalized.health = { ...health, battery_present: true }
  }

  return normalized
}

/**
 * Maps an event from the v3 event history to the legacy CameraEvent shape.
 * `ding_id` is a Number, which loses precision for 19 digit ids just like the
 * legacy endpoint does.  Use `ding_id_str`.
 */
export function mapHistoryEventToCameraEvent(
  event: EventHistoryEvent,
): CameraEvent {
  return {
    created_at: event.start_time,
    cv_properties: {
      detection_type: event.cv?.detection_type ?? null,
      person_detected: event.cv?.person_detected ?? null,
      stream_broken: event.cv?.stream_broken ?? null,
    },
    ding_id: Number(event.event_id),
    ding_id_str: event.event_id,
    doorbot_id: Number(event.source_id),
    favorite: event.is_favorite,
    kind: event.event_type as DingKind,
    recorded: false,
    recording_status: event.recording_status as CameraEvent['recording_status'],
    state: event.state as CameraEvent['state'],
  }
}

/**
 * Fetches events for the given devices from the v3 event history, in the
 * shape returned by the legacy events endpoints.
 */
export async function getEventsFromHistory(
  restClient: RingRestClient,
  sourceIds: (number | string)[],
  options: CameraEventOptions = {},
): Promise<CameraEventResponse> {
  const { limit, kind, state, favorites, olderThanId, pagination_key } =
      options,
    params = new URLSearchParams({ source_ids: sourceIds.join(',') }),
    paginationKey = pagination_key ?? olderThanId

  if (state) {
    // The v3 history uses different state values (e.g. timed_out, completed)
    logDebug(
      `The "${state}" state filter is not supported for shared devices and was ignored`,
    )
  }
  if (limit !== undefined) {
    params.set('limit', String(limit))
  }
  if (kind) {
    params.set('event_types', kind)
  }
  if (favorites !== undefined) {
    params.set('favorites', String(favorites))
  }
  if (paginationKey) {
    params.set('pagination_key', paginationKey)
  }

  const response = await restClient.request<EventHistoryResponse>({
    url: evmApi(`history/devices?${params.toString()}`),
  })

  return {
    events: (response.events || []).map(mapHistoryEventToCameraEvent),
    meta: { pagination_key: response.pagination_key || '' },
  }
}

/**
 * Maps the health included with v3 device data to the legacy health shape.
 * Values the v3 data doesn't include are null or 'unknown', never made up.
 */
export function mapSharedDeviceHealth(
  id: number,
  health: SharedDeviceHealth,
): CameraHealth {
  return {
    id,
    wifi_name: health.wifi_name ?? null,
    battery_percentage:
      health.battery_percentage === undefined
        ? null
        : String(health.battery_percentage),
    battery_percentage_category: health.battery_percentage_category ?? null,
    battery_voltage: health.battery_voltage ?? null,
    battery_voltage_category: health.battery_voltage_category ?? null,
    latest_signal_strength: health.rssi ?? null,
    latest_signal_category: health.rssi_category ?? null,
    average_signal_strength: health.rssi ?? null,
    average_signal_category: health.rssi_category ?? null,
    firmware: health.firmware_version_status ?? health.firmware_version ?? null,
    updated_at: health.last_update_time
      ? new Date(health.last_update_time * 1000)
          .toISOString()
          .replace(/\.\d{3}Z$/, '+00:00')
      : null,
    wifi_is_ring_network: health.wifi_is_ring_network ?? null,
    packet_loss_category: health.packet_loss_category ?? null,
    packet_loss_strength: health.packet_loss ?? null,
    transformer_voltage: health.transformer_voltage,
    ext_power_state: health.ext_power_state,
  }
}

/**
 * Health for a shared device, from the health included with its v3 device data
 */
export async function getSharedDeviceHealth(
  restClient: RingRestClient,
  id: number,
) {
  const { device } = await restClient.request<{
    device?: { health?: SharedDeviceHealth }
  }>({
    url: deviceInfoApi(`devices/${id}`),
  })

  if (!device?.health || !Object.keys(device.health).length) {
    throw new Error(`Ring did not return health data for device ${id}`)
  }

  return mapSharedDeviceHealth(id, device.health)
}
