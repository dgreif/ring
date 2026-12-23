---
'homebridge-ring': patch
---

Save config.json through a temporary file that is then renamed into place, keeping the file's permissions, so an interrupted save cannot leave a half-written config. If that is not possible (for example a single file shared into Docker), fall back to writing the file directly as before.
