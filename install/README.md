# Test build: HomeKit Secure Video and always-on streaming

A test build of this branch (HKSV, always-on streaming, motion detection from video and snapshots from the stream), version `15.0.0-beta.0-hksv.9`:

- `homebridge-ring-hksv.tgz`: the plugin. Its `ring-client-api` dependency
  points at the file below by commit URL.
- `ring-client-api-hksv.tgz`: the matching `ring-client-api`.

Install the plugin file in place of `homebridge-ring` to try the feature.
Remove this folder before opening a pull request.

To troubleshoot HomeKit Secure Video, create a `hksv-debug` folder in the
Homebridge storage folder (for example `/var/lib/homebridge/hksv-debug`).
While it exists, each recording is also saved there as an mp4, exactly as it
is sent to HomeKit. Delete the folder to stop saving recordings.
