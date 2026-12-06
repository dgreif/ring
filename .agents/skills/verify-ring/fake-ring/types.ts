export interface FakeHub {
  locationId: string
  asset: {
    uuid: string
    kind: string
    doorbotId: number
    onBattery: boolean
    status: 'online' | 'offline'
  }
  docs: any[]
}

export interface FakeScenario {
  description: string
  locations: any[]
  ringDevices: {
    doorbots: any[]
    stickup_cams: any[]
    authorized_doorbots: any[]
    chimes: any[]
    base_stations: any[]
    beams_bridges: any[]
    other: any[]
  }
  hubs: FakeHub[]
  /**
   * Locations and devices shared with the account through Ring's User
   * Permissions (Standard or Advanced roles). Like the real Ring cloud, the
   * fake only returns them from the v3 location_info and device_info
   * endpoints, and the legacy clients_api per-device endpoints (health,
   * events, settings, lights, sirens) answer 404 for them. Subscribing to
   * their dings and motions works, as it does for an Advanced role.
   */
  sharedLocations?: any[]
  sharedDevices?: any[]
  locationModes: Record<string, { mode: string; readOnly: boolean }>
}
