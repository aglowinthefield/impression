import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { ApiError, api, type Project } from "./api";
import { Command } from "./Start";
import { ago } from "./time";

const EVENTS = ["saved", "updated", "retired", "superseded", "deleted"];

interface Webhook {
  id: string;
  host: string;
  events: string[];
  project: string | null;
  enabled: boolean;
  disabledReason: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastStatus: number | null;
  lastError: string | null;
  createdAt: string;
}

interface TestResult {
  status: number | null;
  error: string | null;
}

/** Why a webhook is off, in words. */
const OFF: Record<string, string> = {
  failing: "Off: deliveries kept failing",
  by_you: "Off: you turned it off",
  secret_unreadable: "Off: its secret can't be read, add it again",
};

/**
 * Your webhooks: add one, see how its deliveries went, test, turn off, rotate
 * the secret or delete. Hidden when the server has no webhook routes.
 */
export function Webhooks({ projects }: { projects: Project[] }) {
  const [hooks, setHooks] = useState<Webhook[] | null>(null);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [events, setEvents] = useState<string[]>(EVENTS);
  const [project, setProject] = useState("");
  /** The secret just made or rotated, shown until Done or its webhook is deleted. */
  const [secret, setSecret] = useState<{
    id: string;
    host: string;
    secret: string;
  } | null>(null);
  const [tests, setTests] = useState<Record<string, TestResult | "sending">>(
    {},
  );
  /** True while a create is in flight, so Add can't send a second one. */
  const [adding, setAdding] = useState(false);
  /** Rows with an action in flight; each row runs one at a time. */
  const [busy, setBusy] = useState<Record<string, true>>({});
  /** The list as last rendered, for answers that land after it changed. */
  const listed = useRef(hooks);
  useEffect(() => {
    listed.current = hooks;
  }, [hooks]);

  /** Counts loads, so only the latest one's answer lands. */
  const loads = useRef(0);
  const load = useCallback(async () => {
    const n = ++loads.current;
    try {
      const r = await api<{ items: Webhook[] }>("/settings/webhooks");
      if (n === loads.current) setHooks(r.items);
    } catch (e) {
      if (n !== loads.current) return;
      if (e instanceof ApiError && e.status === 404) setHidden(true);
      else setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  /** Runs one change, then reloads the list; an error shows under it. */
  const act = async (f: () => Promise<void>) => {
    try {
      setError(null);
      await f();
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /** Runs one action on a row, with the row's other actions off meanwhile. */
  const onRow = async (id: string, f: () => Promise<void>) => {
    setBusy((b) => ({ ...b, [id]: true }));
    try {
      await f();
    } finally {
      setBusy(({ [id]: _, ...b }) => b);
    }
  };

  /** Puts a webhook the server just answered with into the list. */
  const put = (w: Webhook) =>
    setHooks((h) => h && h.map((x) => (x.id === w.id ? w : x)));

  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (adding) return;
    setAdding(true);
    try {
      await act(async () => {
        const w = await api<Webhook & { secret: string }>(
          "/settings/webhooks",
          {
            method: "POST",
            body: { url, events, ...(project ? { project } : {}) },
          },
        );
        setSecret({ id: w.id, host: w.host, secret: w.secret });
        setUrl("");
      });
    } finally {
      setAdding(false);
    }
  };

  const rotate = (w: Webhook) => {
    if (
      !confirm(
        `Rotate the secret for ${w.host}? Deliveries are signed with the new one from now on.`,
      )
    )
      return;
    return onRow(w.id, () =>
      act(async () => {
        const { secret, ...dto } = await api<Webhook & { secret: string }>(
          `/settings/webhooks/${w.id}/rotate`,
          { method: "POST" },
        );
        // Deleted while the rotate was out: its secret is no use to anyone.
        if (!listed.current?.some((x) => x.id === w.id)) return;
        put(dto);
        setSecret({ id: w.id, host: w.host, secret });
      }),
    );
  };

  const remove = (w: Webhook) => {
    if (!confirm(`Delete the webhook to ${w.host}?`)) return;
    return onRow(w.id, () =>
      act(async () => {
        await api(`/settings/webhooks/${w.id}`, { method: "DELETE" });
        // Gone whatever the reload says: its row and any secret shown for it.
        setHooks((h) => h && h.filter((x) => x.id !== w.id));
        setSecret((s) => (s?.id === w.id ? null : s));
      }),
    );
  };

  const toggle = (w: Webhook) =>
    onRow(w.id, () =>
      act(async () => {
        // Its new state shows whatever the reload says.
        put(
          await api<Webhook>(`/settings/webhooks/${w.id}`, {
            method: "PATCH",
            body: { enabled: !w.enabled },
          }),
        );
      }),
    );

  const test = (w: Webhook) => onRow(w.id, () => sendTest(w));
  const sendTest = async (w: Webhook) => {
    setTests((t) => ({ ...t, [w.id]: "sending" }));
    try {
      const r = await api<TestResult>(`/settings/webhooks/${w.id}/test`, {
        method: "POST",
      });
      setTests((t) => ({ ...t, [w.id]: r }));
    } catch (e) {
      setTests((t) => ({
        ...t,
        [w.id]: { status: null, error: (e as Error).message },
      }));
    }
    await load();
  };

  if (hidden || (hooks === null && error === null)) return null;
  if (hooks === null)
    return (
      <section className="mt-8">
        <h2 className="text-base font-semibold">Webhooks</h2>
        <p role="alert">{error}</p>
      </section>
    );

  const nameOf = (key: string) =>
    projects.find((p) => p.key === key)?.name ?? key;

  return (
    <section className="mt-8">
      <h2 className="text-base font-semibold">Webhooks</h2>
      <p className="text-sm">
        Impression POSTs each change to your memories to these URLs, signed with
        the webhook's secret.
      </p>
      <form className="mt-2 flex flex-wrap items-end gap-3" onSubmit={add}>
        <label className="flex flex-col gap-1">
          <span>URL</span>
          <input
            className="input input-sm w-72"
            type="url"
            placeholder="https://"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
        <fieldset className="flex items-center gap-3">
          <legend className="sr-only">Events</legend>
          {EVENTS.map((ev) => (
            <label key={ev} className="flex items-center gap-1">
              <input
                type="checkbox"
                className="checkbox checkbox-sm"
                checked={events.includes(ev)}
                onChange={(e) =>
                  setEvents(
                    e.target.checked
                      ? EVENTS.filter((x) => x === ev || events.includes(x))
                      : events.filter((x) => x !== ev),
                  )
                }
              />
              {ev}
            </label>
          ))}
        </fieldset>
        <select
          className="select select-sm w-auto"
          aria-label="Project"
          value={project}
          onChange={(e) => setProject(e.target.value)}
        >
          <option value="">All your memories</option>
          {projects.map((p) => (
            <option key={p.key} value={p.key}>
              {p.name}
            </option>
          ))}
        </select>
        <button
          className="btn btn-sm btn-primary"
          type="submit"
          disabled={adding || url.trim() === "" || events.length === 0}
        >
          Add
        </button>
      </form>
      {secret && (
        <div className="mt-3">
          <p className="text-sm">
            Signing secret for {secret.host}. Copy it now; it won't be shown
            again.
          </p>
          <Command text={secret.secret} />
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => setSecret(null)}
          >
            Done
          </button>
        </div>
      )}
      {hooks.length > 0 && (
        <table className="table table-sm mt-2">
          <thead>
            <tr>
              <th>Host</th>
              <th>State</th>
              <th>Last success</th>
              <th>Last response</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {hooks.map((w) => {
              const t = tests[w.id];
              const off = busy[w.id] === true;
              return (
                <tr key={w.id}>
                  <td>
                    {w.host}
                    <div className="opacity-60">
                      {w.events.join(", ")} ·{" "}
                      {w.project ? nameOf(w.project) : "all your memories"}
                    </div>
                  </td>
                  <td
                    className={
                      w.enabled || w.disabledReason === "by_you"
                        ? undefined
                        : "text-error"
                    }
                  >
                    {w.enabled ? "On" : (OFF[w.disabledReason ?? ""] ?? "Off")}
                  </td>
                  <td>{w.lastSuccessAt ? ago(w.lastSuccessAt) : "never"}</td>
                  <td>
                    <span className="tabular-nums">{w.lastStatus}</span>
                    {w.lastError && (
                      <span className="opacity-60"> {w.lastError}</span>
                    )}
                  </td>
                  <td className="text-right">
                    <div className="flex flex-wrap justify-end gap-1">
                      <button
                        type="button"
                        className="btn btn-xs btn-outline"
                        disabled={off}
                        onClick={() => test(w)}
                      >
                        Send test
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-outline"
                        disabled={off}
                        onClick={() => toggle(w)}
                      >
                        {w.enabled ? "Disable" : "Enable"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-outline"
                        disabled={off}
                        onClick={() => rotate(w)}
                      >
                        Rotate secret
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-outline"
                        disabled={off}
                        onClick={() => remove(w)}
                      >
                        Delete
                      </button>
                    </div>
                    {t && (
                      <div role="status" className="mt-1">
                        {testText(t)}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function testText(t: TestResult | "sending"): string {
  if (t === "sending") return "Sending test…";
  if (t.status !== null && t.status >= 200 && t.status < 300 && !t.error)
    return `Test delivered: ${t.status}`;
  return `Test failed: ${[t.status, t.error].filter((x) => x !== null).join(" ")}`;
}
