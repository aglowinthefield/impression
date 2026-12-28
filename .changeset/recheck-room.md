---
"@aglowinthefield/impression": patch
---

When your code changes, Impression checks the memories about it again. Many of those checks ran out of room before the model could answer, so they failed and were tried again every hour. They now get enough room to finish. If the model still can't give a usable answer after three tries, Impression leaves the memory as it was, and usually won't ask again until the memory or its files change. It checks your other memories first.

Saving memories from a session could run out of room in the same way, and then that session's memories were lost without a word. The check for memories you already have could too, which let in duplicates and left outdated memories in place. Both now have room to finish. A past session that still runs out during `impression backfill` is tried once more straight away, then counts as failed until you run the command again. The cost it shows now includes failed attempts.
