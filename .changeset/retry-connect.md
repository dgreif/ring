---
'homebridge-ring': minor
---

Add an optional `retryConnectMinutes` setting (off by default). When Ring cannot be reached as Homebridge starts, the plugin tries again by itself with a growing wait instead of staying disconnected until a restart. It never retries when Ring rejects the saved token.
