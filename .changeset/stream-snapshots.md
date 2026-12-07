---
'homebridge-ring': patch
---

Take camera snapshots from the open stream when one is open (always-on streaming or motion detection from video), which is faster than Ring's snapshot service and works for cameras whose Ring snapshots fail. When no new snapshot can be loaded, show the last good one instead of an error, which the Home app displayed as No Response.
