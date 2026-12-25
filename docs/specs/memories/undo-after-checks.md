---
domain: memories
status: draft
issues:
  - https://github.com/aglowinthefield/impression/issues/165
surfaces:
  - api
---

## Goal

Let an author undo a change without losing a teammate's later warning or being asked to undo a check that has no Undo button. This would narrow [Activity AC8](activity.md) and qualify AC6: undo restores the earlier text without dropping a current warning or treating that text as checked against newer code.

## Non-goals

- No undo for a flag, clear, keep or objection itself.
- No merging of the restored text with a later edit. That edit still has to be undone first.

## Evidence

On `9febf6e`, edit a team memory, then have a teammate flag it. Undo on the edit returns 409 and asks the author to undo the flag first. Clear the flag and the same request still returns 409. A `kept` or `objected` check entry after an edit also blocks it. None of these four entries offers undo. Ignoring the entries alone would let undo overwrite a teammate's flag with the status before the edit.

## Proposed rule

```mermaid
flowchart TD
    A[Author requests undo] --> B{Later change to text or lifecycle on any affected memory?}
    B -->|Still in effect| C[Ask the author to undo that change first]
    B -->|No| D[Reverse the original change]
    D --> E{Restoring earlier text on the same row?}
    E -->|No| H[Record one undo]
    E -->|Yes| F{Currently flagged?}
    F -->|Yes| G[Keep the current flag and reason]
    F -->|No| I[Restore the flag or objection from before the change]
    G --> J[Restore anchors from before the first later check, if any]
    I --> J
    J --> H
```

## Acceptance criteria

- AC1: A later `flagged`, `cleared`, `kept` or `objected` entry alone never blocks undo. These entries remain visible and cannot themselves be undone. An uncorrected later edit, merge, rewrite, supersede or retirement on any affected memory still blocks undo, even if a check came after it. Never edit superseded history (memories/I4).
- AC2: Undoing an edit or merge restores the previous text. If the memory is currently flagged, keep that flag and its current reason, even if the reason changed without another entry. Otherwise restore the status, reason and objection the memory had before that edit or merge. For this, edit and merge entries record all three, even when the change itself kept them: an edit clears an objection, and a flag kept through a merge can be cleared later. For example, A was flagged, edited to B, then B was flagged and cleared. Undo brings back A with A's flag. The clear was about B. No search for later flags or clears is needed.
- AC3: When restoring earlier text on the same row, restore its anchors from `anchorsBefore` on the earliest later check of that row. Restore the recorded paths, symbols and commits, including anchors that check or a later one dropped. If there was no later check, leave the anchors alone. A `kept` or `objected` check of B at a newer commit does not verify A: the next staleness check must see that the files changed since A's commit. Do not silently settle a current objection. One the edit cleared comes back with the text it was about, unless a current one exists. This extends the scope left open in [Objections](objections.md).
- AC4: Reversing an addition, rewrite or supersede still retires the new memory and restores any originals as in Activity AC6. Do not copy a warning, clear or objection from a replacement to a different memory. The retired row retains its history; no hard delete or resurrection of a hard-deleted row (memories/I3).
- AC5: The author, access and single-undo rules stay the same. Check and reverse under the same memory locks. A flag racing an edit undo must survive whichever runs first. No new client fields, model calls, migrations or work for the person.

## Setup note

Use API tests with made-up team memories. Cover flag, reflag, clear, keep and objection after edits; an objecting memory edited and undone; a flagged memory merged, cleared and undone; a flagged A edited to B, then flagged and cleared; two checks of B that move or drop anchors, followed by undo and a check of A at the same HEAD; checks on replacements; a later edit followed by a check; and both lock orders of a flag racing undo. Check the stored text, warning, anchors, objection and Activity entries, not only the HTTP response.

## Surfaces touched

- API

## Cost and scale

No model calls and no extra queries on reads. Edit and merge entries store a status, a reason and an objection, usually well under 1 KB, in the detail they already have.
