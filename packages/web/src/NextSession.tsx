import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Pencil } from "lucide-react";
import { Courier } from "./Courier";
import { api } from "./api";
import "./NextSession.css";

type Item = {
  id: string;
  content: string;
  tags: string[];
  editable: boolean;
  /** Its check found code that breaks its reason, so the agent is told to ask. */
  objecting?: boolean;
  scope: "user" | "team" | "project";
};
interface Preview {
  items: Item[];
  tokens: number;
  budget: number;
  reachable: boolean;
}

function Correction({
  item,
  done,
  cancel,
}: {
  item: Item;
  done: () => void;
  cancel: () => void;
}) {
  const [text, setText] = useState(item.content);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const unchanged = !text.trim() || text.trim() === item.content;
  async function save() {
    if (unchanged || saving) return;
    setSaving(true);
    try {
      await api(`/memories/${item.id}`, {
        method: "PATCH",
        body: { content: text.trim(), expectedContent: item.content },
      });
    } catch (e) {
      setSaving(false);
      setError((e as Error).message);
      return;
    }
    done();
  }
  return (
    <div className="correction">
      {item.scope === "team" && (
        <p>Everyone on the team will see this change.</p>
      )}
      <textarea
        autoFocus
        rows={Math.min(12, Math.max(3, Math.ceil(text.length / 70) + 1))}
        maxLength={10000}
        aria-label="Edit memory"
        value={text}
        disabled={saving}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !saving) cancel();
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void save();
        }}
      />
      <div>
        <button
          className="commit"
          title="Save changes (Ctrl or ⌘ + Enter)"
          type="button"
          disabled={saving || unchanged}
          onClick={save}
        >
          <Check size={14} aria-hidden />
          {saving ? "Saving…" : "Save memory"}
        </button>
        <button type="button" onClick={cancel} disabled={saving}>
          Cancel
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

/** The default session-start set, with practices first as in the CLI hook. */
export function NextSession({
  project,
  filter,
}: {
  project: string;
  filter?: ReactNode;
}) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState("");
  const [revision, setRevision] = useState(0);
  const [refocus, setRefocus] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  // After an edit, focus goes back to that memory, or to the heading if it left the list.
  useEffect(() => {
    if (!refocus || !preview) return;
    (document.getElementById(`edit-${refocus}`) ?? heading.current)?.focus();
    setRefocus("");
  }, [refocus, preview]);
  useEffect(() => {
    if (!project) return;
    let current = true;
    const params = new URLSearchParams({ project, source: "web" });
    void api<Preview>(`/core?${params}`).then(
      (result) => {
        if (current) {
          result.items.sort(
            (a, b) =>
              Number(b.tags.includes("practice")) -
              Number(a.tags.includes("practice")),
          );
          setPreview(result);
        }
      },
      (err: Error) => {
        if (current) setError(err.message);
      },
    );
    return () => {
      current = false;
    };
  }, [project, revision]);
  function reload() {
    setError("");
    setPreview(null);
    setRevision((n) => n + 1);
  }
  return (
    <section className="next-session" aria-label="Next session">
      <header className="preview-heading">
        <div>
          <h2 ref={heading} tabIndex={-1}>
            Next session
          </h2>
          {filter}
        </div>
        <Courier />
      </header>
      {!project ? (
        <p>Pick a repo to see what your agent would get.</p>
      ) : error ? (
        <p role="alert">
          {error}{" "}
          <button type="button" onClick={reload}>
            Try again
          </button>
        </p>
      ) : !preview ? (
        <p role="status">Checking the next session…</p>
      ) : (
        <>
          <div className="preview-summary">
            <p>
              What your agent would get at the repo root, before prompt matches.
            </p>
            <span>
              {preview.items.length}{" "}
              {preview.items.length === 1 ? "memory" : "memories"} · ≈{" "}
              {preview.tokens} / {preview.budget} tokens
            </span>
          </div>
          {!preview.reachable && (
            <p role="alert">
              Impression can’t access this repo. Only personal memories can
              appear.
            </p>
          )}
          {!preview.items.length ? (
            <p>No memories fit this session.</p>
          ) : (
            <ol>
              {preview.items.map((m, i) => (
                <li key={m.id}>
                  <span className="position" aria-hidden="true">
                    {String(i + 1).padStart(2, "0")}
                  </span>
                  {m.id === editing ? (
                    <Correction
                      item={m}
                      cancel={() => {
                        setEditing("");
                        setRefocus(m.id);
                      }}
                      done={() => {
                        setEditing("");
                        setRefocus(m.id);
                        reload();
                      }}
                    />
                  ) : (
                    <>
                      <div>
                        {m.scope !== "project" && (
                          <span className="practice">
                            {m.scope === "team"
                              ? "Shared with team"
                              : m.tags.includes("practice")
                                ? "Practice"
                                : "Personal"}
                          </span>
                        )}
                        <p>{m.content}</p>
                        {m.objecting && (
                          <p className="practice">
                            The code no longer follows this. Your agent is told
                            to ask which is right.
                          </p>
                        )}
                      </div>
                      {m.editable && (
                        <button
                          type="button"
                          id={`edit-${m.id}`}
                          disabled={!!editing}
                          aria-label={`Edit memory ${i + 1}`}
                          onClick={() => setEditing(m.id)}
                        >
                          <Pencil size={13} aria-hidden />
                          Edit
                        </button>
                      )}
                    </>
                  )}
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </section>
  );
}
