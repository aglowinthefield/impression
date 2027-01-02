# Changelog

What changed in each release of `@aglowinthefield/impression`, for people who use it. pi shows the new entries once, at the first session after an update.

## 0.16.0

### Minor Changes

- In pi, a small cloud in the footer shows when your prompt brings memories to mind: how many, and the start of the best match.

### Patch Changes

- The cloud in pi's footer also shows matches your session was given when it started.
- The Village map stays drawn while the view flies a long way on a crowded map.

## 0.15.0

### Minor Changes

- When the Impression server hasn't answered for over an hour, you now see a line about it when you start a session in pi, Claude Code or Codex, at most once a day. It suggests running `impression status` from a folder you trust. Until now it stayed quiet and your agents worked without memories.
- `pi -p` always prints its answer now. When memories arrived late it could print nothing, and when the server never answered it could hang.
- The server now clears the text of your conversations after 30 days, at the next daily cleanup, whether or not it learned any memories from them. It used to keep them for good. Your memories stay. The exception is a past conversation you sent with `impression backfill` that hasn't been processed yet, for example because the budget ran out. It keeps its text until it has been, even past 30 days. Prompts and replies you once uploaded with `impression eval push` are deleted too, 30 days after you first uploaded them.
- If you run your own server, updating it clears every transcript older than 30 days, except those unfinished backfills, and that can't be undone. To keep a copy, follow the first step of the [self-hosting guide](https://github.com/aglowinthefield/impression/blob/main/docs/self-hosting.md#run-with-docker) before you update.
- When your code proves a memory wrong, Impression now also looks at the most similar one that doesn't say which files it's about. Nothing checked those before. If the same code shows it's wrong too, it gets flagged as possibly stale, with the file that gave it away. If it's right after all, clear the flag and it won't be asked about this way again.
- When you undo a replacement in Activity, the memory it brings back now shows that too.
- The Village is warmer and brighter at night. Houses your agents used this week light the snow around them, so you can see from the whole valley which projects are busy.
- Lane signs, village names and the robin's words no longer cover a red flag, and signs keep clear of houses. A sign with no room waits until you zoom in, and so do the robin's words. Houses behind the robin's words no longer react to the mouse.
- A cat sleeps by the memory your agents used most this week.

### Patch Changes

- The Docker image is smaller and runs the server directly with Node.js. Inside the container, use `admin` instead of `pnpm --filter @impression/api`, for example `admin token:create me`.
- Impression now groups your memories by topic at most once a day in each project, which costs less if you run your own server. It used to do it again after every 20 changes. A new project still gets its first groups as soon as it has eight memories and a project that doubles in size gets new ones without waiting. The `DREAM_EVERY` setting is gone.
- You can use **Regroup** 10 times in 24 hours across all your projects. If grouping is already underway in a project, the dashboard tells you instead of starting another run.
- Grouping memories by topic works again for projects with several hundred of them. It used to run out of room and fail, over and over.
- When your code changes, Impression checks the memories about it again. Many of those checks ran out of room before the model could answer, so they failed and were tried again every hour. They now get enough room to finish. If the model still can't give a usable answer after three tries, Impression leaves the memory as it was, and usually won't ask again until the memory or its files change. It checks your other memories first.
- Saving memories from a session could run out of room in the same way, and then that session's memories were lost without a word. The check for memories you already have could too, which let in duplicates and left outdated memories in place. Both now have room to finish. A past session that still runs out during `impression backfill` is tried once more straight away, then counts as failed until you run the command again. The cost it shows now includes failed attempts.
- Checking memories that mention files in deeply nested folders no longer slows down the server.
- When someone makes a shared memory private or deletes it permanently, teammates no longer see the topics and areas that used it. Their other memories stay available under Uncategorized until the next grouping. Topics and areas that use teammates' memories may change names when Impression regroups them.
- If you run Impression with Docker Compose, Postgres now listens only on `127.0.0.1:54329` on the host. See the self-hosting guide to connect from another machine.
- Removed `impression eval push` and the Evals panel in Debug. If you run the command with an older CLI, the server tells you it no longer accepts pi logs for rating.

## 0.14.0

### Minor Changes

- In pi, the first prompt after a quiet spell no longer goes without its memories. When the server takes more than two seconds to wake, your prompt still starts on time and the memories follow while the agent works, unless you have moved on by then.

### Patch Changes

- Setup now tells you when an agent still needs installing instead of saying you're done, and exits with an error so a script can tell. On a server without GitHub sign-in it shows how to sign in with a token.
- An empty session, `impression list` and the dashboard show how to save your first decision. The dashboard also shows how to sign in to your own server with a token.
- The Memories filters and notes fit a phone screen, and a very long word no longer stretches the page.
- In the Village, Escape returns from a house to your search results. Press it again to clear the search.
- Undo no longer gets stuck when Impression groups memories or when you permanently delete a memory.
- Forgetting an end user no longer gets stuck if you delete or undo a memory at the same time.
- Search no longer uses outdated wording after a merge or when you edit a memory during import or indexing.
- Impression is more likely to remember a correction or a lasting rule without keeping the task that prompted it.
- A security fix, mostly for Windows: setup and update no longer run programs that a repo brings along, and a server can't start one when you sign in. Run setup and updates from outside any repo you don't trust.
- Sign-in stops if a server sends you anywhere but GitHub's own page to enter your code.
- If you run an Impression server, update it now for a security fix and check your GitHub projects in the self-hosting guide.

