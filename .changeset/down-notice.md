---
"@aglowinthefield/impression": minor
---

When the Impression server hasn't answered for over an hour, you now see a line about it when you start a session in pi, Claude Code or Codex, at most once a day. It suggests running `impression status` from a folder you trust. Until now it stayed quiet and your agents worked without memories.

`pi -p` always prints its answer now. When memories arrived late it could print nothing, and when the server never answered it could hang.
