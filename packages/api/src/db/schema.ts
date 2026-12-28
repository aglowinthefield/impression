import { getTableColumns, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

/** Dimension of the `embedding` column. Changing it needs a migration and a re-embed. */
export const EMBEDDING_DIM = 768;

const tsvector = customType<{ data: string }>({
  dataType: () => "tsvector",
});

export const scopeEnum = pgEnum("memory_scope", ["user", "project", "team"]);
export const memoryStatusEnum = pgEnum("memory_status", [
  "active",
  "possibly_stale",
  "superseded",
  "retired",
]);
export const proposalStatusEnum = pgEnum("proposal_status", [
  "pending",
  "accepted",
  "rejected",
]);

/** A repository, keyed by normalized git remote URL (or root path as a fallback). */
export const projects = pgTable("projects", {
  id: uuid().primaryKey().defaultRandom(),
  key: text().notNull().unique(),
  /** GitHub repository id. Untied projects, including admin writes, have none. */
  repoId: bigint({ mode: "number" }).unique(),
  name: text().notNull(),
  /** Set only for `path:` projects, which have no repo to check access against. */
  createdBy: uuid().references((): AnyPgColumn => users.id, {
    onDelete: "set null",
  }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

export const memories = pgTable(
  "memories",
  {
    id: uuid().primaryKey().defaultRandom(),
    scope: scopeEnum().notNull(),
    /** Null for user-scoped memories that follow the person across projects. */
    projectId: uuid().references(() => projects.id, { onDelete: "cascade" }),
    /** Who owns a user-scoped memory. Single-token v1 uses one fixed owner. */
    owner: text().notNull(),
    content: text().notNull(),
    /** Optional narrowing to a subdirectory, e.g. a monorepo package. */
    pathPrefix: text(),
    embedding: vector({ dimensions: EMBEDDING_DIM }),
    embeddingModel: text(),
    embeddingDim: integer(),
    status: memoryStatusEnum().notNull().default("active"),
    staleReason: text(),
    /** Why the memory says the code is wrong, set by the staleness check. The status stays as it was: see objection.ts. */
    objection: text(),
    confidence: real(),
    /** Free-form labels. "practice" marks how the owner likes work done. */
    tags: text().array().notNull().default([]),
    // Provenance: who or what wrote it, and from which session.
    author: text().notNull(),
    agent: text(),
    sessionId: uuid().references(() => sessions.id, { onDelete: "set null" }),
    supersededBy: uuid().references((): AnyPgColumn => memories.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /** Last automatic staleness check. Kept apart from updatedAt so a check doesn't count as recent. */
    checkedAt: timestamp({ withTimezone: true }),
    search: tsvector().generatedAlwaysAs(
      (): ReturnType<typeof sql> => sql`to_tsvector('english', content)`,
    ),
  },
  (t) => [
    index("memories_project_status_idx").on(t.projectId, t.status),
    index("memories_owner_scope_idx").on(t.owner, t.scope),
    index("memories_search_idx").using("gin", t.search),
    index("memories_embedding_idx").using(
      "hnsw",
      t.embedding.op("vector_cosine_ops"),
    ),
  ],
);

const {
  embedding: _embedding,
  search: _search,
  ...rest
} = getTableColumns(memories);
/**
 * A memory's columns without its vectors, for reading rows back. An embedding is
 * about 9 KB on the wire, and only SQL ever uses one.
 */
export const memoryColumns = rest;
export type MemoryRow = Omit<
  typeof memories.$inferSelect,
  "embedding" | "search"
>;

/** Code locations a memory depends on, checked at retrieval to detect staleness. */
export const anchors = pgTable(
  "anchors",
  {
    id: uuid().primaryKey().defaultRandom(),
    memoryId: uuid()
      .notNull()
      .references(() => memories.id, { onDelete: "cascade" }),
    path: text().notNull(),
    symbol: text(),
    /** Commit the memory was recorded at. */
    commitSha: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("anchors_memory_idx").on(t.memoryId)],
);

export const memoryEventKindEnum = pgEnum("memory_event_kind", [
  "kept",
  "rewritten",
  "retired",
  "extracted",
  "added",
  "merged",
  "superseded",
  "edited",
  "flagged",
  "cleared",
  "undone",
  "objected",
]);

/** Who changed a memory: extraction, the staleness check, or a person. */
export const memoryEventActorEnum = pgEnum("memory_event_actor", [
  "extraction",
  "check",
  "person",
]);

/**
 * One change to a memory's text or status, written in the same transaction as the
 * change, so the Activity tab can show it and offer undo. `reason` is why it
 * happened, `detail` what undo needs (text before, previous status, ids).
 */
export const memoryEvents = pgTable(
  "memory_events",
  {
    id: uuid().primaryKey().defaultRandom(),
    memoryId: uuid()
      .notNull()
      .references(() => memories.id, { onDelete: "cascade" }),
    kind: memoryEventKindEnum().notNull(),
    /** Events before this column were all the staleness check's. */
    actor: memoryEventActorEnum().notNull().default("check"),
    /** Who acted, for a person's change; the memory's owner for automation. */
    principal: text(),
    /** The session an extraction came from. */
    sessionId: uuid().references(() => sessions.id, { onDelete: "set null" }),
    reason: text().notNull().default(""),
    detail: jsonb().notNull().default({}),
    /** For an undo, the event it reverses. */
    undoes: uuid(),
    /** The undo that reversed this event. */
    undoneBy: uuid(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("memory_events_memory_idx").on(t.memoryId, t.createdAt),
    index("memory_events_created_idx").on(t.createdAt),
    // A person's changes since a cursor, for the change notices on search and session start.
    index("memory_events_principal_idx").on(t.principal, t.createdAt, t.id),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid().primaryKey().defaultRandom(),
    /**
     * The project key the session was uploaded for. Not a reference: a project row
     * is made only when a memory lands in it, so a session may come first.
     */
    projectKey: text().notNull(),
    /** Who ended the session. Sessions are visible only to their owner. */
    owner: text().notNull(),
    agent: text(),
    commitSha: text(),
    /** Blank once `forgetOld` cleared it, 30 days after upload. */
    transcript: text().notNull(),
    /**
     * Other repos the session's tool calls touched, from the client:
     * [{ key, name, headSha?, edits, reads, files }]. Extraction may file memories there.
     */
    candidates: jsonb(),
    /** The agent's own session id, so serves and uploads from one session can be joined. */
    sessionKey: text(),
    /** "hook" for a session an agent uploaded as it ran, "backfill" for a piece of a past one. */
    source: text().$type<"hook" | "backfill">().notNull().default("hook"),
    /** For a backfill piece: `pieceHash` of the text as received, so no piece is extracted twice. */
    pieceHash: text(),
    /** When a backfilled session started. */
    startedAt: timestamp({ withTimezone: true }),
    /** When a backfill piece's extraction is claimed. A claim older than 15 minutes is abandoned. */
    extractingAt: timestamp({ withTimezone: true }),
    /** When a backfill piece's extraction finished. Unset means it is sent to extraction again. */
    extractedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("sessions_session_key_idx").on(t.sessionKey),
    index("sessions_owner_project_key_idx").on(
      t.owner,
      t.projectKey,
      t.createdAt,
    ),
    uniqueIndex("sessions_backfill_piece_idx")
      .on(t.owner, t.projectKey, t.pieceHash)
      .where(sql`${t.source} = 'backfill'`),
  ],
);

/**
 * What extraction produced at session end. Each candidate at or above the owner's
 * floor is accepted right away; `pending` and reviewed rows are from the old review queue.
 */
export const proposals = pgTable(
  "proposals",
  {
    id: uuid().primaryKey().defaultRandom(),
    /**
     * Where the proposal would be filed. Null while that project doesn't exist:
     * practices follow the person and make none, and a project proposal whose
     * first write failed hasn't made it yet.
     */
    projectId: uuid().references(() => projects.id, { onDelete: "cascade" }),
    /**
     * The repo extraction picked for it, or for a practice the session's. It
     * outlives a first write that failed before its project existed, so a retry
     * files it where it was meant.
     */
    projectKey: text(),
    sessionId: uuid().references(() => sessions.id, { onDelete: "set null" }),
    content: text().notNull(),
    /** User for practices (they follow the person), project for everything else. */
    scope: scopeEnum().notNull().default("project"),
    tags: text().array().notNull().default([]),
    confidence: real().notNull(),
    /** Used to recognise a re-proposal of something a person rejected. No longer written, except by `reembed`. */
    embedding: vector({ dimensions: EMBEDDING_DIM }),
    /** Proposed anchors: [{ path, symbol?, commitSha }]. */
    anchors: jsonb().notNull().default([]),
    status: proposalStatusEnum().notNull().default("pending"),
    /** The memory created when the proposal was accepted. */
    memoryId: uuid().references(() => memories.id, { onDelete: "set null" }),
    /** When a person accepted or rejected it. Null for pending and auto-accepted ones. */
    reviewedAt: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("proposals_project_status_idx").on(t.projectId, t.status)],
);

/** Per-person settings, keyed by principal (GitHub login or token name). */
export const userSettings = pgTable("user_settings", {
  owner: text().primaryKey(),
  /** Extraction drops candidates below this confidence. */
  extractionFloor: doublePrecision().notNull(),
  updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/** A person who signed in with GitHub. */
export const users = pgTable("users", {
  id: uuid().primaryKey().defaultRandom(),
  githubId: bigint({ mode: "number" }).notNull().unique(),
  login: text().notNull(),
  /** GitHub user token and its refresh token, sealed with a key derived from the client secret. */
  accessTokenEnc: text(),
  refreshTokenEnc: text(),
  accessExpiresAt: timestamp({ withTimezone: true }),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

/**
 * Someone refused at GitHub sign-in, keyed on their GitHub account so a rename keeps
 * the entry. `approved` lets that person in beside `GITHUB_ALLOWED_ACCOUNTS`. Holds no
 * token of any kind. Transitions live in `waitlist.ts`.
 */
export const waitlist = pgTable(
  "waitlist",
  {
    githubId: bigint({ mode: "number" }).primaryKey(),
    /** Their login at their latest sign-in. */
    login: text().notNull(),
    /** waiting, approved or removed. */
    state: text().notNull().default("waiting"),
    /** Their public GitHub email at their latest sign-in, null when hidden. */
    email: text(),
    joinedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /** The last approve or remove. */
    decidedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    check(
      "waitlist_state_check",
      sql`${t.state} in ('waiting', 'approved', 'removed')`,
    ),
    index("waitlist_waiting")
      .on(t.joinedAt)
      .where(sql`${t.state} = 'waiting'`),
  ],
);

/** API tokens. Only the SHA-256 hash is stored, so a token is shown once at creation. */
export const apiTokens = pgTable("api_tokens", {
  id: uuid().primaryKey().defaultRandom(),
  /** The person this token acts as. Becomes the owner and author of what it writes. */
  name: text().notNull(),
  tokenHash: text().notNull().unique(),
  /** The GitHub user this token belongs to. Null for tokens made by `token:create`. */
  userId: uuid().references(() => users.id, { onDelete: "set null" }),
  /** "manual" (token:create), "web" (browser sign-in) or "cli" (device flow). */
  source: text().notNull().default("manual"),
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp({ withTimezone: true }),
  /** Where the token was last used: client and machine (`pi/0.3.0 (tom-mini)`) and IP. */
  lastUsedAt: timestamp({ withTimezone: true }),
  lastClient: text(),
  lastIp: text(),
  /** The last request that used this token after it was revoked. */
  lastRejectedAt: timestamp({ withTimezone: true }),
  lastRejectedClient: text(),
  lastRejectedIp: text(),
});

/** Legacy pi turns and ratings. Older servers still write both tables during rollout. */
export const evalTurns = pgTable(
  "eval_turns",
  {
    id: uuid().primaryKey().defaultRandom(),
    owner: text().notNull(),
    /** The project key the turns were pushed for. Not a reference, as for sessions. */
    projectKey: text(),
    /** The agent's own session id, so a re-push updates the same rows. */
    agentSessionId: text().notNull(),
    turnIndex: integer().notNull(),
    prompt: text().notNull(),
    reply: text().notNull(),
    /** Memory texts injected for this prompt. */
    injected: jsonb().$type<string[]>().notNull().default([]),
    /** Rating per injected memory text: useful, irrelevant or wrong. */
    ratings: jsonb().$type<Record<string, string>>().notNull().default({}),
    at: timestamp({ withTimezone: true }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("eval_turns_turn_idx").on(
      t.owner,
      t.agentSessionId,
      t.turnIndex,
    ),
    index("eval_turns_owner_project_key_idx").on(t.owner, t.projectKey),
  ],
);

/** A person's verdict on a stored memory: was it worth extracting? */
export const memoryRatings = pgTable(
  "memory_ratings",
  {
    memoryId: uuid()
      .notNull()
      .references(() => memories.id, { onDelete: "cascade" }),
    owner: text().notNull(),
    rating: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.memoryId, t.owner] })],
);

/**
 * One model call: who caused it, which model ran and how many tokens it used.
 * Written for analytics now and billing later, so it is never edited after insert.
 */
export const usageEvents = pgTable(
  "usage_events",
  {
    id: uuid().primaryKey().defaultRandom(),
    /** The signed-in GitHub user. Null for admin tokens and CLI jobs such as re-embeds. */
    userId: uuid().references(() => users.id, { onDelete: "set null" }),
    /** Token name, kept so admin-token usage is still attributable. */
    principal: text(),
    /** API area that made the call, e.g. "search" or "sessions". "job" outside a request. */
    operation: text().notNull(),
    kind: text().notNull(),
    provider: text().notNull(),
    model: text().notNull(),
    inputTokens: integer().notNull(),
    outputTokens: integer().notNull(),
    /** Estimated cost in millionths of a US dollar. Null when the model has no known price. */
    costMicros: integer(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("usage_events_user_created_idx").on(t.userId, t.createdAt),
    index("usage_events_created_idx").on(t.createdAt),
  ],
);

export const serveSourceEnum = pgEnum("serve_source", [
  "core",
  "prompt",
  "search",
]);

/**
 * One memory handed to an agent: by /core at session start, by a prompt hook's
 * search, or by an explicit search. Written to rank memories by use later, so it
 * is never edited after insert.
 */
export const memoryServes = pgTable(
  "memory_serves",
  {
    id: uuid().primaryKey().defaultRandom(),
    memoryId: uuid()
      .notNull()
      .references(() => memories.id, { onDelete: "cascade" }),
    /** The project the request named. Null when it named none or one the caller can't see. */
    projectId: uuid().references(() => projects.id, { onDelete: "cascade" }),
    /** The signed-in GitHub user. Null for admin tokens. */
    userId: uuid().references(() => users.id, { onDelete: "set null" }),
    /** Token name of the caller. */
    principal: text().notNull(),
    source: serveSourceEnum().notNull(),
    /** The agent's own session id, when the client sent one. */
    sessionKey: text(),
    agent: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("memory_serves_memory_idx").on(t.memoryId, t.createdAt),
    index("memory_serves_session_idx").on(t.sessionKey),
  ],
);

/**
 * A subject a dream run grouped memories under, like "how auth works". Derived from
 * memories and safe to rebuild. Each belongs to one person in one project, since it
 * summarizes that person's view of the project, private memories included.
 */
export const concepts = pgTable(
  "concepts",
  {
    id: uuid().primaryKey().defaultRandom(),
    projectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    owner: text().notNull(),
    /** The area this concept is a subtopic of. Concepts nest one level only. */
    parentId: uuid().references((): AnyPgColumn => concepts.id, {
      onDelete: "set null",
    }),
    name: text().notNull(),
    summary: text().notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("concepts_project_owner_idx").on(t.projectId, t.owner)],
);

export const conceptMemories = pgTable(
  "concept_memories",
  {
    conceptId: uuid()
      .notNull()
      .references(() => concepts.id, { onDelete: "cascade" }),
    memoryId: uuid()
      .notNull()
      .references(() => memories.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.conceptId, t.memoryId] }),
    index("concept_memories_memory_idx").on(t.memoryId),
  ],
);

/** Two related concepts. Stored once, with the smaller id in `aId`. */
export const conceptLinks = pgTable(
  "concept_links",
  {
    aId: uuid()
      .notNull()
      .references(() => concepts.id, { onDelete: "cascade" }),
    bId: uuid()
      .notNull()
      .references(() => concepts.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.aId, t.bId] })],
);

/** One dream run, manual or scheduled. The schedule reads it to decide when the next is due. */
export const dreamRuns = pgTable(
  "dream_runs",
  {
    id: uuid().primaryKey().defaultRandom(),
    projectId: uuid()
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    owner: text().notNull(),
    /** "manual", "admin" or "daily". Older rows can say "count": enough memories had changed. */
    trigger: text().notNull(),
    model: text().notNull(),
    startedAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /** Null while running. */
    finishedAt: timestamp({ withTimezone: true }),
    memories: integer(),
    concepts: integer(),
    created: integer(),
    kept: integer(),
    removed: integer(),
    uncategorized: integer(),
    costMicros: integer(),
    error: text(),
  },
  (t) => [
    index("dream_runs_project_owner_idx").on(t.projectId, t.owner, t.startedAt),
  ],
);

export const webhookStateEnum = pgEnum("webhook_state", ["active", "disabled"]);
export const webhookDeliveryStateEnum = pgEnum("webhook_delivery_state", [
  "pending",
  "sending",
  "delivered",
  "failed",
  "cancelled",
]);

/**
 * A URL a person registered to hear about changes to their memories. The URL and
 * secret are sealed with `tokenCipher(…, "webhooks")`; only the host is plain, so
 * Settings can name it.
 */
export const webhooks = pgTable(
  "webhooks",
  {
    id: uuid().primaryKey().defaultRandom(),
    owner: text().notNull(),
    urlSealed: text().notNull(),
    urlHost: text().notNull(),
    secretSealed: text().notNull(),
    /** Of saved, updated, retired, superseded, deleted. */
    events: text().array().notNull(),
    /** Only this project's memories, and never practices. Null for all of the owner's. */
    projectId: uuid().references(() => projects.id, { onDelete: "cascade" }),
    state: webhookStateEnum().notNull().default("active"),
    /** Why it is disabled: failing, by_you or secret_unreadable. */
    disabledReason: text(),
    lastSuccessAt: timestamp({ withTimezone: true }),
    lastFailureAt: timestamp({ withTimezone: true }),
    lastStatus: integer(),
    lastError: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("webhooks_owner_state_idx").on(t.owner, t.state)],
);

/**
 * One memory change to send to one webhook. Written in the change's transaction
 * (`logEvent`), sent by the sweep in `webhook-sender.ts`. `id` is the `webhook-id`.
 */
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: uuid().primaryKey().defaultRandom(),
    webhookId: uuid()
      .notNull()
      .references(() => webhooks.id, { onDelete: "cascade" }),
    /** The change. A hard delete cascades it away, so unsent deliveries go with it. Null for `deleted`. */
    eventId: uuid().references(() => memoryEvents.id, { onDelete: "cascade" }),
    /** Set only for `memory.deleted`: the memory and its events are gone. */
    memoryId: uuid(),
    /** memory.saved, memory.updated, memory.retired, memory.superseded or memory.deleted. */
    type: text().notNull(),
    state: webhookDeliveryStateEnum().notNull().default("pending"),
    /** Attempts claimed so far, a crashed one included. At most 8. */
    attempts: integer().notNull().default(0),
    nextAttemptAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    /** While `sending`: when another sweep may claim it again. */
    leaseUntil: timestamp({ withTimezone: true }),
    /**
     * Its webhook was disabled while this was `sending`. The attempt under way
     * may finish and is recorded, but the row is cancelled then, never retried,
     * even if the webhook was enabled again meanwhile.
     */
    stopped: boolean().notNull().default(false),
    lastStatus: integer(),
    lastError: text(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp({ withTimezone: true }),
  },
  (t) => [
    index("webhook_deliveries_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.state} in ('pending', 'sending')`),
    index("webhook_deliveries_webhook_idx").on(t.webhookId, t.state),
    index("webhook_deliveries_event_idx").on(t.eventId),
    index("webhook_deliveries_finished_idx")
      .on(t.finishedAt)
      .where(sql`${t.finishedAt} is not null`),
  ],
);
