---
'homebridge-ring': patch
---

When saving a new Ring login token, replace every copy of the old token in config.json (for example if it appears in two places), not just the first one.
