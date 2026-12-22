---
'homebridge-ring': patch
---

Make the settings page login flow clearer. After linking an account it now says to click Save and restart the plugin (the token is not saved until you do). The login form has a Cancel button when a token already exists. Ring's own message is shown when it limits 2fa codes, instead of always saying to check the code.
