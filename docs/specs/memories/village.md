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

A person opens the dashboard to see what their agents know, and a list of hundreds of memories doesn't show it. The Village is the front page: a map where each project is a village, each concept a lane and each memory a house that stays where it is, so people learn their way around. The panel beside it says what needs attention: disputed memories, new ones, and ones nobody uses.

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
  F --> G[Keep, rewrite or retire it]
  G --> B
```

- AC1: `/` opens the Village. `/memories`, `/activity` and links to one project open what they did before.
- AC2: The map holds exactly the memories the Memories tab would show the same person, in titles, counts, names and footprints. A memory they can't see gets a 404, the same as one that doesn't exist.
- AC3: The map carries at most 84 characters of a memory. Its text and history are fetched when its house opens. No village query reads an embedding.
- AC4: An unchanged map costs one query and an empty 304. The page never polls; it reads the map again when a person returns to the tab after ten minutes.
- AC5: The map holds 2,000 memories: disputed first, then the newest, with retired ones last. Above that the page says how many it shows and links to the Memories tab.
- AC6: A house keeps its place through rewrites and between visits in the same browser.
- AC7: A memory unused for weeks is covered: by snow in winter, by ivy the rest of the year. The panel lists the same memories under "Under the snow" or "Under the ivy".
- AC8: Every house can be opened with the arrow keys on the map, and from the list beside it. With reduced motion, nothing moves by itself.
- AC9: Text from memories, projects and people is shown as text, never as HTML.
- AC10: With no memories, the map is an empty green and the panel shows the setup steps.

## Setup note

API and web tests cover AC2 to AC5, AC7 to AC9 and the main path. AC1, AC6 and AC10 also need a look in a browser, at 1280 and 390 px, light and dark, with made-up memories.

## Surfaces touched

- Web dashboard
- API: `GET /api/village`, `/api/village/houses/:id` and `/api/village/lanes/:id`, all read-only

## Cost and scale

Measured on a local Postgres with made-up memories:

| Memories | Response (gzip) | Sent by Postgres | Time | Unchanged |
|---|---|---|---|---|
| 200 | 64 KB (19 KB) | 99 KB | 22 ms | 0.5 KB, 2 ms |
| 2,000 | 607 KB (174 KB) | 921 KB | 179 ms | 0.6 KB, 15 ms |
| 10,000 (2,000 shown) | 601 KB (172 KB) | 1.1 MB | 252 ms | 0.6 KB, 26 ms |

A changed map takes 8 queries and a house 4. Any new serve to the viewer changes the map, so someone whose agents are working gets a full map on each visit.
