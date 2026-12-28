# Using Impression

Follow the [quick start](../README.md#quick-start) on each machine. To use [your own server](self-hosting.md#run-with-docker), sign in to it first.

## Agent plugins

Run `npx @aglowinthefield/impression setup` to add or repair plugins. They use Node.js 22 or later and your saved sign-in, so leave tokens out of your agent's settings.

<details>
<summary>Choose agents, preview changes, or install and update plugins by hand</summary>

Setup selects every agent it finds. You can change the selection or specify agents on the command line:

```sh
npx @aglowinthefield/impression setup --dry-run
npx @aglowinthefield/impression setup --agent claude,omp
npx @aglowinthefield/impression setup --yes
```

`--dry-run` previews the changes. `--agent` accepts a comma-separated list of `claude`, `codex`, `pi`, and `omp`. `--yes` takes every agent setup finds.

You can rerun setup. It removes hooks and tool entries that older versions installed to avoid running them twice. Before editing a config file, it saves a copy as `<file>.impression-backup-<timestamp>`.

If an installation fails, setup prints the commands to run by hand. The plugins include their own copy of Impression, so update them through the agent.

### Claude Code

```sh
claude plugin marketplace add aglowinthefield/impression
claude plugin install impression@impression
```

Run `claude plugin update impression@impression` or turn on automatic updates for the marketplace in `/plugin`.

### Codex

```sh
codex plugin marketplace add aglowinthefield/impression
codex plugin add impression@impression
```

Trust the hooks in `/hooks` before starting work. Update with `codex plugin marketplace upgrade impression`, then trust the hooks again.

### pi

```sh
pi install npm:@aglowinthefield/impression
```

Setup adds the same package to `~/.pi/agent/settings.json`. Update with `pi update --extensions`.

### oh-my-pi

```sh
npx @aglowinthefield/impression setup --agent omp
```

Setup runs `omp install npm:@aglowinthefield/impression`. It also registers the bundled Model Context Protocol (MCP) server in `~/.omp/agent/mcp.json` because oh-my-pi extensions can't register one themselves.

</details>

## Session privacy

Claude Code and Codex send the transcript at session end. In pi and oh-my-pi, the extension also sends new conversation text after a turn once about 3,000 characters have accumulated. What it sends includes the questions agents ask you in a form in Claude Code, Codex and pi, with the options and your answer. A form with a question marked secret stays on your machine, and so do forms Impression doesn't recognize, including the ones oh-my-pi's own `ask` tool shows. [Backfill](#learn-from-past-sessions) leaves form answers out.

Set `IMPRESSION_SESSION` when you launch an agent to change what runs in that session:

| Value | What happens |
| --- | --- |
| `read` | The agent gets memories without uploading the session transcript. Prompt searches still send text, and [checks for outdated memories](development.md#check-memories-against-code) can still send committed files. |
| `off` | The hooks and pi extension do nothing. An agent can still start a separate tool server. |

Neither setting excludes a transcript from a later [backfill](#learn-from-past-sessions).

The server clears the text of a transcript after 30 days, at the next daily cleanup, whether or not any memories were learned from it. Your memories stay, and so does a record of the session: its repo, agent, commit, times, and the files it touched in other repos. A backfill piece that hasn't been processed yet, for example because the budget ran out, keeps its text until it is, even past 30 days.

<details>
<summary>Send project instructions to avoid saving rules twice</summary>

To have the extractor skip rules you've already written in `AGENTS.md` and `CLAUDE.md`, set `IMPRESSION_SEND_INSTRUCTIONS=1` or `"sendInstructions": true` in your config. This sends both project and global instructions with extraction requests.

The server limits the text, removes secrets it recognizes, and doesn't store the instructions. The option is off by default.

</details>

## Manage your memories

The [dashboard](https://impression.quest) shows what Impression saved and how often your agents received each memory. It opens on the Village, a map where each project is a village and each memory a house; the Memories tab has the full list. Use **Share with team** to share a project memory. Only you can edit it or make it private again.

In **Memories**, choose **Next session** and a repo to preview the memories an agent would get starting at its root. Editing a memory here changes the saved copy. The preview uses the default 800-token budget and doesn’t count as a use. A subdirectory, a different budget or a prompt search can change what the agent receives.

<details>
<summary>Change what gets saved, manage memories in the terminal, or turn off notices</summary>

Impression saves memories automatically when the model's confidence meets your threshold. Change it in **Settings** (default: `0.7`). You can also ask your agent to search for a memory, add one, or flag one that looks wrong.

To use the terminal, accept the optional command during setup or run `npm i -g @aglowinthefield/impression`. Update it with `impression update`. If you switch Node versions with a version manager, you may need to install the command again.

Run commands from your repo. For example, to save a project convention and look it up:

```sh
impression status
impression add "The warehouse importer expects the CSV header 'adress'."
impression search "warehouse CSV"
impression list
impression dashboard
```

To change a memory, use its eight-character ID from `list` or `search`. Choose the command that fits:

```sh
impression edit 3f2a91c0 "Only the legacy warehouse importer needs 'adress'."
impression keep 3f2a91c0
impression retire 3f2a91c0
```

- `add` saves a memory for this project. Add `--user` for preferences that apply across projects.
- `keep` clears a warning that the memory may be out of date. `retire` stops offering it to agents but keeps its history.
- A commit can break a memory that gives a reason or a limit without saying why. Impression then keeps the memory's words and tells your next agent that the two disagree. Use `keep` if the memory is right, or `retire` if the change was meant. The **Memories** tab has a button for each. Only the memory's author can settle it. It settles itself when the code follows the memory again.
- `dashboard` opens the current project in your browser. `status` checks your sign-in and repo access.

At session start or on your next prompt, Impression tells you what it saved, updated, or retired. Each notice appears once per machine. To hide them, set `IMPRESSION_SHOW_CHANGES=0` or `"showChanges": false` in your config.

</details>

### Sign-in and settings

<details>
<summary>Check the saved token, change servers, or identify machines</summary>

`impression login` saves your server URL and token in `~/.config/impression/config.json` (mode `0600`), or under `$XDG_CONFIG_HOME` if set. `IMPRESSION_URL` and `IMPRESSION_TOKEN` override the file. The default server is `https://impression.quest`.

Each request identifies the client and machine. **Settings** shows where each token was last used, including attempts with a revoked token. Set `IMPRESSION_MACHINE` to a useful name when the hostname doesn't identify the machine, for example in a container.

</details>

## Earlier commits an edit undoes

Somebody raised a timeout because slow uploads failed. A year later an agent sets it back. In Claude Code and pi, Impression notices, shows you a line, and tells the agent what the earlier commit said:

> Impression remembers upload.js:2: Ben had changed it the other way on 10 January 2025, "Give uploads a minute. Large exports from slow connections died at 10 s."

It never blocks or changes an edit, and going back is often right. Each commit is mentioned once per session, and only if its message gives a reason.

Check your uncommitted changes, or a commit, from the terminal:

```sh
impression dejavu
impression dejavu HEAD~1
```

This reads your local git history. It sends nothing to the server and works without signing in.

<details>
<summary>What it looks at, how long it takes, and how to turn it off</summary>

It speaks when a change puts back text that was replaced or removed, takes out lines that were added as a fix, or turns a number back the way it came. It skips releases, formatting, generated files, files over 1 MB, Markdown, and commits less than a day old.

An edit waits at most one second. If a file's history takes longer, Impression leaves that file alone for the rest of the session. It doesn't see edits an agent makes through shell commands; `impression dejavu` does.

To turn it off, set `IMPRESSION_DEJA_VU=0` or `"dejaVu": false` in your config. The command keeps working.

</details>

## Learn from past sessions

Backfill learns from past pi, Claude Code, and Codex sessions in this repo, including subdirectories and worktrees. Preview the cost and remaining budget with `--dry-run`:

```sh
impression backfill --dry-run
impression backfill
```

The second command asks before uploading conversations. Without a terminal it requires `--yes`.

<details>
<summary>Choose sessions, check progress, or undo a backfill</summary>

If you accept the offer during setup, backfill runs in the background. Check progress with `impression status`.

By default, Impression takes the newest 50 sessions that started in the last 30 days. Change the selection with `--since YYYY-MM-DD`, `--limit N`, `--agents pi,claude,codex`, or `--repo PATH`. It skips sessions changed in the last hour, sessions the hooks already sent, and parts it already processed.

Impression splits conversations into roughly 55,000-character pieces. The server checks which pieces are new and estimates the cost. The client sends the oldest pieces that fit the budget, three at a time, and retries a failed piece once. Failed attempts count towards the cost and the budget.

If a run stops, rerun it to pick up where it left off. `impression backfill --undo` retires **all** memories from backfills in this repo, not only the last run.

The [server](self-hosting.md#configuration) sets the model and lifetime budget per person ($10 by default). Pieces are checked against it by estimate, so a run can end a few cents over. Each memory starts at the last commit before its session so Impression can check it against newer code.

Only one backfill runs per repo at a time. Lock and progress files live under `~/.config/impression/backfill/`. To read logs from another location, override the matching directory:

| Agent | Default directory | Override |
| --- | --- | --- |
| pi | `~/.pi/agent/sessions` | `IMPRESSION_BACKFILL_PI_DIR` |
| Claude Code | `~/.claude/projects` | `IMPRESSION_BACKFILL_CLAUDE_DIR` |
| Codex | `~/.codex/sessions` | `IMPRESSION_BACKFILL_CODEX_DIR` |

</details>

## Move memories between servers

Export everything you can see, or limit the export to one project:

```sh
impression export > memories.json
impression export --project github.com/acme/app > app.json
```

Load the file with `impression import memories.json` on the destination.

<details>
<summary>Transfer to another server without signing out, and check what moves</summary>

The JSON file contains active, retired, and superseded memories, including file references, concept names, and timestamps. It contains no sessions or embeddings. The summary goes to standard error.

To target a different server without changing your saved sign-in, set the URL and token for one command:

```sh
IMPRESSION_URL=https://impression.example IMPRESSION_TOKEN=imp_... impression import memories.json
```

Imported memories become yours and keep their IDs, text, status, history links, and timestamps. The server removes secrets it recognizes and computes new embeddings. It makes no other model calls during import.

The next [grouping run](self-hosting.md#group-memories-by-topic) rebuilds concepts.

The server skips and counts memories it already has, exact copies of your live memories in the same project, and memories in projects you can't access. Teammates import their own shared memories. If the import stops, rerun it to load the rest.

Even an admin token can't export another person's private memories. To move a whole server, use `pg_dump` and `pg_restore` instead.

</details>

## Troubleshooting

<details>
<summary>Missing memories, sign-in errors, keyword-only search, or failed extraction</summary>

- **No memories appear.** Run `npx @aglowinthefield/impression status` in the repo. Check [GitHub app access](https://impression.quest/start#repos) and, in Codex, `/hooks`.
- **"Impression hasn't loaded any memories for over an hour."** The server is down or you're offline. Your agents keep working without memories. This shows at most once a day.
- **401 invalid token.** Check the server URL and any environment overrides. Run `impression login --github` or ask your server operator for a replacement token.
- **Search reports keyword results only.** The embedding provider failed. The [server operator](self-hosting.md#local-embeddings) can fill in missing embeddings after restoring the provider.
- **Extraction returns 502.** Check the server's model credentials and retry extraction. The server may already have the transcript, which it keeps for about 30 days.

</details>