## 0.13.0

### Minor Changes

- Agents can flag a memory the code or you contradict, with the new `flag` tool. A flagged memory stays out of session start and per-prompt memories, and ranks lower in search with the reason as a warning, until you clear it with `impression keep`.
- The staleness check no longer clears a flag when it keeps a memory.
- Your agent now tells you, one line each, when Impression saves, updates or retires one of your memories in the repo you're working in. Turn it off with `"showChanges": false` in your config or `IMPRESSION_SHOW_CHANGES=0`.
- Conversations uploaded to an `agent:` project are read for what the person said about themselves (preferences, plans, circumstances, corrections), cost each person at most $1 in extraction, and the extract response lists the memories each conversation saved or updated.
- When your agent's edit undoes something an earlier commit did for a reason, Claude Code and pi now tell you and the agent what that commit said, once per session. It reads your local git history, needs no sign-in and never blocks the edit. Turn it off with `"dejaVu": false` in your config or `IMPRESSION_DEJA_VU=0`.
- `impression dejavu` shows the same for your uncommitted changes, and `impression dejavu <commit>` for a commit.
- Impression now runs only the git on your PATH, never one in the folder it is working in.
- An admin token can keep separate memories for each of an agent's users: send `X-Impression-End-User: <id>` with each request, file them under an `agent:<name>` project, and forget a user with `DELETE /api/end-user`.
- `impression export > memories.json` writes every memory you can see to one file, and `impression import memories.json` loads it into another server as your memories, history included. Set `IMPRESSION_URL` and `IMPRESSION_TOKEN` for the one call to import without signing out of your usual server.
- Answers you give in an agent's question form, in Claude Code, pi and Codex, can now become memories. Before, Impression only learned from what you typed as a message. It notes whether you used your own words, picked an option, or took what the agent recommended, so an agent's idea isn't remembered as yours. One-off answers like "yes, push it" are meant to stay out.
- Open Next session in Memories to see what an agent would get at the repo root and correct it before you start. Previews don’t count as uses.
- When code breaks a memory that gives a reason or a limit, and no commit message says why, the staleness check no longer rewrites the memory to match. The memory keeps its words, and your next agent hears that the two disagree and asks you which is right. Settle it on the Memories tab with **The memory is right** or **The change was meant**, or with `impression keep` or `impression retire`. It settles itself when the code follows the memory again.
- Village: the dashboard now opens on a map of what your agents know. Each project is a village, each concept a lane and each memory a house that stays where it is, so you learn your way around. Last night's agents leave footprints, disputed memories fly a red flag, ones that object to the code hold up a placard you can answer on the spot, memories your agents haven't used in weeks disappear under snow (ivy outside winter), and a slider shows how it all grew. The Memories tab still has the full list, and old links still work.
- Signing in with GitHub to a server that doesn't allow your account yet puts you on its waitlist, and the server's owner can let you in without a restart. The sign-in page and `impression setup` say whether you just joined, how long you've waited, or that you don't have access.
- Webhooks: add an HTTPS URL under Settings, pick which changes it hears about (saved, updated, retired, superseded, deleted) and optionally one project, and Impression POSTs each change to your memories there, signed with the webhook's secret, so a chat or a notes vault can follow along without polling.

### Patch Changes

- Signing in with a GitHub login that another account or an API token has already used on the server is refused, so memories saved under a name stay with whoever saved them. If you signed in under that login before, you keep it.
- Requests made for an agent's end user can't import team memories.
- A webhook limited to one project no longer gets a memory that has since moved out of that project or become a practice, or the earlier text of one that wasn't in the project then.
- `impression import` links a replaced memory only to a newer one that is yours and in the same project.
- Requests to the server are limited to 16 MB, or 32 MB for `impression eval push`, above the largest the CLI sends.
- Webhook signing secrets (`whsec_...`) are scrubbed from memories and session transcripts before they're stored.
- In pi, `/impression` run before your first prompt now lists the memories waiting to go in with it, instead of saying there are none while the footer counts them.
- Automatic memory checks no longer run programs configured by a Git checkout.
- Instruction uploads skip links in the repo and read only a bounded part of each file.
- The Village keeps session visits private when a GitHub login changes hands.
- Grafana service account and Cloud tokens, and other tokens shaped like a short prefix and a long random tail (npm, Hugging Face, GitLab, DigitalOcean and similar), are now scrubbed from memories and session transcripts before they're stored.
- Session start, search and the memory list read far less from the database, so self-hosted servers on a metered Postgres use less data transfer.
- Signing in with a GitHub login that matches an API token's name now puts you on the waitlist like anyone else, instead of refusing you with a message about API tokens. The token-name refusal is only for people who would get in.

## 0.12.0

### Minor Changes

