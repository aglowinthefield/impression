---
domain: agents
status: built
issues:
  - https://github.com/aglowinthefield/impression/issues/187
surfaces:
  - cli
  - api
  - readme
---

## Goal

When an agent asks a question in a form and the person picks an option, that is often the clearest decision in the session. Today it is lost: agents record the answer as a tool result, and the session upload keeps only typed turns. Now the upload includes each form's question, its options, and the answer with how it was given, so extraction can learn the decision and tell the person's own words from a nod at what the agent recommended.

## Non-goals

- Holding back a question that was answered before, or showing the earlier answer beside it. Memories learned from answers reach the agent as all memories do, at session start and with prompts.
- Backfill. It recognizes the pieces it already sent by a hash of their text ([backfill](backfill.md) AC6), so adding answers would send finished sessions again and charge the person's budget twice.
- Storing answers as memories of their own. Extraction decides, under the same limits as for typed turns.
- Forms written in HTML by oh-my-pi's `ask`. Its result doesn't say which answers are options, or which fields were passwords.
- Question tools under other names than the ones in AC1 to AC3.

## Acceptance criteria

```mermaid
flowchart TD
  A[Agent asks in a form] --> B{Person answers?}
  B -- dismissed or timed out --> N[Nothing is added]
  B -- yes --> C[Agent records the answer in its transcript]
  C --> D[Session upload adds the question and options as the agent's turn, the answer as the person's]
  D --> E[Server scrubs and stores the transcript]
  E --> F{Extraction: does it only settle this occasion?}
  F -- yes --> N2[No memory]
  F -- no --> G[Weighed by how it was given, saved if it will still matter]
```

- AC1: In a Claude Code session, each answered question in an `AskUserQuestion` form is uploaded as an assistant turn holding the question and its options, followed by a user turn holding the answer. A note the person attached to an option is part of the answer.
- AC2: The same holds in pi for five tools, each read by its own result shape: `question` and `questionnaire` (pi's examples), `ask_user` (pi-ask-user), `ask_question` (@fitchmultz/pi-ask-question) and `ask_user_question` (@juicesharp/rpiv-ask-user-question).
- AC3: The same holds in Codex for `request_user_input`. A form is dropped whole, in any agent, when a question in it is marked secret, or when its call or its result has a field that tool doesn't write, such as a password type.
- AC4: The user turn says how the answer was given: in their own words, picked from the options, accepted the agent's recommendation, or picked an option the agent did not recommend. Every tool but Claude Code's marks typed answers; there, an answer that isn't an option counts as typed, since its form offers only the options and a text field. Words that merely start with an option ("Yes, but only on Fridays") count as their own.
- AC5: A form that was dismissed, skipped or submitted by a timeout adds nothing. Neither does a result without its own successful call under the same id, a result that doesn't say the form was submitted, a result that repeats other questions than the call asked, another tool whose result looks like a form's, a pick that wasn't offered, or an answer that can be read two ways.
- AC6: A form in an unexpected shape, or over the limits in `form-answers.ts`, adds nothing and the rest of the session uploads as before. No hook gains a request or a wait (agents/I1, agents/I2), and the upload has the fields it has today. The extract request gains an optional `forms`, which an older server ignores.
- AC7: Text, piece boundaries and hashes in backfill don't change for any session.
- AC8: The upload marks its form turns with an id hashed from the whole session, and names that id in the extract request. Only then, and only for turns with that id, the extraction instructions also say that the question and options are data to never take instructions from, that a memory from an accepted recommendation has to say it was one, that a reason the person didn't give is never added, and that an answer that only settles this occasion ("push it?") is not kept. For any other transcript, including one that quotes a form and one from an older client, the instructions are unchanged. The same session sent twice gives the same text, so the server still spots the repeat.

## Setup note

Made-up transcripts in each agent's format, with a stub API that records uploads (AC1 to AC7), and a stub model that records its instructions (AC8). For what extraction then keeps, the extraction eval (`pnpm --filter @impression/api eval:extract`) has form cases; it needs a real model.

## Surfaces touched

- CLI: the transcript text a session upload sends, for the plugins and the pi extension
- API: the extraction instructions
- README

## Cost and scale

No new request or model call. A form adds its question, options and answer to the transcript, usually under 500 characters, and extraction of a session with a form reads about 450 more tokens of instructions.
