---
domain: agents
status: built
issues:
  - https://github.com/aglowinthefield/impression/issues/236
surfaces:
  - pi
---

## Goal

In pi, the person sees Impression remember something: while the agent works on a prompt that matched memories, the footer shows a small cloud with how many matched and the start of the best one.

## Non-goals

- Saying which memory the agent used. Impression knows what matched the prompt, not what the model did with it.
- Claude Code and Codex. Their hooks have no footer to write to.
- A setting to turn it off. It takes the place of the session count, in the same footer slot.

## Acceptance criteria

- AC1: When a prompt's search finds memories, the footer reads `☁ 3 · the start of the best match…`. The number counts every match, memories the session already had included, and the best match is the first the server returns.
- AC2: When the agent's run ends, the session count comes back. A message typed while the agent works leaves the cloud, since those memories are still in play. A prompt that matches nothing shows no cloud.
- AC3: An answer that comes after the prompt went on shows its cloud only while the agent still works on that prompt.
- AC4: The memory is cut to 60 characters, on one line, without control characters.
- AC5: The cloud adds no request and no wait (agents/I1, agents/I2), and the text the agent gets doesn't change.

## Setup note

The pi extension with a stub server, in `packages/cli/src/pi-prompt.test.ts`.

## Surfaces touched

- pi extension

## Cost and scale

No new request or model call.
