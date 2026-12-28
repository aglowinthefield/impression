---
"@aglowinthefield/impression": patch
---

Checking memories that mention files in deeply nested folders no longer slows down the server.

When someone makes a shared memory private or deletes it permanently, teammates no longer see the topics and areas that used it. Their other memories stay available under Uncategorized until the next grouping. Topics and areas that use teammates' memories may change names when Impression regroups them.

If you run Impression with Docker Compose, Postgres now listens only on `127.0.0.1:54329` on the host. See the self-hosting guide to connect from another machine.
