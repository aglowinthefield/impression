---
"@aglowinthefield/impression": patch
---

Signing in with a GitHub login that another account or an API token has already used on the server is refused, so memories saved under a name stay with whoever saved them. If you signed in under that login before, you keep it.
Requests made for an agent's end user can't import team memories.
A webhook limited to one project no longer gets a memory that has since moved out of that project or become a practice, or the earlier text of one that wasn't in the project then.
`impression import` links a replaced memory only to a newer one that is yours and in the same project.
Requests to the server are limited to 16 MB, or 32 MB for `impression eval push`, above the largest the CLI sends.
Webhook signing secrets (`whsec_...`) are scrubbed from memories and session transcripts before they're stored.
