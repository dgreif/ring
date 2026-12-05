---
"ring-client-api": patch
---

Close the push notification receiver in `RingApi.disconnect()`. Before, each disconnected `RingApi` left its receiver's socket to the push server open and reconnecting, so a client that recreates `RingApi` periodically built up receivers and connections.
