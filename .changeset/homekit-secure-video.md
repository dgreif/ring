---
'homebridge-ring': minor
'ring-client-api': minor
---

Add experimental HomeKit Secure Video (`enableHomeKitSecureVideo`) and always-on streaming for wired cameras (`alwaysOnStreaming`), which makes live view start immediately and lets HKSV recordings include the seconds before each event. `StreamingSession.startTranscoding` now returns a handle to stop that ffmpeg process, and accepts `endCallOnExit: false` so several consumers can share one call.
