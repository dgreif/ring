---
'homebridge-ring': patch
'ring-client-api': patch
---

Return rejected hub commands to callers so Homebridge can restore the value Ring last reported instead of leaving an accessory on a value that never took effect.
