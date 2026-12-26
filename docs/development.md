# Develop Impression

## Run locally

Use Node.js 22 or later, pnpm, and Docker. From the repo root, install dependencies and run the checks:

```sh
corepack enable
pnpm install
pnpm lint && pnpm typecheck && pnpm test
```

The API tests start the Compose `postgres` service on port `54329` if needed. They create and drop their own databases. To use another Postgres instance, set `DATABASE_URL` and use a role that can create databases with pgvector.

### Start the API and dashboard

Set `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` in your environment or [configure Ollama](self-hosting.md#configuration). Start Postgres, apply migrations, and create a local admin token:

```sh
docker compose -p impression up -d --wait postgres
pnpm --filter @impression/api db:migrate
pnpm --filter @impression/api token:create dev
pnpm dev
```

Save the token when it appears. The database stores only a hash.

The API listens on `http://localhost:3000`. `GET /health` is public. Send `Authorization: Bearer <token>` with `/api/*` requests.

For hot reload, run `pnpm --filter @impression/web dev` in another terminal. For a production build, run `pnpm build`.

<details>
<summary>Serve the built dashboard and try the local CLI</summary>

The API serves `packages/web/dist` at `/` when the directory exists. Set `WEB_DIR` to serve a different build.

The build also produces `packages/cli/dist/bin.js` and the npm bundle in `packages/impression/dist`. To try the local CLI, replace `imp_...` with your token:

```sh
node packages/cli/dist/bin.js login --url http://localhost:3000 --token imp_...
node packages/cli/dist/bin.js status
```

This changes the [saved sign-in](using-impression.md#sign-in-and-settings) your plugins use. To keep your usual sign-in, set `IMPRESSION_URL` and `IMPRESSION_TOKEN` for the local process instead.

</details>

### Change the schema

Edit [the Drizzle schema](../packages/api/src/db/schema.ts), run `pnpm --filter @impression/api db:generate`, and commit the migration in `packages/api/drizzle`.

## How agents use Impression

The Hono API owns storage, extraction, and checks against the code. The React dashboard, CLI, and Model Context Protocol (MCP) server talk to it over HTTP. The [agent plugins](using-impression.md#agent-plugins) bundle the CLI and MCP server.

The [project resolver](../packages/shared/src/project.ts) uses the normalized Git remote or, without a remote, the main checkout's path. Worktrees share a project. A memory can also apply only to a subdirectory.

<details>
<summary>Session start, prompt search, and agent tools</summary>

### Start a session

`impression hook session-start --agent <agent>` formats the response from `GET /api/core` for `claude`, `codex`, `gemini`, `cursor`, `copilot`, or `pi` (plain text). A missing or mismatched agent suppresses the hook so it doesn't run twice. Hooks exit successfully and stay quiet when the API is down.

The API ranks active memories by confidence and recency within a token budget (`budget`, default `800`). Practices take at most a quarter of that budget while other memories need room. Only practices learned in this project qualify.

### Match a prompt or search by hand

The [stdio MCP server](../packages/mcp/src/server.ts) offers `search`, `add`, and `flag`. Use `flag` when the code or the person contradicts a memory.

`POST /api/search` takes `query` and optional filters such as `project`, `path`, `scope`, `tag`, `status`, `limit`, and `minSimilarity`. The prompt hook searches with up to 2,000 characters, sets `strict: true`, and asks for up to five close matches.

Both `/api/core` and `/api/search` accept `session` and `agent`. The API records which memories reached agents in `memory_serves`. With a session ID, search omits memories that `/api/core` already sent to that session.

The search source is `search` by default, `prompt` for hooks, or `web` for dashboard queries, which don't count as agent use.

</details>

### Check memories against code

<details>
<summary>How the CLI and server spot and update outdated memories</summary>

A memory can refer to a file or symbol at a particular commit. After returning the session's memories, the CLI starts a background check at most once an hour per project. It keeps timestamps under `~/.config/impression/recheck/`.

When a file changes or loses a symbol, the CLI sends the relevant files as committed at `HEAD` and the commit SHA to `POST /api/memories/:id/recheck`. It checks up to 20 affected memories per run. It skips symlinks and defers memories tied to files with uncommitted changes.

The CLI also sends the messages (up to 10,000 characters) and diff (up to 20,000) of the commits that changed those files since the memory's commit. It leaves them out when git can't say exactly which commits those were, or when the messages don't fit.

The model sees at most 40,000 characters of file text per memory. It keeps, rewrites, or retires the memory without a review step. It only rewrites or retires a memory when the code contradicts it.

If the code breaks a memory that gives a reason and no commit message answers it, the memory [objects](specs/memories/objections.md) instead: its text stays, and agents are told the code no longer follows it until that is settled. From then on a check only asks whether the code follows the memory again. A check without the commits can't start an objection.

A rewrite preserves the previous version as history.

A memory without file references is never checked on its own. When a check rewrites or retires a memory, the server compares the same code with the most similar memory without any, and flags it if that code shows it wrong too. This [second look](specs/memories/second-look.md) happens once, after the CLI has its answer, and can only flag.

Only references verified in this checkout advance to `HEAD`. The API records outcomes and undo data in `memory_events`.

Failed checks change nothing. Conflicts with an edit or another check return 409.

</details>

### End a session

<details>
<summary>Transcript uploads and memory extraction</summary>

`impression hook session-end --agent <agent>` reads the agent's JSON from standard input and copies the transcript before returning. A background process extracts the user and assistant messages and posts them to `/api/sessions` with the project key and commit SHA. The upload gives up after two minutes.

The hook reads Claude Code, Codex, pi, Cursor, Gemini CLI, and Copilot CLI transcripts. The server keeps one copy of repeated chunks.

With `--extract`, the hook also asks the server to save memories from the transcript. The server checks for duplicates and saves memories that meet the author's [confidence threshold](using-impression.md#manage-your-memories).

</details>

## Evaluate search

`pnpm --filter @impression/api eval` calls the configured embedding provider and can incur charges. CI uses a fake embedder to catch ranking regressions.

<details>
<summary>Read the search results and compare models</summary>

Compare the share of queries with a hit in the first three results (`hit@3`), mean reciprocal rank (MRR), and off-topic results at each `minSimilarity`. The command also reports precision and recall for prompt searches and similarity scores for pairs of memories.

Earlier runs at 768 dimensions gave these results on the search fixture:

| Model | Threshold | Hit@3 | MRR | Paraphrase scores | Unrelated scores |
| --- | --- | --- | --- | --- | --- |
| `nomic-embed-text` | 0.45 | 1.00 | 0.94 | 0.76 to 0.91 | 0.37 to 0.45 |
| `text-embedding-3-small` | 0.25 | 1.00 | 0.92 | 0.68 to 0.85 | At most 0.14 |

Neither returned off-topic results at those thresholds. The duplicate check sends pairs scoring at least `0.4` to the language model for comparison. With `nomic-embed-text`, some unrelated pairs clear that threshold and cost an extra call.

</details>

## Evaluate memories

Run `impression eval push [path-substring]` to upload prompts from matching logs under `~/.pi/agent/sessions` along with the memories shown for each prompt. The server removes secrets it recognizes and keeps ratings private. Repeating the upload preserves your ratings.

<details>
<summary>Rate memories in the dashboard or check extraction in the terminal</summary>

In the dashboard's **Evals** tab:

- **Sessions** shows each prompt and its memories. Rate each memory Useful, Irrelevant, or Wrong. A Wrong rating offers to retire it.
- **Memories** shows how often agents received each memory, your ratings, and which memories never appeared.
- **Extraction** lets you mark memories Good or Junk. For junk, **Copy eval case** creates a case from the source transcript for [the extraction fixture](../packages/api/src/eval/extraction-fixture.ts).

For a terminal check, run `pnpm --filter @impression/api eval:extract` to test the model against fixture transcripts. This uses `LLM_PROVIDER` and can incur charges. To inspect local logs without dashboard ratings, run `pnpm --filter @impression/api eval:sessions [project] [--turns]`.

</details>
