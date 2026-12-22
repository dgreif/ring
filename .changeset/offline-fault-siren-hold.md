---
'homebridge-ring': minor
---

Add an optional `showOfflineCameraFault` setting (off by default) that shows an offline camera as faulty in the Home app. The camera siren switch now holds a requested value for a few seconds so a status poll cannot flip it back mid-command, and shows Ring's real state straight away if the command fails.