- New `impression backfill` learns from a repo's past pi, Claude Code and Codex sessions, so your agents know the repo from day one. It shows the sessions, the estimated cost and your remaining backfill budget before it sends anything, `impression setup` offers it at the end, and `impression status` shows its progress.
- Your practices no longer crowd a project's own memories out of session start: they get at most a quarter of its room, only the ones you learned in that project show up there, and a prompt no longer repeats a memory session start already gave.

### Patch Changes

- Memories saved before this release get the same cleanup once: a practice carrying one repo's details is replaced by one without them plus a memory in that repo, and chores are retired. Each change shows in Activity as the one-time cleanup and can be undone there.

## 0.11.1

### Patch Changes

- A practice saved from a session no longer carries one repo's ports, hosts or paths to every other repo; those details are saved as a memory in that repo instead.
- Chores, such as a setting you still have to update on your machine, are no longer saved as memories.

## 0.11.0

### Minor Changes

- Set `IMPRESSION_SESSION=read` on an agent to give it memories without uploading its transcript, or `IMPRESSION_SESSION=off` to turn Impression off for it.

### Patch Changes

- On Windows, console windows no longer flash open when an agent finishes a turn or starts a session.

## 0.10.0

- `impression setup` and `impression update` work on Windows. They used to fail with `spawnSync npm ENOENT`.
- In pi and oh-my-pi, `/impression` lists the memories Impression gave the current session.
- `impression` with no command shows the commands in groups. `impression help <command>` and `<command> --help` explain one command with its options and examples, and a mistyped command suggests the nearest one.
- Your agent can save a private (user-scope) memory through the MCP add tool. It used to be refused.
- The dashboard's Activity retire rate stays at or under 100%. It now shows how many of the week's added memories are retired.

## 0.9.1

- `impression setup` offers to install the `impression` command, so `impression status`, `list` and `update` work after the quick start.
- When your saved sign-in is refused, `impression login` takes you through GitHub sign-in again instead of failing.
- After you sign in again, your agents use the new sign-in right away, without a restart.

## 0.9.0

- You can see Impression at work. pi and oh-my-pi show how many memories the agent got this session in the footer. Claude Code and Codex say how many it got at session start and when a prompt matches more.
- Each memory on the dashboard says how often it reached your agents and when it last did, or that it hasn't been used yet.
- The Get started page has a "See it at work" section, including a question to ask your agent about what Impression knows.

## 0.8.0

- impression.quest has a Get started page at /start: what Impression does, the steps to set it up, what leaves your machine, and how to remove it. The sign-in page links to it.
- Until your first memory arrives, the dashboard shows your setup steps and ticks them off as they happen.
- At session start, your agent tells you when Impression is on but has nothing for this repo yet, when it can't reach the repo (so the session won't be saved), or when it isn't signed in. pi and oh-my-pi show it as a notice; Claude Code and Codex as a message.
- `impression status` warns when the current repo's sessions can't be saved.
- The dashboard header has Help and Feedback links. Settings explains the extraction threshold in plain words and says how to delete your data.
- The GitHub sign-in pages match the dashboard, and the Debug tab is only shown to server admins.

## 0.7.0

- `impression setup` asks which agents should use Impression, with every agent it found selected, and installs the Claude Code and Codex plugins itself. You no longer paste their plugin commands.
- `impression setup --agent claude,omp` picks agents without asking, and `--yes` takes every agent found. `--only` still works.

## 0.6.0

- `impression setup` signs you in with GitHub when you aren't signed in yet, so `npx @aglowinthefield/impression setup` is the whole install for oh-my-pi.
- For oh-my-pi, `impression setup` also runs `omp install` for you.
- pi no longer shows what changed in an update twice.
- When GitHub sign-in in the CLI stops because the Impression GitHub app isn't installed, the message includes the install link.

## 0.5.0

- Impression works in oh-my-pi (`omp`). Install it with `omp install npm:@aglowinthefield/impression`, then run `impression setup --only omp` to add the search and add tools.
- pi sends the last part of a session in the background when you exit, so quitting no longer waits on it.
- Dashboard pages fade in as they load.

## 0.4.0

- The dashboard shows all your repos by default. Each page has a repo filter in place of the project dropdown, and repos with no memories are left out.
- Memory text renders as Markdown in the dashboard.
- Pinning is gone. `impression add` no longer takes `--pin`, and memory cards no longer have Pin, Share with team or Edit.
- The dashboard background is lighter and easier to read.

## 0.3.1

- The dashboard has an Activity tab: every change to your memories, newest first, with why it happened and an undo. It replaces the Review and Evals tabs.
- pi now runs the staleness check at session start, like Claude Code and Codex.

## 0.3.0

- Extracted memories go live without review, and the staleness check keeps, rewrites or retires memories whose code has changed.
- Memories are grouped into concepts on a schedule, and the dashboard can browse by concept.
- Each memory is filed under the repo it is about, not only the one the session ran in.
- `impression dashboard` opens the dashboard for the current project.
- `impression login --github` opens GitHub's device page for you.
- The dashboard puts the project in the URL, opens on your last active project, and shows where each token was last used.
