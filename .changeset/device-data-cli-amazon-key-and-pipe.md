---
"ring-client-api": patch
---

Fix `ring-device-data-cli` (Data Discovery) for accounts without Amazon Key, such as UK accounts, where `fetchAmazonKeyLocks()` returns a 404 and the CLI exited before printing any data. Also wait for stdout to drain before exiting, so the JSON is no longer cut off at 64 KB when the output is piped (for example to `tee`).
