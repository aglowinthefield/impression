---
"@aglowinthefield/impression": minor
---

The server now clears the text of your conversations after 30 days, at the next daily cleanup, whether or not it learned any memories from them. It used to keep them for good. Your memories stay. The exception is a past conversation you sent with `impression backfill` that hasn't been processed yet, for example because the budget ran out. It keeps its text until it has been, even past 30 days. Prompts and replies you once uploaded with `impression eval push` are deleted too, 30 days after you first uploaded them.

If you run your own server, updating it clears every transcript older than 30 days, except those unfinished backfills, and that can't be undone. To keep a copy, follow the first step of the [self-hosting guide](https://github.com/aglowinthefield/impression/blob/main/docs/self-hosting.md#run-with-docker) before you update.
