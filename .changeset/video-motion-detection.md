---
'homebridge-ring': minor
---

Add experimental motion detection from video for wired cameras (`videoMotionDetection`, with `videoMotionSensitivity`). The plugin keeps a live stream open, compares a few small grayscale frames per second and reports motion to HomeKit alongside Ring's own motion alerts, so HomeKit Secure Video can record even when Ring's alerts are late or missing.
