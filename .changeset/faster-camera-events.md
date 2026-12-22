---
'homebridge-ring': minor
---

Motion and doorbell events no longer wait more than 2 seconds for a snapshot. A snapshot request from HomeKit now waits briefly for one that is loading instead of failing or showing the previous picture.
