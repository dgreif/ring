---
'ring-client-api': patch
---

Back off when Ring cannot be reached: retries of a request that got no response now wait 5 seconds, then twice as long each time up to 60 seconds including jitter, instead of retrying every 5 seconds for as long as the outage lasts.
