---
'ring-client-api': minor
'homebridge-ring': minor
---

Support locations, cameras and chimes shared with your account through Ring's user permissions (Standard and Advanced roles). These accounts used to fail with "does not have any associated locations". Shared cameras now support events, health and recordings, and notifications when the role allows them. Owned devices work as before. Adds `camera.getRecordingDownloadUrl()`, `isShared`, `canPerformOperation()` and `api.sharedDiscoveryIncomplete`.

Compatibility: several `ChimeHealth` and `CameraHealth` fields can now be `null`, because Ring doesn't report them for shared devices. Shared intercoms are not supported yet.
