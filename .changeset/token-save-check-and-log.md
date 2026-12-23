---
'homebridge-ring': patch
---

Check at startup that config.json can be written and say so plainly if it cannot (new Ring login tokens could not be saved). After saving a new token, read config.json back to confirm it is there, and log a short fingerprint of the token (never the token itself) when one is loaded or saved.
