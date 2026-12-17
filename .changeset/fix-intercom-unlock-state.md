---
'homebridge-ring': patch
'ring-client-api': patch
---

Report Ring Intercom unlock failures to HomeKit and combine overlapping unlocks into one Ring command until a logical lock or timeout. Cancel obsolete unlock requests through the Ring API client.
