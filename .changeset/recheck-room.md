---
"@aglowinthefield/impression": patch
---

When your code changes, Impression checks the memories about it again. Many of those checks ran out of room before the model could answer, so they failed and were tried again every hour. They now get enough room to finish. If the model still can't give a usable answer after three tries, Impression leaves the memory as it was, and usually won't ask again until the memory or its files change.
