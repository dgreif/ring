---
'homebridge-ring': minor
---

Add an optional `retryConnectMinutes` setting (off by default). When Ring answers with a server error (5xx) as Homebridge starts, the plugin tries again by itself with a growing wait instead of staying disconnected until a restart. A retry starts from the newest saved refresh token. It never retries when Ring rejects the saved token.
