---
"@aglowinthefield/impression": minor
---

If memories haven't loaded for over an hour, Impression now tells you when you start a session in pi, Claude Code or Codex, at most once a day. Until now it stayed quiet and your agents worked without them.

A slow server no longer holds up starting pi. After 2 seconds the session goes on, and the memories follow when they arrive.

`pi -p` always prints its answer now. When memories arrived late it could print nothing, and when the server didn't answer it could hang.
