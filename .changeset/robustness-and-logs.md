---
'homebridge-ring': patch
---

A device that fails to set up is now skipped with a clear log line, instead of stopping every other device from registering. Its cached tile is kept.

A value update that throws no longer risks crashing Homebridge; one line is logged instead and the last value stays.

Location mode switches answer a Home app request straight away with a communication error when Ring has not reported a mode yet, instead of waiting forever.

Clearer logs: pruned services keep the device name, failed commands say which device and setting failed, a one-line summary is logged per location at startup, and camera snapshots log once when they start failing and once when they recover.

Thermostat and temperature sensor readings are kept inside the range HomeKit allows, and a missing reading keeps the last value, so HAP no longer warns about illegal values.
