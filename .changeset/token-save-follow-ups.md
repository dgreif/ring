---
'homebridge-ring': patch
---

Token saving: keep the file owner when running as root, leave a deliberately read-only config.json alone, write `.ring.json` safely, keep a separate token backup for each Ring account, and remove temporary files left behind by a crash.
