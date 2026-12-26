---
"@aglowinthefield/impression": minor
---

When your code proves a memory wrong, Impression now also looks at the most similar one that doesn't say which files it's about. Nothing checked those before. If the same code shows it's wrong too, it gets flagged as possibly stale, with the file and the line that gave it away. If it's right after all, clear the flag and it won't be asked about this way again.

When you undo a replacement in Activity, the memory it brings back now shows that too.
