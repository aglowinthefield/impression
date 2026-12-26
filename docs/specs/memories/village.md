---
domain: memories
status: built
issues:
  - https://github.com/aglowinthefield/impression/issues/200
surfaces:
  - web
  - api
---

## Goal

A person opens the dashboard to see what their agents know, and a list of hundreds of memories doesn't show it. The Village is the front page: a map where each project is a village, each concept a lane and each memory a house that stays where it is, so people learn their way around. The panel beside it says what needs attention: disputed memories, ones that object to the code, new ones, and ones nobody uses.

## Non-goals

- It doesn't replace the Memories tab, which still lists, filters and searches everything.
- No live updates, and no footprints from teammates' sessions: those are theirs.
- No model calls and no schema change.

## Acceptance criteria

```mermaid
flowchart TD
  A[Open the dashboard] --> B{Has the map changed since the browser's copy?}
  B -- no --> C[304: draw the copy]
  B -- yes --> D[Send titles, places and times, no full text]
  C --> E[Choose a house]
  D --> E
  E --> F[Fetch that memory's words and history]
  F --> G[Keep, rewrite, dispute or retire it]
  G --> B
```

- AC1: `/` opens the Village. `/memories`, `/activity` and links to one project open what they did before.
- AC2: The map holds exactly the memories the Memories tab would show the same person, in titles, counts, names and footprints. A memory they can't see gets a 404, the same as one that doesn't exist. A session in a repo they can't reach any more leaves no footprint and isn't counted, even if it was given a memory they can still see. One query prefix decides all of this, and every village query reads through it.
- AC3: The map carries at most 84 characters of a memory. Its text and history are fetched when its house opens. No village query reads an embedding.
- AC4: An unchanged map costs one query and an empty 304. A new day is a change, since calls and footprints are counted from today. So is reaching other projects than last time. The page never polls; it reads the map again when a person returns to the tab after ten minutes.
- AC5: The map holds 2,000 memories: disputed ones and ones that object first, then the newest, with retired ones last. Above that the page says how many it shows and links to the Memories tab.
- AC6: A house keeps its place through rewrites and between visits in the same browser.
- AC7: A memory unused for weeks is covered: by snow in winter, by ivy the rest of the year. The panel lists the same memories under "Under the snow" or "Under the ivy".
- AC8: Every house can be opened with the arrow keys on the map, and from the list beside it. With reduced motion, nothing moves by itself.
- AC9: Text from memories, projects and people is shown as text, never as HTML.
- AC10: With no memories, the map is an empty green and the panel shows the setup steps.
- AC11: A memory that objects ([objections](objections.md)) carries a placard on the map, and its panel says why. Its author can answer **The memory is right** or **The change was meant**, as on the Memories tab. Teammates read it without the buttons. The answer that the memory is right names the objection the person read, or that they saw none. If the memory says something else by then, the server changes nothing (409) and the page shows what it says now.
- AC12: What the page shows belongs to the current token and the last good answer. A 401, a 403 or another account signing in, in any tab, takes it all off the page. When a lane, a house or a change is refused, the map is read again. Any other failure keeps the map and says it may be old.
- AC13: A rewrite is saved only if the memory still says what it said when the person began. Otherwise the page says so and keeps their draft.
- AC14: A red flag is drawn over names and signs, and the robin's words keep off flags, names and signs. When there is no room for them she says nothing on the map, and the list beside it still has her news. A lane's sign stands at the nearest place to the lane's end that covers no house, and moving the view doesn't move it. With no such place it is hidden until the view is closer; its village's list still opens the lane. What is behind a sign or the robin's words doesn't answer the mouse or a press.
- AC15: At night, houses used in the last week light the ground, and the light reaches further the higher the view. The flag keeps a contrast of 3:1 against the ground in every season.
- AC16: A cat sleeps by the house used most in the last week, never one that isn't built yet at the slider's date, and that house's panel says so. When several were used as often, the panel says it is one of the most used. With reduced motion the cat's tail is still.

## Setup note

API and web tests cover AC2 to AC5, AC7 to AC9, AC11 to AC13 and the main path. AC1, AC6 and AC10 also need a look in a browser, at 1280 and 390 px, light and dark, with made-up memories.

## Surfaces touched

- Web dashboard
- API: `GET /api/village`, `/api/village/houses/:id` and `/api/village/lanes/:id`, all read-only

## Cost and scale

Measured on a local Postgres with made-up memories:

| Memories | Response (gzip) | Sent by Postgres | Time | Unchanged |
|---|---|---|---|---|
| 200 | 64 KB (19 KB) | 100 KB | 12 ms | 0.5 KB, 2 ms |
| 2,000 | 609 KB (175 KB) | 933 KB | 84 ms | 0.6 KB, 10 ms |
| 10,000 (2,000 shown) | 615 KB (176 KB) | 1.1 MB | 122 ms | 0.6 KB, 26 ms |

A changed map takes 8 queries and a house 4. Any new serve to the viewer changes the map, so someone whose agents are working gets a full map on each visit.
