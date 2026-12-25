import { type ReactNode, useCallback, useEffect, useState } from "react";
import { ApiError, api, type Project } from "./api";
import { Markdown } from "./Markdown";
import { ago } from "./time";

export interface Memory {
  id: string;
  scope: "user" | "project" | "team";
  content: string;
  tags?: string[];
  status: "active" | "possibly_stale" | "superseded" | "retired";
  staleReason: string | null;
  /** Why the memory says the code is wrong, until someone settles it. */
  objection?: string | null;
  /** Whether the reader wrote it: only the author can settle an objection. */
  mine?: boolean;
  pathPrefix: string | null;
  supersededBy: string | null;
  createdAt: string;
  warning?: string | null;
  project?: string | null;
  anchors?: { path: string; symbol: string | null }[];
  /** How often it reached your agents. Absent from search results. */
  uses?: number;
  lastUsedAt?: string | null;
}

/** "Used 3 times, last 2 days ago", or "Not used yet". */
export function usage(m: Pick<Memory, "uses" | "lastUsedAt">): string | null {
  if (m.uses === undefined) return null;
  if (!m.uses || !m.lastUsedAt) return "Not used yet";
  return `Used ${m.uses === 1 ? "once" : `${m.uses} times`}, last ${ago(m.lastUsedAt)}`;
}

function Row({
  m,
  project,
  projectName,
  knownTags,
  onChange,
}: {
  m: Memory;
  project: string;
  /** The memory's project as the API names it, shown when listing every project. */
  projectName?: string;
  knownTags: string[];
  onChange: () => void;
}) {
  const [newTag, setNewTag] = useState("");
  const [error, setError] = useState<string | null>(null);
  const act = async (fn: () => Promise<unknown>) => {
    try {
      setError(null);
      await fn();
      onChange();
    } catch (e) {
      setError((e as Error).message);
      if (e instanceof ApiError && e.status === 409) onChange();
    }
  };
  const [open, setOpen] = useState(false);
  const clean = newTag.trim().toLowerCase().replace(/\s+/g, "-");
  const options = knownTags.filter(
    (t) => !m.tags?.includes(t) && t.includes(clean),
  );
  const canCreate =
    clean !== "" && !knownTags.includes(clean) && !m.tags?.includes(clean);
  const addTag = (tag: string) => {
    setNewTag("");
    if (!tag || m.tags?.includes(tag)) return;
    if (
      tag === "practice" &&
      !window.confirm("A practice follows you into every project. Continue?")
    )
      return;
    void act(() =>
      api(`/memories/${m.id}`, {
        method: "PATCH",
        body: { tags: [...(m.tags ?? []), tag] },
      }),
    );
  };
  const history = m.status === "superseded" || m.status === "retired";
  return (
    <li className="memory">
      <Markdown text={m.content} />
      <div className="flex flex-wrap items-center gap-1">
        {m.tags?.map((t) => (
          <span key={t} className="badge badge-info badge-sm gap-1">
            {t}
            {!history && (t !== "practice" || project) && (
              <button
                type="button"
                className="cursor-pointer"
                aria-label={`Remove tag ${t}`}
                onClick={() =>
                  act(() =>
                    api(`/memories/${m.id}`, {
                      method: "PATCH",
                      body: {
                        tags: (m.tags ?? []).filter((x) => x !== t),
                        // Un-practicing sends it back to the project you're looking at.
                        ...(t === "practice"
                          ? { project: { key: project } }
                          : {}),
                      },
                    }),
                  )
                }
              >
                ×
              </button>
            )}
          </span>
        ))}
        {!history && (
          <div className="relative">
            <input
              className="input input-xs w-28"
              aria-label="Add tag"
              placeholder="+ tag"
              value={newTag}
              onFocus={() => setOpen(true)}
              onBlur={() => setOpen(false)}
              onChange={(e) => setNewTag(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") return setOpen(false);
                if (e.key !== "Enter") return;
                e.preventDefault();
                addTag(clean);
              }}
            />
            {open && options.length + (canCreate ? 1 : 0) > 0 && (
              <ul
                aria-label="Tag suggestions"
                className="menu bg-base-100 border-base-300 absolute z-10 mt-1 max-h-48 w-44 overflow-auto rounded-box border p-1 shadow"
              >
                {options.map((t) => (
                  <li key={t}>
                    {/* mouseDown, not click: the input's blur would close the list first. */}
                    <button
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        addTag(t);
                      }}
                    >
                      {t}
                    </button>
                  </li>
                ))}
                {canCreate && (
                  <li>
                    <button
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        addTag(clean);
                      }}
                    >
                      Create “{clean}”
                    </button>
                  </li>
                )}
              </ul>
            )}
          </div>
        )}
      </div>
      {!history && m.objection && (
        <div role="note" className="border-warning my-2 border-l-4 pl-3">
          <p>
            <strong>The code no longer follows this memory.</strong>{" "}
            {m.objection}
          </p>
          {m.mine && (
            <div className="actions">
              <button
                className="btn btn-sm"
                type="button"
                title="Keeps the memory as it is"
                onClick={() =>
                  act(() =>
                    api(`/memories/${m.id}/staleness`, {
                      method: "PUT",
                      body: { stale: false, objection: m.objection },
                    }),
                  )
                }
              >
                The memory is right
              </button>
              <button
                className="btn btn-sm"
                type="button"
                title="Retires the memory. You can undo it in Activity."
                onClick={() =>
                  act(() => api(`/memories/${m.id}`, { method: "DELETE" }))
                }
              >
                The change was meant
              </button>
            </div>
          )}
        </div>
      )}
      <small>
        {!project && m.project ? `${projectName ?? m.project} · ` : ""}
        {m.scope}
        {m.pathPrefix ? ` · ${m.pathPrefix}` : ""}
        {m.status !== "active" ? ` · ${m.status.replace("_", " ")}` : ""}
        {m.staleReason ? ` (${m.staleReason})` : ""}
        {m.anchors?.length
          ? ` · ${m.anchors.map((a) => (a.symbol ? `${a.path}#${a.symbol}` : a.path)).join(", ")}`
          : ""}
        {!history && usage(m) ? ` · ${usage(m)}` : ""}
      </small>
      {!history && (
        <div className="actions">
          <button
            className="btn btn-sm btn-error btn-outline"
            type="button"
            onClick={() => {
              if (window.confirm("Retire this memory? It stays in history."))
                act(() => api(`/memories/${m.id}`, { method: "DELETE" }));
            }}
          >
            Retire
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </li>
  );
}

