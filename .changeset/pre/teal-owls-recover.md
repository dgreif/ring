---
'ring-client-api': patch
'homebridge-ring': patch
---

Recover Ring sessions and location discovery after transient auth errors; retry transient startup failures with bounded backoff and clean up failed connections.
