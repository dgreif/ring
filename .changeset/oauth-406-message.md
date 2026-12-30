---
'ring-client-api': patch
---

Say that Ring refused the request, and to wait before retrying, when sign-in gets a `406 Not Acceptable` with no oauth error. The message used to ask the user to verify their email and password, which were never checked.
