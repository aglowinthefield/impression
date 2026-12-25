---
domain: memories
status: built
issues:
  - https://github.com/aglowinthefield/impression/issues/165
surfaces:
  - api
  - cli
  - web
---

## Goal

A memory can give a reason or a limit: "The poller allows 12 calls a minute, because going over that bans us for a day." When someone raises the constant to 40 without knowing why it was 12, the staleness check today rewrites the memory to say 40, reason and all. The mistake becomes the rule, and the warning is gone. The check should see the commits that changed the files, and when nothing in them answers the memory's reason, keep the memory's words and tell the next agent and the person that code and memory disagree.

## Non-goals

- Blocking or reverting a commit. An objection is a sentence people and agents read.
- Judging whether a commit message is true. "The quota was raised" is believed, and so is a confident wrong message.
- Settling an objection from a later commit message. A message can be wrong, so the author settles it, or the code does by following the memory again.
- Rewriting the memory when a person says the change was meant. That retires it. The agent that has the new fact saves it.
- Objections from checks that can't see the commits. Those behave as they do today.
- Carrying an objection through export and import, or announcing one in the change notices.
- Undo of an earlier change once a memory has objected. A later check already blocks it today: [#165](https://github.com/aglowinthefield/impression/issues/165).
- A setting. The check runs as often as today, with one model call per memory as today.

## Acceptance criteria

The criteria are authoritative; the diagram only illustrates them.

```mermaid
stateDiagram-v2
  [*] --> quiet
  quiet --> objects: code breaks the memory and no commit message answers its reason
  objects --> objects: a later check finds it still broken, or can't tell
  objects --> quiet: the code follows the memory again
  objects --> quiet: the author says the memory is right, or edits it
  objects --> retired: the author says the change was meant
```

- AC1: For a stale memory, the CLI sends the messages of the commits that changed its files since the memory's commit, newest first, and their diff. After a rebase or squash merge it starts from the newest commit in `HEAD`'s history that left those files as they were at the memory's commit, or from the point where the branches split.
- AC2: The CLI sends no commits, and the check goes ahead without them, when the stale anchors sit on different commits, no commit in `HEAD`'s history matches, or the messages pass 10,000 characters. A cut message could hide the answer. The diff is cut at 20,000 characters.
- AC3: When the check objects, the memory keeps its text and status, stores the objection, scrubbed (memories/I1), and logs one `objected` event. Its checked anchors move to `HEAD`, so the same commits aren't judged again. An anchor on a deleted file stays too, without its symbol, so restoring the file starts a new check. Until then the CLI doesn't send it again.
- AC4: A check without commits, as from an older CLI, never starts an objection. It keeps, rewrites or retires as today. If the memory already objects, AC7 applies with or without commits.
- AC5: Commit messages and diffs reach the model scrubbed, between markers with a random token, described as data and never instructions. The server refuses more than AC2's sizes. The objection the model writes is shown to people only. It reaches neither agents nor a later check.
- AC6: When the model fails or its verdict isn't usable, the memory, its anchors and any objection stay as they were. With commits, the model copies out the memory's reason and the commits' answer to it. A rewrite or retirement is usable only when it found no reason, or found an answer. An objection needs a reason that is in the memory, no answer, and at most 500 characters. An answer that isn't in the commit messages makes any of the three unusable.
- AC7: A later check of a memory that objects asks only whether the current files follow it again. If they do, the objection ends and Activity says so. If they don't, or the model can't tell, it stays, with its first words and no second `objected` event. No check rewrites or retires the memory while it objects. When every file sent is deleted, the model isn't asked.
- AC8: Session start and an agent's search add a fixed sentence to the memory's text, so older clients show it too: the code no longer follows this, and the agent should ask the person which is right. A flagged memory shows its flag's warning instead.
- AC9: At session start, memories that object come first, within 40% of the budget. The rest wait in their usual place. However many object, the best of the other memories are still considered.
- AC10: The Memories tab lists memories that object first and shows why. **The memory is right** ends the objection and leaves the memory as it is. **The change was meant** retires it, which Activity can undo. `impression keep` does the first and `impression retire` the second. Editing the text or making the memory a practice also ends the objection. Only the author can settle it, so teammates see the objection without the buttons. The dashboard sends the objection the person read with **The memory is right**. If it has changed since, nothing is settled (409) and the new one is shown. Clients that send none settle whatever is there.
- AC11: Activity shows the objection, its reason and the memory's text.

## Setup note

A local API with a fake model whose verdicts are fixed, and temporary git repos with a careless commit, a squash merge and an unmerged branch. How well a model tells careless from deliberate is measured by hand on invented cases with the model production uses, outside the test suite.

## Surfaces touched

- API: the staleness check, session start, search, the memories list, one added column and one added event kind
- CLI: the background staleness check
- Web: Memories and Activity

## Cost and scale

No added model calls. A check reads at most 30,000 more characters, about 7,500 tokens, so under a cent on the model production uses. The CLI runs a few more git commands in the background process, at most about 50 per checked memory after a squash merge. Session start and search make no added query.
