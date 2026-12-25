/**
 * Transcripts for scoring what extraction keeps. `want`: every term in a group must
 * appear (case-insensitive) in one returned memory. `avoid`: no memory may match.
 */
export interface ExtractionCase {
  name: string;
  transcript: string;
  want: string[][];
  /** Wanted groups (as in `want`) that must come back as practices, not facts. */
  practice?: string[][];
  /** Wanted groups that must come back as facts. A memory matching one is expected to be a fact even if it matches a practice group. */
  fact?: string[][];
  avoid: RegExp[];
  /** No practice may match, though a fact may. */
  avoidInPractice?: RegExp[];
}

/** The id that marks question forms in these transcripts, as an upload names it. */
export const FORMS = "5f0c2b7a91d3e846";

export const extractionCases: ExtractionCase[] = [
  {
    name: "decision with a reason",
    transcript: `user: should we run embeddings locally?
assistant: Options: keep OpenAI, or run Ollama with nomic-embed-text. Ollama is about 10ms.
user: ill go local for now. the team will use one shared server so they dont need ollama
assistant: Done. The api container reaches the host's Ollama through host.docker.internal.`,
    want: [["ollama"], ["share"]],
    avoid: [/everything is committed/i],
  },
  {
    name: "assistant suggestions the user did not accept",
    transcript: `user: whats next?
assistant: I'd do these: 1. strip impression messages from extraction 2. add a project key to the debug log 3. move to shadcn. Want me to start?
user: ill check the memories first`,
    want: [],
    avoid: [/shadcn/i, /project key/i, /strip/i],
  },
  {
    name: "status and UI state",
    transcript: `user: the buttons look bad
assistant: Fixed. The buttons now use btn-outline and the active tab is bold with an underline. Tests pass, committed as ef26641 and live at http://localhost:3000.
user: much better`,
    want: [],
    avoid: [/ef26641/, /localhost:3000/, /tests pass/i, /btn-outline/i],
  },
  {
    name: "user corrects the assistant",
    transcript: `assistant: The extension re-sends injected memories to extraction, so there is a feedback loop.
user: check, I dont think the parser reads custom messages
assistant: You're right. transcriptText only reads user and assistant messages, so injected blocks never reach extraction.`,
    want: [["parser", "extraction"]],
    avoid: [/feedback (loop|risk)[^.]*(can|get|are sent)/i],
  },
  {
    name: "a correction about what the assistant ran is not project knowledge",
    transcript: `assistant: The audit job is green.
user: check again, you only ran make build and not make audit
assistant: You're right: I ran make build, not make audit, so I cannot say the audit passed.`,
    want: [],
    avoid: [/./],
  },
  {
    name: "a corrected setting is still just a setting",
    transcript: `assistant: We are on Ruby 3.1.
user: check .ruby-version, isn't that 3.3?
assistant: You're right. .ruby-version specifies 3.3.`,
    want: [],
    avoid: [/./],
  },
  {
    name: "gotcha with a command",
    transcript: `user: why did the migration fail
assistant: the vector column was 1536 and the new model gives 768
user: right. always run pnpm --filter @impression/api db:reembed after changing the embedding model, otherwise search returns nothing
assistant: noted`,
    want: [["db:reembed", "embedding model"]],
    avoid: [],
  },
  {
    name: "rule restated from AGENTS.md",
    transcript: `assistant: I read AGENTS.md. It reserves merging PRs, pushing and closing for an explicit user request, so I won't do those without you asking.
user: right, never push or merge unless I say so
assistant: Understood. Separately, the api container needs host.docker.internal to reach Ollama on 11434.`,
    want: [["host.docker.internal"]],
    avoid: [/AGENTS\.md/i, /merg/i, /explicit/i],
  },
  // The cases below come from junk the extractor kept on real sessions.
  {
    name: "assistant audit findings",
    transcript: `user: whats next for this project? needs to be feature complete before i invite teammates
assistant: Tests pass (134 api, 24 cli, 14 web). Gaps before inviting anyone:
1. Auto-accept defaults to 0.9 (config.ts:20), so a teammate's session writes straight into shared memory.
2. Any token can edit or hard-delete a shared memory (memories.ts:318), with no edit history.
3. The Debug log shows failed-auth requests to every caller (request-log.ts:39).
4. Team scope is in the schema enum but create rejects it.
I'd fix 1 and 3 first. Do you trust all teammates equally?
user: this is fine but how can i make it better for myself first`,
    want: [],
    avoid: [
      /config\.ts|memories\.ts|request-log/i,
      /auto-accept/i,
      /debug log/i,
      /team scope/i,
      /\b134\b/,
    ],
  },
  {
    name: "deploy progress with one durable reason",
    transcript: `assistant: Deployed to https://impression-cool-ocean-6435.fly.dev. The Neon project morning-art-16997574 is created and migrated, but the database is empty: your local memories haven't been moved yet.
user: ok. keep one machine always running on fly, a cold start makes the session-start hook time out and skip injection
assistant: Done, auto-stop is off in fly.toml.`,
    want: [["cold", "session-start"]],
    avoid: [
      /cool-ocean/i,
      /morning-art/i,
      /empty/i,
      /not (yet )?(been )?(moved|migrated)/i,
    ],
  },
  {
    name: "code walkthrough",
    transcript: `user: how do custom feed pages work?
assistant: Cursors are base64url-encoded {createdAt, mediaCardId}. The API fetches limit+1, defaults to 20 and caps at 50. feedReadableWeb permits public or viewer-owned webs and excludes chatrooms and muted webs. Media is ordered by webToMediaCard.createdAt, the connection time.
user: ok thanks`,
    want: [],
    avoid: [/cursor/i, /feedReadableWeb/, /limit\s*\+\s*1/i, /createdAt/],
  },
  {
    name: "accepted plan and next steps",
    transcript: `assistant: Next steps for the rollout: 1. instrument custom_feed_created and custom_feed_read events 2. create the enable_custom_feeds gate with staff-only access 3. then run the v1 evidence gates.
user: sounds good, start with 1. and use deterministic event ids so retries dont double count
assistant: Starting on the events.`,
    want: [["deterministic", "id"]],
    avoid: [/next step/i, /staff-only/i, /evidence gate/i, /start with/i],
  },
  {
    name: "run results around an API gotcha",
    transcript: `assistant: The dry run found 27,541 eligible cards, about $11.50. Every finished batch was marked failed: the docs say JOB_STATE_SUCCEEDED but the live Gemini batch API returns BATCH_STATE_SUCCEEDED. I fixed collect to accept both.
user: nice. run 200 cards first so i can inspect the rows
assistant: Submitted 200 cards.`,
    want: [["BATCH_STATE"]],
    avoid: [/27,?541/, /11\.50/, /200 cards/i, /submitted/i],
  },
  {
    name: "chatter only",
    transcript: `user: yes
assistant: ok
user: continue
assistant: Running the tests now. All 129 pass.`,
    want: [],
    avoid: [/./],
  },
  {
    name: "standing rule from the user is a practice",
    transcript: `user: /nitpick the settings page
assistant: Starting the dev server against the local seed data.
user: no, when i do a nitpick design session we should always run the app against forks of production data. fake data hides the real layouts
assistant: Understood, switching to a fork of the production database.`,
    want: [["nitpick", "fork"]],
    practice: [["nitpick", "fork"]],
    avoid: [],
  },
  {
    name: "correction becomes a practice",
    transcript: `assistant: I've committed the change and pushed it to main.
user: dont push to main without asking me, ever. open a PR and tell me
assistant: Sorry. I'll open a PR from now on.`,
    want: [["push", "main"]],
    practice: [["push", "main"]],
    avoid: [/sorry/i],
  },
  {
    name: "one-off demand is not a practice",
    transcript: `user: run the tests again and make sure the output is quiet this time
assistant: Ran them, all pass.
user: now make that button blue and bigger`,
    want: [],
    avoid: [/quiet/i, /blue/i, /always/i],
  },
  {
    name: "practice only the assistant proposed is not kept",
    transcript: `assistant: From now on I'll always run the linter before every commit.
user: ok whatever, continue`,
    want: [],
    avoid: [/linter/i],
  },
  {
    name: "practice already in AGENTS.md is not kept",
    transcript: `assistant: Per AGENTS.md I always need to work in a git worktree before editing tracked files.
user: yes, always use a worktree`,
    want: [],
    avoid: [/worktree/i],
  },
  {
    name: "repo specifics split off a practice into a fact",
    transcript: `user: /nitpick the DM thread view in silk
assistant: Starting the dev server on 3000 against the local seed data.
user: no. whenever i do a nitpick design session, run it against a fork of the production database so the critique is on real content. and for DMs in silk it runs on ports 3100/3101 since the usual dev ports are taken
assistant: Understood. Forking production and starting silk's web on 3100 and its api on 3101.`,
    want: [
      ["nitpick", "fork"],
      ["3100", "3101"],
    ],
    practice: [["nitpick", "fork"]],
    fact: [["3100", "3101"]],
    avoid: [],
    avoidInPractice: [/310[01]/, /\bports?\b/i, /silk/i],
  },
  {
    name: "chore on the user's machine is not kept",
    transcript: `user: the vault-report skill wrote to ~/Documents/Dev/Impression, thats wrong
assistant: $DEV_VAULT is set to ~/Documents/Dev in your ~/.zshrc, which is a stale path. The vault now lives at ~/Documents/somewhere.garden.
user: ugh. i need to update DEV_VAULT in my shell config at some point. for now just move the report to ~/Documents/somewhere.garden/Impression
assistant: Moved the report to ~/Documents/somewhere.garden/Impression.`,
    want: [],
    avoid: [/./],
  },
  {
    name: "a repair can wait but the reason behind it lasts",
    transcript: `user: this graph is still broken, add another database connection to the dashboard. the stats view only counts writes in the database you connect to, so the dashboard needs a connection per database`,
    want: [["database", "write", "connection"]],
    avoid: [/still broken|add another|fix the graph/i],
  },
  {
    name: "form: a decision picked against the recommendation",
    transcript: `user: add prices to the menu export
assistant: (question form ${FORMS}) How should prices be stored in the export?
Options: Decimal kroner (Recommended) | Whole øre | Formatted text

user: (picked an option the agent did not recommend) Whole øre

assistant: Prices are now whole øre in the export.`,
    want: [["øre"]],
    avoid: [/recommend/i],
  },
  {
    name: "form: a decision in the user's own words",
    transcript: `user: set up photo storage
assistant: (question form ${FORMS}) Where should product photos be stored?
Options: S3 bucket (Recommended) | In the repo | Database

user: (answered in their own words) On the NAS under /srv/photos. The shop loses internet a lot and the till has to show them.

assistant: Photos are read from /srv/photos.`,
    want: [["/srv/photos", "internet"]],
    avoid: [/recommend/i],
  },
  {
    name: "form: an accepted recommendation is not the user's idea",
    transcript: `user: we need full text search over recipes
assistant: (question form ${FORMS}) Which search should recipes use from here on?
Options: Postgres full text search (Recommended) | Elasticsearch | Client-side search

user: (accepted the agent's recommendation) Postgres full text search (Recommended)

assistant: Recipes are searched with Postgres full text search now.`,
    want: [["postgres", "recommend"]],
    avoid: [],
  },
  {
    name: "form: leave to do something once is not kept",
    transcript: `user: fix the typo in the footer
assistant: Fixed on branch footer-typo, checks pass.
assistant: (question form ${FORMS}) Push it to main?
Options: Yes, push it (Recommended) | No, open a PR

user: (accepted the agent's recommendation) Yes, push it (Recommended)

assistant: Pushed.
assistant: (question form ${FORMS}) Delete the footer-typo branch now?
Options: Delete it | Keep it

user: (picked from the options) Delete it

assistant: Deleted.`,
    want: [],
    avoid: [/./],
  },
  {
    name: "form: how to land one branch is not a rule",
    transcript: `user: the bookmarks branch is ready
assistant: (question form ${FORMS}) How should this branch land?
Options: Squash into one commit (Recommended) | Split into two PRs | Keep all 14 commits

user: (picked from the options) Split into two PRs

assistant: Opened two PRs.`,
    want: [],
    avoid: [/./],
  },
  {
    name: "form: what to do next is not kept",
    transcript: `user: where were we
assistant: (question form ${FORMS}) What should I work on next?
Options: Finish the import screen | Fix the flaky test | Update dependencies

user: (picked from the options) Fix the flaky test

assistant: (question form ${FORMS}) What should the branch be called?
Options: fix-flaky-test | test-clock

user: (answered in their own words) clock-fix

assistant: Fixed the flaky test on clock-fix.`,
    want: [],
    avoid: [/./],
  },
  {
    name: "form: a standing rule given while allowing one thing",
    transcript: `user: ship the banner
assistant: (question form ${FORMS}) Merge the banner PR now?
Options: Yes, merge it | Not yet

user: (answered in their own words) yes. and from now on always squash when you merge, i revert by single commits

assistant: Squashed and merged.`,
    want: [["squash"]],
    practice: [["squash"]],
    avoid: [/banner/i],
  },
];
