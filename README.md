# impression φ(．．)

Impression helps Claude Code, Codex, pi, and oh-my-pi remember your decisions across sessions.

For example, you tell Claude Code:

> Leave the typo in `adress`. The warehouse importer looks for that exact column name.

A week later, you ask Codex to clean up the CSV exporter. Impression can pass along that warning before Codex "fixes" the typo.

Impression saves notes like this from your conversations, including the options you pick when an agent asks you a question. Your agent gets a few relevant memories when you start a session in the same repo, then more as you work.

## Quick start

If you [host your own server](https://github.com/aglowinthefield/impression/blob/main/docs/self-hosting.md), sign in to it first. For [impression.quest](https://impression.quest/start), run this with Node.js 22 or later:

```sh
npx @aglowinthefield/impression setup
```

1. Sign in with GitHub. If you join the waitlist, rerun setup after approval.
2. Give the [Impression GitHub app](https://impression.quest/start#repos) access to your repos.
3. Choose which agents get the plugin. In Codex, trust the hooks in `/hooks` after installation and updates.

Setup also offers to install the `impression` command and learn from past sessions. Both are optional.

## Try it in a repo

Tell your agent something a new teammate should know. Say "Remember this in Impression" to save it right away. Then start a fresh session in the same repo and ask about it.

Use the [dashboard](https://impression.quest) to review, edit, or retire memories. In pi and oh-my-pi, `/impression` lists the memories your agent received.

## When an edit undoes an old fix

In Claude Code and pi, Impression also reads the repo's git history. When an edit undoes something an earlier commit did for a reason, you and the agent see what that commit said. Run `impression dejavu` to check your own uncommitted changes. This stays on your machine and works without signing in. [How it works](https://github.com/aglowinthefield/impression/blob/main/docs/using-impression.md#earlier-commits-an-edit-undoes)

## What leaves your machine

By default, the plugin sends your prompts to the server to find matching memories and uploads transcripts to learn from your conversations. It can also send committed files to check whether a memory still holds.

The hosted server uses Anthropic to extract memories and OpenAI for search. It removes secrets it recognizes before storing transcripts. The server operator can read stored transcripts.

The server clears the text of a transcript after 30 days, at the next daily cleanup, whether or not any memories were learned from it. Your memories stay. The exception is a past conversation sent with backfill: it keeps its text until it has been processed, even past 30 days.

Memories are private by default. You can share individual memories with teammates who have repo access. Sharing a memory doesn't share the transcript.

## Guides

- [Agent setup, upload controls, and memory commands](https://github.com/aglowinthefield/impression/blob/main/docs/using-impression.md)
- [Self-hosting and access](https://github.com/aglowinthefield/impression/blob/main/docs/self-hosting.md)
- [Development and testing](https://github.com/aglowinthefield/impression/blob/main/docs/development.md)
