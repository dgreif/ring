// An account that owns nothing and has an Advanced role on a location owned
// by someone else (Ring's User Permissions). The legacy devices/v1/locations
// and clients_api/ring_devices endpoints return nothing for it, so only the
// v3 location_info and device_info endpoints reveal the location and devices.
import {
  doorbellCamera,
  stickupCamera,
} from '../../../../../packages/ring-client-api/test/fixtures/ring-devices.ts'
import {
  omit,
  sharedWiredIndoorCam,
} from '../../../../../packages/ring-client-api/test/fixtures/shared-indoor-cam-v3.ts'
import { userLocation } from '../../../../../packages/ring-client-api/test/fixtures/locations.ts'
import type { FakeScenario } from '../types.ts'

const locationId = 'loc-shared-001',
  shared = { owned: false, operation_set: '4234' }

export default function createScenario(): FakeScenario {
  return structuredClone({
    description:
      'Account with an Advanced role on a location ("Shared Home") owned by someone else. The location and its three cameras only appear in the v3 endpoints.',
    locations: [],
    ringDevices: {
      doorbots: [],
      stickup_cams: [],
      authorized_doorbots: [],
      chimes: [],
      base_stations: [],
      beams_bridges: [],
      other: [],
    },
    hubs: [],
    sharedLocations: [
      {
        ...userLocation,
        location_id: locationId,
        name: 'Shared Home',
        is_owner: false,
        operation_set: '4234',
      },
    ],
    sharedDevices: [
      {
        ...doorbellCamera,
        ...shared,
        id: 8001,
        kind: 'lpd_v2',
        description: 'Shared Door',
        location_id: locationId,
      },
      {
        // A wired Indoor Cam, as v3 reports it: battery_life 100 but no
        // battery level in health, and no power_mode
        ...sharedWiredIndoorCam,
        ...shared,
        id: 8002,
        description: 'Shared Hallway',
        location_id: locationId,
      },
      {
        // A battery camera that v3 reports only through health
        ...omit(stickupCamera, 'battery_life'),
        ...shared,
        id: 8003,
        kind: 'cocoa_camera',
        description: 'Shared Garage',
        location_id: locationId,
        external_connection: false,
        health: {
          ...stickupCamera.health,
          device_type: 'cocoa_camera',
          battery_percentage: 65,
          battery_percentage_category: 'good',
        },
      },
    ],
    locationModes: {
      [locationId]: { mode: 'disarmed', readOnly: false },
    },
  })
}
