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
  /**
   * Held while any request is out, so the section runs one at a time: a
   * second Add or row action, even in the same tick, sends nothing.
   */
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);

  /**
   * Runs one change and applies its answer, then reloads the list, all under
   * the lock. An error shows under the list; a change that failed skips the
   * reload. A row action that gets 404 found its webhook deleted elsewhere:
   * its row goes and the list still reloads. A list without the shown
   * secret's webhook clears the secret.
   */
  const run = useCallback(
    async (change?: () => Promise<void>, row?: Webhook) => {
      if (lock.current) return;
      lock.current = true;
      setBusy(true);
      setError(null);
      try {
        await change?.().catch((e: unknown) => {
          if (!(row && e instanceof ApiError && e.status === 404)) throw e;
          setHooks((h) => h && h.filter((x) => x.id !== row.id));
          setSecret((s) => (s?.id === row.id ? null : s));
          setTests(({ [row.id]: _, ...t }) => t);
          setError(`The webhook to ${row.host} was already deleted.`);
        });
        const { items } = await api<{ items: Webhook[] }>("/settings/webhooks");
        setHooks(items);
        setSecret((s) => (s && items.some((x) => x.id === s.id) ? s : null));
      } catch (e) {
        if (!change && e instanceof ApiError && e.status === 404)
          setHidden(true);
        else setError((e as Error).message);
      } finally {
        lock.current = false;
        setBusy(false);
      }
    },
    [],
  );
  useEffect(() => {
    void run();
  }, [run]);

  /** Puts a webhook the server just answered with into the list. */
  const put = (w: Webhook) =>
    setHooks((h) => h && h.map((x) => (x.id === w.id ? w : x)));

  const add = (e: FormEvent) => {
    e.preventDefault();
    const sent = url;
    return run(async () => {
      const { secret, ...w } = await api<Webhook & { secret: string }>(
        "/settings/webhooks",
        {
          method: "POST",
          body: { url: sent, events, ...(project ? { project } : {}) },
        },
      );
      setHooks((h) => h && [...h, w]);
      setSecret({ id: w.id, host: w.host, secret });
      // Keeps a URL typed while Add was waiting.
      setUrl((now) => (now === sent ? "" : now));
    });
  };

  const rotate = (w: Webhook) => {
    if (
      !confirm(
        `Rotate the secret for ${w.host}? Deliveries are signed with the new one from now on.`,
      )
    )
      return;
    return run(async () => {
      const { secret, ...dto } = await api<Webhook & { secret: string }>(
        `/settings/webhooks/${w.id}/rotate`,
        { method: "POST" },
      );
      put(dto);
      setSecret({ id: w.id, host: w.host, secret });
    }, w);
  };

  const remove = (w: Webhook) => {
    if (!confirm(`Delete the webhook to ${w.host}?`)) return;
    return run(async () => {
      await api(`/settings/webhooks/${w.id}`, { method: "DELETE" });
      setHooks((h) => h && h.filter((x) => x.id !== w.id));
      setSecret((s) => (s?.id === w.id ? null : s));
    }, w);
  };

  const toggle = (w: Webhook) =>
    run(
      async () =>
        put(
          await api<Webhook>(`/settings/webhooks/${w.id}`, {
            method: "PATCH",
            body: { enabled: !w.enabled },
          }),
        ),
      w,
    );

  /**
   * The server records a test's answer as the webhook's last response, so
   * the row shows it too, even if the reload fails.
   */
  const test = (w: Webhook) =>
    run(async () => {
      setTests((t) => ({ ...t, [w.id]: "sending" }));
      let r: TestResult;
      try {
        r = await api<TestResult>(`/settings/webhooks/${w.id}/test`, {
          method: "POST",
        });
        setHooks(
          (h) =>
            h &&
            h.map((x) =>
              x.id === w.id
                ? { ...x, lastStatus: r.status, lastError: r.error }
                : x,
            ),
        );
      } catch (e) {
        if (e instanceof ApiError && e.status === 404) throw e;
        r = { status: null, error: (e as Error).message };
      }
      setTests((t) => ({ ...t, [w.id]: r }));
    }, w);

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
          disabled={busy || url.trim() === "" || events.length === 0}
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
                        disabled={busy}
                        onClick={() => test(w)}
                      >
                        Send test
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-outline"
                        disabled={busy}
                        onClick={() => toggle(w)}
                      >
                        {w.enabled ? "Disable" : "Enable"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-outline"
                        disabled={busy}
                        onClick={() => rotate(w)}
                      >
                        Rotate secret
                      </button>
                      <button
                        type="button"
                        className="btn btn-xs btn-outline"
                        disabled={busy}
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