/**
 * `concept` narrows the list: a concept id, "none" for memories in no concept,
 * or "practices". Search ignores it and looks across every memory.
 */
export function Memories({
  project,
  projects = [],
  concept = "",
  filter,
}: {
  project: string;
  /** Every project you can see, for naming each memory's project when `project` is empty. */
  projects?: Project[];
  concept?: string;
  filter?: ReactNode;
}) {
  const [tag, setTag] = useState("");
  const [knownTags, setKnownTags] = useState<string[]>(["practice"]);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState("");
  const [status, setStatus] = useState("");
  const [items, setItems] = useState<Memory[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const q = new URLSearchParams();
      if (project) q.set("project", project);
      if (scope) q.set("scope", scope);
      if (status) q.set("status", status);
      if (tag) q.set("tag", tag);
      if (concept === "practices") {
        q.set("scope", "user");
        q.set("tag", "practice");
      } else if (concept) q.set("concept", concept);
      const r = query.trim()
        ? await api<{ results: Memory[] }>("/search", {
            body: {
              query: query.trim(),
              source: "web",
              ...(project ? { project } : {}),
              ...(scope ? { scope } : {}),
              ...(status ? { status } : {}),
              ...(tag ? { tag } : {}),
            },
          }).then((x) => x.results)
        : await api<{ items: Memory[] }>(`/memories?${q}`).then((x) => x.items);
      setItems(r);
      setKnownTags((k) =>
        [...new Set([...k, ...r.flatMap((m) => m.tags ?? [])])].sort(),
      );
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [project, scope, status, tag, query, concept]);

  useEffect(() => {
    const t = setTimeout(load, query ? 250 : 0);
    return () => clearTimeout(t);
  }, [load, query]);

  return (
    <section>
      <div className="filters">
        <input
          className="input input-sm"
          type="search"
          aria-label="Search memories"
          placeholder="Search…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {filter}
        <select
          className="select select-sm w-auto"
          aria-label="Scope"
          value={scope}
          onChange={(e) => setScope(e.target.value)}
        >
          <option value="">All scopes</option>
          <option value="project">Project (private)</option>
          <option value="team">Team</option>
          <option value="user">Mine</option>
        </select>
        <select
          className="select select-sm w-auto"
          aria-label="Tag"
          value={tag}
          onChange={(e) => setTag(e.target.value)}
        >
          <option value="">All tags</option>
          {knownTags.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        <select
          className="select select-sm w-auto"
          aria-label="Status"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          <option value="">Current</option>
          <option value="possibly_stale">Possibly stale</option>
          <option value="superseded">History (superseded)</option>
          <option value="retired">Retired</option>
        </select>
      </div>
      {error && <p role="alert">{error}</p>}
      {!loading && items.length === 0 && !error && <p>No memories.</p>}
      <ul className="memories">
        {items.map((m) => (
          <Row
            key={m.id}
            m={m}
            project={project}
            projectName={projects.find((p) => p.key === m.project)?.name}
            knownTags={knownTags}
            onChange={load}
          />
        ))}
      </ul>
    </section>
  );
}
