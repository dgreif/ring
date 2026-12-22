---
'homebridge-ring': patch
---

Keep a backup copy of the newest Ring login token (and the one it replaced) in the plugin's `.ring.json` file, readable only by its owner. If config.json still holds the older token at startup, for example because a save failed or the settings page wrote an old config back, the plugin uses the newer token and tries to fix config.json.
