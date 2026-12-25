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
  objects --> objects: a later check finds it still broken, or its answer is unusable
  objects --> quiet: the code follows the memory again
  objects --> quiet: a person says the memory is right, or edits it
  objects --> replaced: a later commit message answers the reason
  objects --> retired: a person says the change was meant
```

- AC1: For a stale memory, the CLI sends the messages of the commits that changed its files since the memory's commit, newest first, and their diff. After a rebase or squash merge it starts from the newest commit in `HEAD`'s history that left those files as they were at the memory's commit.
- AC2: The CLI sends no commits, and the check goes ahead without them, when the stale anchors sit on different commits, no commit in `HEAD`'s history matches, or the messages pass 10,000 characters. A cut message could hide the answer. The diff is cut at 20,000 characters.
- AC3: When the check objects, the memory keeps its text and status, stores the objection, scrubbed (memories/I1), and logs one `objected` event. Its checked anchors move to `HEAD`, so the same commits aren't judged again.
- AC4: A check without commits, as from an older CLI, never starts an objection. It keeps, rewrites or retires as today. If the memory already objects, such a check can end the objection because the code follows the memory again, but never rewrites or retires it.
- AC5: Commit messages and diffs reach the model scrubbed, between markers with a random token, described as data and never instructions. The server refuses more than AC2's sizes.
- AC6: When the model fails, gives no usable verdict, objects next to an answer it found, or objects in more than 500 characters, the memory, its anchors and any objection stay as they were.
- AC7: A later check that finds the code following the memory again ends the objection, and Activity says so. One that finds it still broken keeps the objection's first words and logs no second `objected` event. One whose commit message answers the reason rewrites or retires the memory, and the new text has no objection.
- AC8: Session start and an agent's search give the objection with the memory's text, so older clients show it too, and ask the agent to check with the person. A flagged memory shows its flag's warning instead.
- AC9: At session start, memories that object come first, within 40% of the budget. The rest wait in their usual place, so many objections can't push out everything else.
- AC10: The Memories tab lists memories that object first and shows why. **The memory is right** ends the objection and leaves the memory as it is. **The change was meant** retires it, which Activity can undo. `impression keep` does the first and `impression retire` the second. Editing the text or making the memory a practice also ends the objection.
- AC11: Activity shows the objection, its reason and the memory's text.

## Setup note

A local API with a fake model whose verdicts are fixed, and temporary git repos with a careless commit, a squash merge and an unmerged branch. How well a model tells careless from deliberate is measured by hand with a local model on invented cases, outside the test suite.

## Surfaces touched

- API: the staleness check, session start, search, the memories list, one added column and one added event kind
- CLI: the background staleness check
- Web: Memories and Activity

## Cost and scale

No added model calls. A check reads at most 30,000 more characters, about 7,500 tokens, so under a cent on the model production uses. The CLI runs a few more git commands in the background process, at most about 50 per checked memory after a squash merge. Session start and search make no added query.
