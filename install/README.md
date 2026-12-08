# Test build: HomeKit Secure Video and always-on streaming

A test build of this branch (HKSV, always-on streaming, motion detection from video and snapshots from the stream), version `15.0.0-beta.0-hksv.10`:

- `homebridge-ring-hksv.tgz`: the plugin. Its `ring-client-api` dependency
  points at the file below by commit URL.
- `ring-client-api-hksv.tgz`: the matching `ring-client-api`.

Install the plugin file in place of `homebridge-ring` to try the feature.
Remove this folder before opening a pull request.
