---
domain: memories
status: built
issues:
  - https://github.com/aglowinthefield/impression/issues/212
surfaces:
  - api
---

## Goal

The staleness check starts from files. A memory that doesn't say which files it's about is never checked, so it can be wrong for good. On the one server we counted, that was about a third of active project memories. When the code proves one memory wrong, a similar one is often wrong for the same reason, and the server is holding the code that shows it. So it looks at the nearest one too, once, and flags it if that code shows it wrong.

## Non-goals

- Rewriting, retiring or objecting. Whether the two memories are about the same code is a guess, and a flag is the one step a person takes back with a click.
- Giving the memory files, so later checks would reach it.
- Finding every wrong memory without files. Only the nearest one to a memory that just proved wrong is looked at.
- Trying again. A failed look is dropped, and another memory proving wrong may bring a new one.
- Looking onward from a memory flagged this way. Nothing has proved it wrong yet.

## Acceptance criteria

The criteria are authoritative; the diagram only illustrates them.

```mermaid
flowchart TD
  A[A check retires or rewrites a memory] --> B[The CLI gets its answer]
  A --> C{A similar memory without files?}
  C -- no --> N[Nothing happens]
  C -- yes, but it names other files --> N
  C -- yes --> D[The model compares it with the same code]
  D -- fine, unsure, failed or unusable --> N
  D -- wrong, with the line that shows it --> E{Still eligible?}
  E -- no --> N
  E -- yes --> F[Flagged as possibly stale]
  F --> G[A person or agent clears, edits or retires it]
```

- AC1: When a check retires or rewrites a memory, the server looks at one more: the most similar at 0.5 or above that is eligible. Keeping, objecting or failing starts no look.
- AC2: Eligible means the same owner, project and folder (`pathPrefix`), private to that owner, active, not objecting, and without files. The memory that proved wrong and the one that replaced it are never looked at. An agent's end users are owners of their own, so a look never crosses from one to another.
- AC3: A memory that someone cleared of a flag, corrected while it was flagged, or brought back by an undo is not eligible. Undoing a replacement is recorded on the memory it brings back too, so that still holds, and Activity still shows it, once the replacement is deleted.
- AC4: The look runs after the first check is stored and doesn't hold up its answer. Nothing that happens in it changes or fails the first check.
- AC5: A look can only flag, with the flag people and agents already know. The reason names only the file, scrubbed (memories/I1), and no code: a private memory can be shared later with people who can't see the repo. Neither the reason, the history nor the log holds the text of the memory that proved wrong, and the flagged memory's history doesn't name it: the flagged one may be shared later, with people who can't see the other. The text, files and age of the flagged memory stay as they were. Activity shows it as the staleness check's.
- AC6: The model says what the memory is about, what the code is about, and whether they are the same thing, and copies the line that shows the memory wrong. A flag needs a plain statement about the code (not a rule, a wish, history or a plan), the same thing, and a whole line, with a letter or digit in it, that is in the files or was removed by the diff. A memory that names files, none of which is among those shown, is about other code: the model isn't asked. A bare file name matches in any folder; one with folders has to be the end of a shown path, so `lib/retry.ts` isn't `src/retry.ts`.
- AC7: Eligibility is checked again in the transaction that flags, with the memory locked. If it changed, or the first memory was put back, nothing is flagged.
- AC8: A look that ends without a flag stores nothing about the memory. Its model call is recorded like any other (memories/I8).

## Setup note

A local API with a fake model whose replies are fixed. How often a model is right is measured by hand, outside the test suite, on invented cases with the model production uses.

## How well it works

The bar: at most 2% of right memories flagged, and at least a third of wrong ones caught, on cases the wording was not tuned on. Claude Haiku 5.5, production's model, answered through `pi`, which adds a little text of its own to the instructions.

It took three tries. The first wording did well on invented prose but caught 10 of 50 wrong memories in real diffs. The second flagged 3 of 126 right ones there. The third kept the second's wording and added a file name rule. Review then asked for the stricter paths and whole lines in AC6, so it was tested again, on memories that name no file. Each time the cases and the pass rule were written down first, and judged once:

| cases | right memories flagged | wrong memories caught |
| --- | --- | --- |
| **as built:** 40 invented changes, memories without file names, each twice | 2 of 320 (0.6%); 1 of 160 memories | 138 of 160 (86%); 74 of 80 memories |
| before AC6 got stricter: 27 invented changes, each memory twice | 2 of 216 (0.9%); 2 of 108 memories | 101 of 108 (94%); 53 of 54 memories |
| before AC6 got stricter: one-line facts from the history of vuejs/core, vitest, zod and axios, each once | 2 of 167 (1.2%) | 55 of 94 (59%) |

AC6 as built can only turn flags from the older two tests into no flag, so it may also catch fewer than they show. In the real diffs the file name rule settled 85 of the 167 right memories without asking the model. Of the 82 it was asked about, it flagged 2 (2.4%). The wrong memories counted there are those whose own file was in the code shown. In 48 more looks it wasn't, and a look can't help there.

The false flags took the thing next door for the thing itself: a fire alarm for the uptime alarm, an alarm's keypad for the door's, another company's bike locks, another page with the same file name, and once the other memory's import.

Replaying eight repositories with a judge that is never wrong, also before AC6 got stricter, gives the most a look could do. Wrong memories without files still served at the end went from 487 to 258, for 6% more checks (17,636 to 18,703).

## Surfaces touched

- API: the staleness check, who the Village says raised a flag, and undoing a replacement, which Activity now also shows on the memory it brings back. No new tables, columns or settings, and nothing for the CLI to send.

## Cost and scale

At most one model call for each memory retired or rewritten, of about the size of the first check. In the replay that was 6% more calls. The search for the nearest memory reads one project's memories without files.
