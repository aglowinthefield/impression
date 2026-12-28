# Run your own Impression server

## Run with Docker

**Updating a server you already run?** Versions from before the [30-day limit](#old-transcripts) kept transcripts for good. After the update, the first signed-in request clears the text of every transcript older than 30 days, except backfills still waiting to be processed. It can't be undone. To keep a copy, run this **before** you update:

```sh
copy=~/impression-transcripts-$(date +%Y%m%d-%H%M%S).sql
(umask 077; docker compose exec -T postgres pg_dump -U impression -t sessions -t eval_turns impression > "$copy") &&
  test -s "$copy" && echo "Saved $copy"
```

**If it doesn't print `Saved`, don't update yet.** The copy failed. Without Compose, replace `docker compose … impression` with `pg_dump "$DATABASE_URL" -t sessions -t eval_turns`.

The copy holds private conversations. Only your account can read it, and it's outside the repo so it can't be committed or built into an image. To read it, load it into an empty database with `psql`. Delete it when you no longer need it.

By default, Impression uses paid services: OpenAI for search and Anthropic to extract and check memories. For local models, see [Ollama settings](#local-embeddings).

Set `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` in your environment, then run these commands from the repo root:

```sh
docker compose up -d --build --wait
docker compose exec api admin token:create me
```

Compose starts Postgres with pgvector and the API. The API applies migrations and serves the dashboard at [localhost:3000](http://localhost:3000).

The second command prints an admin token once. Keep it private and use it to sign in to the dashboard.

With Node.js 22 or later, replace `imp_...` with that token and sign in **before** running setup:

```sh
npx @aglowinthefield/impression login --url http://localhost:3000 --token imp_...
npx @aglowinthefield/impression setup
```

The [agent plugins](using-impression.md#agent-plugins) use the saved server and token. To work with teammates, [enable GitHub sign-in](#github-sign-in) rather than sharing your admin token. To run the API from source, follow the [development guide](development.md).

### Connect to Postgres from another machine

Compose publishes Postgres only on `127.0.0.1:54329`. Containers on the Compose network can still use `postgres:5432`.

If another machine needs access, allow only trusted clients through your firewall. To also listen on a private network, put this in `docker-compose.override.yml` beside `docker-compose.yml`. Replace `10.8.0.1` with the server's private address and set `PG_PASSWORD` to a strong, URL-safe password.

```yaml
services:
  postgres:
    ports: ["10.8.0.1:54329:5432"]
    environment:
      POSTGRES_PASSWORD: ${PG_PASSWORD:?set PG_PASSWORD}
  api:
    environment:
      DATABASE_URL: postgres://impression:${PG_PASSWORD:?set PG_PASSWORD}@postgres:5432/impression
```

On an existing database, the environment variable won't change the password. Before applying the override, run `docker compose exec postgres psql -U impression -c '\password impression'` and enter the same password. Then run `docker compose up -d`.

### Run admin commands

This guide shows commands such as `admin waitlist list` as you would run them inside the container. From your own machine, use one of these forms:

```sh
docker compose exec api admin waitlist list
fly ssh console -C "admin waitlist list"
```

The image no longer includes pnpm. If you run from a source checkout instead, replace `admin` with `pnpm --filter @impression/api`.

## Configuration

Set these variables in the API process. [Docker Compose](../docker-compose.yml) passes the provider keys, embedding provider, model, dimensions, and Ollama URL to the API. Add other variables you need to `api.environment` before recreating the container.

<details>
<summary>Database, port, model, and budget settings</summary>

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | [Local Postgres](../.env.example) | Postgres connection string. Compose sets this to its `postgres` service. |
| `PORT` | `3000` | API and dashboard port. |
| `EMBEDDING_PROVIDER` | `openai` | Requires `OPENAI_API_KEY`. Use `ollama` for local embeddings. |
| `LLM_PROVIDER` | `anthropic` | Requires `ANTHROPIC_API_KEY`. Use `ollama` for local text generation. |
| `EMBEDDING_MODEL` | `text-embedding-3-small` | Set explicitly for Ollama. |
| `LLM_MODEL` | `claude-haiku-5-5` | Set explicitly for Ollama. |
| `DREAM_MODEL` | `claude-sonnet-5-5` | Groups memories by topic. Defaults to `LLM_MODEL` with Ollama. |
| `BACKFILL_MODEL` | `claude-sonnet-5-5` | Extracts memories from past sessions. Defaults to `LLM_MODEL` with Ollama. |
| `BACKFILL_BUDGET_USD` | `10` | Lifetime backfill budget per person, in US dollars. Unusually long replies can pass it by up to $0.18 with the default model, and duplicate checks can add a little more. |
| `EMBEDDING_DIMENSIONS` | `768` in Compose | Ollama requires this value to match the database column. |
| `OLLAMA_URL` | `http://localhost:11434` | Compose uses `http://host.docker.internal:11434` instead. |
| `EMBEDDING_MIN_SIMILARITY` | `0.45` for Ollama | Ollama search threshold. OpenAI uses `0.3`. [Test the threshold](development.md#evaluate-search) when changing models. |

</details>

### Local embeddings

<details>
<summary>Configure Ollama, fill in missing embeddings, or switch models</summary>

With Ollama running on the host, run `ollama pull nomic-embed-text`. Put these settings in `.env` next to `docker-compose.yml`:

```ini
EMBEDDING_PROVIDER=ollama
EMBEDDING_MODEL=nomic-embed-text
```

Run `docker compose up -d --build api`. This changes search only. To use Ollama for extraction too, set `LLM_PROVIDER=ollama` and `LLM_MODEL` in the API environment.

If the embedding provider was unavailable, keyword search still finds memories saved without a vector. Once the provider works, run `admin db:reembed` in the API environment. It only fills missing vectors.

Don't mix embedding models in one database. To move from local Ollama to OpenAI, restore a data-only `pg_dump` into a migrated database, excluding the `drizzle` schema. Keep `api_tokens`: sign-in uses it to refuse a name someone else has used. In the destination, set `embedding` to null on `memories` and `proposals`, then run `admin db:reembed` with `EMBEDDING_PROVIDER=openai`.

</details>

### Group memories by topic

<details>
<summary>Regroup memories, filter by concept, or adjust the schedule</summary>

Impression calls this process dreaming. It groups one person's project memories into concepts, leaving out practices and other people's private memories. A group keeps its ID if most members stay together and keeps its name for small changes.

The **Memories** tab lists concepts and the last grouping time. Choose **Regroup** to run it now, or run `admin db:dream <project-key-or-name> <owner>`.

To regroup via the API, use `POST /api/dream?project=<key>`. List concepts with `GET /api/dream?project=<key>` and filter by concept with `GET /api/memories?concept=<id>`. Use `none` to find ungrouped memories.

Scheduled runs happen at most once a day per person and project, for anyone who has saved a memory there, and only if a memory changed. If you only see teammates' memories, use **Regroup**. A new project gets its first run once it has eight memories. A run handles up to 1,500 memories; scheduled runs skip a larger project, and **Regroup** says why it can't run. Manual and failed runs count as that day's run. If a project has at least twice as many memories as its last successful run grouped, say after an import, it runs again without waiting, unless a run has failed since. **Regroup** never waits.

`dream_runs` records changes and costs. Set `DREAM_SCHEDULE=off` to stop scheduled runs.

</details>

## Run on Neon

<details>
<summary>Connect the API to a managed Postgres database</summary>

Any Postgres database with the `vector` extension works. On [Neon](https://neon.com), set `DATABASE_URL` to the pooled connection string. The database owner can run the migration that creates the extension.

From a checkout with Node.js 22 or later, pnpm, and the provider keys set, run:

```sh
pnpm install
pnpm build
pnpm --filter @impression/api db:migrate
pnpm --filter @impression/api exec tsx src/index.ts
```

</details>

## Run on Fly

<details>
<summary>Deploy the API and dashboard and set up automatic deploys</summary>

Use the [Dockerfile](../Dockerfile) with a Postgres database such as [Neon](#run-on-neon). Replace the example app name, connection string, and keys:

```sh
fly launch --copy-config --no-deploy --name my-impression
fly secrets set DATABASE_URL='postgres://...neon.tech/neondb?sslmode=require' OPENAI_API_KEY=sk-... ANTHROPIC_API_KEY=sk-ant-...
fly deploy
fly ssh console -C "admin token:create me"
```

Sign in with `impression login --url https://my-impression.fly.dev --token imp_...`. The [Fly configuration](../fly.toml) keeps one machine running so the session-start hook doesn't time out on a cold start.

For automatic deploys, store a deploy token from `fly tokens create deploy -a my-impression` in the `FLY_API_TOKEN` repository secret. The [CI workflow](../.github/workflows/ci.yml) deploys server changes on `main` after checks pass.

</details>

## Get an email when the server is down

The [`status` workflow](../.github/workflows/status.yml) asks the server for `/health` every hour. If it gets no good answer for about 5 minutes, the run fails and GitHub emails you. To use it in your fork, turn on the workflow under **Actions**, then add the repository variable `HEALTH_URL`, such as `https://impression.example/health`.

GitHub emails whoever last edited the `cron` line, or turned the workflow back on. To check that it reaches you, set `HEALTH_URL` to an address that fails and wait for the next scheduled run.

The check never touches the database, so it misses a server that is up but has lost its database.

## GitHub sign-in

<details>
<summary>Register a GitHub App and choose who can sign in</summary>

Without GitHub sign-in, the server accepts API tokens only. To enable it, create a **GitHub App** with read-only Metadata permission. Enable Device Flow, turn off "Request user authorization (OAuth) during installation", and set the callback to `https://<host>/auth/github/callback`.

| Variable | What to set |
| --- | --- |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | Set both credentials from the app. |
| `GITHUB_ALLOWED_ACCOUNTS` | Required comma-separated list of GitHub users and organizations. People who can use an installation on a listed account can sign in. |
| `GITHUB_APP_SLUG` | The app slug, so approved users can follow an install link. |
| `PUBLIC_URL` | Public origin for callbacks. Set this behind a proxy if the request origin differs. |

People can now choose **Sign in with GitHub** in the dashboard or run `impression login --github --url https://<host>`. Both create an `imp_` token named after the GitHub login. Signing in again replaces the previous browser token but leaves command-line tokens on other machines alone.

The server encrypts GitHub tokens with a key derived from `GITHUB_CLIENT_SECRET`. Rotating it signs everyone out.

</details>

### Waitlist

<details>
<summary>List, approve, or remove people</summary>

People without access join the waitlist instead of getting a token when they sign in. The waitlist tracks the GitHub account ID, current login, and public email if available. Signing in again shows the date they joined.

Run the command you need, replacing `alice` or `bob` with a GitHub login:

```sh
admin waitlist list
admin waitlist approve alice
admin waitlist remove bob
```

The list shows waiting accounts first, oldest first. The `waitlist-waiting` [Grafana alert](../ops/grafana/alerts.json) stays active while anyone waits.

Approval prints the public email. Impression sends no email, so contact approved users yourself.

Approval follows the GitHub account through renames. It covers one person, who still needs access to at least one app installation.

Removing them signs them out at their next access check, normally within 10 minutes, unless `GITHUB_ALLOWED_ACCOUNTS` still grants access. Their data stays on the server. You can approve them again without restarting it.

</details>

### Who sees what

Project and personal memories are private by default. Only the author can edit, delete, share, or unshare a memory. Sharing never includes the session.

<details>
<summary>Project access, sharing, and admin tokens</summary>

People can reach repos through any app installation they can use, even if another installation granted sign-in. A `path:` project belongs to its first user. Inaccessible projects return 404.

The server checks GitHub at most once every 10 minutes per person and uses the last answer during outages. An expired GitHub session returns 401. Sign in again to refresh it.

Choose **Share with team** or send `PATCH /api/memories/:id` with `{"scope":"team"}` to share a project memory. Everyone with project access can read it.

Tokens from `token:create` can reach every project but can't read other people's private memories through the API. Reserve them for the operator.

</details>

### Old transcripts

Once a transcript is 30 days old, counted from its upload, the next daily cleanup clears its text. There is no setting to change that. This applies whether or not extraction ran or succeeded. Memories stay, and so does the session's row. The exception is anything uploaded with `"source":"backfill"`, which includes every agent conversation: it keeps its text until its extraction has finished, even past 30 days.

`GET /api/sessions/:id` still returns a cleared session, with `transcriptChars` at 0. Extracting it returns 410, except for an already extracted backfill piece: that returns the memories it saved, as they are now.

Prompts and replies uploaded for rating with `impression eval push`, a command that no longer exists, are deleted on the same schedule. Their 30 days run from the first upload, even if a later push replaced the text.

The cleanup runs at most once a day, after a signed-in request, so a server nobody uses keeps old text until somebody does. Your database backups and history also keep the deleted text until they expire.

### Existing servers

This release keeps the `eval_turns` and `memory_ratings` tables for older servers, but [deletes turns older than 30 days](#old-transcripts), and a later migration will drop both tables. Back them up securely before you update if you want to keep those private conversations or ratings, since `impression export` does not include them.

<details>
<summary>Check GitHub projects after updating</summary>

Run the migrations, then replace every old process promptly. The previous version still works on this schema, but does not check repository ids. Rolling back does not undo renames or remove data.

GitHub projects follow the repository id through renames and transfers. Update your clone's remote too. Transferring a repo shares its team memories with the new team. Personal memories still belong to their authors. If a login changed too, see the ownership procedure below.

A project created before the update, by an old process, or with an admin token may have no id. A current member who saved a memory or uploaded a session while the project existed under that name can usually link it by using Impression while signed in. Other members may see “not found” until then. Earlier sign-in names count unless shared with a manual token. Sessions from before the project existed and agent session ids do not count. Check immediately after updating and again after a week.

**List unlinked GitHub projects** and how many memories each holds:

```sql
SELECT p.id, p.key, count(m.id) AS memories
FROM projects p LEFT JOIN memories m ON m.project_id = p.id
WHERE lower(p.key) LIKE 'github.com/%' AND p.repo_id IS NULL
GROUP BY p.id ORDER BY p.key;
```

If nobody qualifies, only admin tokens wrote there, or the repo moved before linking, verify the original repo independently with a trusted contributor or historical records. Do not rely on the current name alone. Check the numeric `id` of that verified repository with `gh api repos/OWNER/REPO --jq .id`.

**Link one verified project** using the project UUID from the list and the positive GitHub repo id:

```sql
UPDATE projects SET repo_id = <repo-id>
WHERE id = '<project-uuid>' AND lower(key) LIKE 'github.com/%'
  AND repo_id IS NULL AND <repo-id> BETWEEN 1 AND 9007199254740991
RETURNING key, repo_id;
```

Expect one row. At the next successful GitHub check (normally within ten minutes of use), the project follows the verified repo if its name is free. If another project or a duplicate backfill piece blocks it, stop and review both histories with their owners. Never merge, delete or overwrite a binding just to clear a conflict. A deleted and recreated repo has a different id. It must not inherit the old team's data. Keep the original binding; use a distinct name for the replacement. If you cannot verify an original repo, leave the project unlinked.

</details>

<details>
<summary>Transfer ownership or process an old review queue</summary>

To move memories from a token name to a GitHub login or handle a rename, run `admin owner:rename <old-name> <new-login>`.

Have the person sign in under the new login before you run it. If you move memories to a login first, sign-in refuses that login until you give it to their account, as below.

Memories belong to a name, so sign-in refuses a GitHub login that an API token or another GitHub account has already used on the server, even if that token is revoked or that account now has another login. It also refuses a login that has memories, sessions, webhooks or settings under it with no record of who held it, as after restoring a database without `api_tokens`. Someone who signed in under the login before keeps it, unless an active API token has it or another account has used it too.

Names are matched ignoring case, but `owner:rename` needs the exact spelling. To list the spellings in use:

```sql
SELECT DISTINCT owner FROM (
  SELECT owner FROM memories UNION SELECT owner FROM sessions UNION SELECT owner FROM webhooks
  UNION SELECT owner FROM eval_turns UNION SELECT owner FROM memory_ratings UNION SELECT owner FROM user_settings
  UNION SELECT owner FROM concepts UNION SELECT owner FROM dream_runs
  UNION SELECT principal FROM memory_serves UNION SELECT principal FROM usage_events
  UNION SELECT principal FROM memory_events
) o WHERE lower(owner) = lower('<login>');
```

Stop the API and workers and let outstanding requests finish before either procedure. With Compose, use `docker compose run --rm api admin owner:rename ...` while the API is stopped. On Fly, run the command on a maintenance machine with the same image and database settings. Restart the API and workers when done.

**Free a name** for whoever signs in with it next. Run `admin owner:rename --free <login>`. In one transaction it moves each spelling's data and account to a new name it checks is unused, revokes all the old tokens and moves them off the login. Keep the archive names it prints. Never reuse an archive name, even when freeing the same login again.

**Give a name to an account**, with everything saved under it. Only do this if the data is that person's. `<github-id>` is the `id` at `https://api.github.com/users/<login>`. If a spelling differs from the login, move it to the login with `owner:rename` too.

```sql
INSERT INTO users (github_id, login) VALUES (<github-id>, '<login>')
  ON CONFLICT (github_id) DO UPDATE SET login = excluded.login;
UPDATE api_tokens SET name = name || ' (revoked ' || gen_random_uuid() || ')', revoked_at = coalesce(revoked_at, now())
  WHERE lower(name) = lower('<login>')
  AND user_id IS DISTINCT FROM (SELECT id FROM users WHERE github_id = <github-id>);
UPDATE users SET login = login || ' (archived ' || gen_random_uuid() || ')'
  WHERE lower(login) = lower('<login>') AND github_id <> <github-id>;
```

If your server used the old review queue, preview pending proposals with `admin db:accept-backlog --dry-run`. Omit `--dry-run` to accept proposals at or above their owner's confidence threshold and drop those below.

`--limit N` processes the oldest N. Failed checks leave proposals pending, and three consecutive failures stop the run.

</details>

## Keep separate memories for an agent's end users

For an agent such as a support bot, run a separate instance.

<details>
<summary>Identify people, save conversations, and delete a person's data</summary>

Create a token for the agent with `admin token:create rabbit`. Use `agent:rabbit` as its project key. Only manual tokens can use `agent:` projects or send the `X-Impression-End-User` header.

Send `X-Impression-End-User: 42` on every request for person `42`. The request acts as `rabbit/42` and sees only that person's memories plus team memories. Without the header the request acts as the agent itself.

- Use a stable ID of 1 to 128 ASCII letters, digits, `.`, `_`, `:`, or `-`. Invalid IDs return 400. GitHub tokens with this header get 403.
- Token names can't contain `/`. Rotate a token by creating another with the same name to retain access to the same people.

### Save a conversation

Set `URL` to the server origin and `TOKEN` to the agent token. When the conversation goes idle, upload it, then set `SESSION_ID` to the returned `id` before the second call:

```sh
curl -X POST "$URL/api/sessions" -H "Authorization: Bearer $TOKEN" -H 'X-Impression-End-User: 42' \
  -H 'Content-Type: application/json' \
  -d '{"project":{"key":"agent:rabbit"},"source":"backfill","transcript":"user: ...\nassistant: ..."}'
```

```sh
curl -X POST "$URL/api/sessions/$SESSION_ID/extract" -H "Authorization: Bearer $TOKEN" -H 'X-Impression-End-User: 42'
```

Uploads with the header or an `agent:` project require `"source":"backfill"` or return 400. Repeating the upload returns the stored copy. `extractedAt` stays null until extraction finishes.

Retry failed extractions or ones that stalled for more than 15 minutes. Repeating a completed extraction returns the memories it saved, as they are now.

The extractor looks for lasting preferences, plans, circumstances, and corrections the person shared. It returns `memories: [{ id, content, confidence, replaces }]`. `replaces` identifies the previous memory or is null for a new one.

Extraction uses `BACKFILL_MODEL` with a lifetime limit per person of $1 or `BACKFILL_BUDGET_USD`, whichever is lower. Long replies can pass it by a few cents each, for at most three conversations at once. At the limit, extraction returns 402 with `spentUsd` and leaves the conversation stored but unprocessed. The scheduler never groups `agent:` projects.

### Use or delete a person's memories

Send the person's header with `GET /api/core?project=agent:rabbit` at the start of a conversation and `POST /api/search` with `{"query":"...","project":"agent:rabbit"}` during a turn.

To share a memory with every person, create it without the header and change its scope to `team`. Requests with the header can't create, share, edit, or delete team memories.

**Deletion is permanent.** Keep point-in-time recovery enabled. On Neon, set history retention to at least seven days.

Send `DELETE /api/end-user` with the person's header to delete their memories in every status, conversations, extraction results, ratings, settings, concepts, dream runs, evaluation turns, and webhooks. The server deletes them in one transaction and returns counts. A second request returns zeros.

An extraction already in progress either finishes before deletion or finds no conversation and writes nothing. Usage records retain the owner name, model, and token counts but no text. Deletion doesn't reset the spending limit.

</details>
