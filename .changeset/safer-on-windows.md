---
"@aglowinthefield/impression": patch
---

A security fix, mostly for Windows: setup and update no longer run programs that a repo brings along, and a server can't start one when you sign in. Run setup and updates from outside any repo you don't trust.
Sign-in stops if a server sends you anywhere but GitHub's own page to enter your code.
