---
domain: memories
status: draft
issues:
  - https://github.com/aglowinthefield/impression/issues/165
surfaces:
  - api
---

## Goal

Let an author undo a change without losing a teammate's later warning or being asked to undo a check that has no Undo button. This would narrow [Activity AC8](activity.md) and qualify AC6: undo reverses what the change did, not what someone did afterwards.

## Evidence

On `9febf6e`, edit a team memory, then have a teammate flag it. Undo on the edit returns 409 and asks the author to undo the flag first. Clear the flag and the same request still returns 409. A `kept` or `objected` check entry after an edit also blocks it. None of these four entries offers undo. Ignoring the entries alone would let undo overwrite a teammate's flag with the status before the edit.

## Proposed rule

```mermaid
flowchart TD
    A[Author requests undo] --> B{Later change to text or lifecycle on any affected memory?}
    B -->|Still in effect| C[Ask the author to undo that change first]
    B -->|No| D[Reverse the original change]
    D --> E{Later flag or clear on the same row?}
    E -->|Yes| F[Keep its current warning or clear]
    E -->|No| G[Restore any warning removed by the change]
    F --> H[Record one undo]
    G --> H
```

## Acceptance criteria

- AC1: A later `flagged`, `cleared`, `kept` or `objected` entry alone never blocks undo. These entries remain visible and cannot themselves be undone. An uncorrected later edit, merge, rewrite, supersede or retirement on any affected memory still blocks undo, even if a check came after it. Never edit superseded history (memories/I4).
- AC2: Undoing an edit or merge restores the previous text. A later flag keeps its current reason, including a reason updated without another entry. A later clear leaves the memory active without a reason, even if the old text was flagged. Without either, restore a flag the edit removed. A keep isn't a clear.
- AC3: A check's anchor updates, check time and later objection or settlement stay on the memory checked. Undo must not silently settle a later objection or revive a settled one. This extends the scope left open in [Objections](objections.md). A warning about one version can need another check after the text changes.
- AC4: Reversing an addition, rewrite or supersede still retires the new memory and restores any originals as in Activity AC6. Do not copy a warning, clear or objection from a replacement to a different memory. The retired row retains its history; no hard delete or resurrection of a hard-deleted row (memories/I3).
- AC5: The author, access and single-undo rules stay the same. Check and reverse under the same memory locks. A flag racing an edit undo must survive whichever runs first. No new client fields, model calls, migrations or work for the person.

## Verification after approval

Use API tests with made-up team memories. Cover flag, reflag, clear, keep and objection after edits; a previously flagged edit followed by a keep; checks on replacements; a later edit followed by a check; and both lock orders of a flag racing undo. Check the stored text, warning, anchors, objection and Activity entries, not only the HTTP response.
