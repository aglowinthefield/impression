---
"@aglowinthefield/impression": minor
---

An admin token can keep separate memories for each of an agent's users: send `X-Impression-End-User: <id>` with each request, file them under an `agent:<name>` project, and forget a user with `DELETE /api/end-user`.
