---
'ring-client-api': patch
'homebridge-ring': patch
---

Save rotated refresh tokens as soon as they appear (not only after device discovery succeeds), log instead of crashing when config.json cannot be written, give a clear error for a corrupted saved token, and load the offline/blocked snapshot images when the install path contains spaces.
