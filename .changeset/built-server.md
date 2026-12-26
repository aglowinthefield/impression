---
"@aglowinthefield/impression": patch
---

The Docker image is smaller and runs the server directly with Node.js. Inside the container, use `admin` instead of `pnpm --filter @impression/api`, for example `admin token:create me`.
