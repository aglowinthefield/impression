---
"@aglowinthefield/impression": minor
---

When your agent's edit undoes something an earlier commit did for a reason, Claude Code and pi now tell you and the agent what that commit said, once per session. It reads your local git history, needs no sign-in and never blocks the edit. Turn it off with `"dejaVu": false` in your config or `IMPRESSION_DEJA_VU=0`.
`impression dejavu` shows the same for your uncommitted changes, and `impression dejavu <commit>` for a commit.
Impression now runs only the git on your PATH, never one in the folder it is working in.
