import { type ReactNode, useState } from "react";
import { api } from "../api";
import { Markdown } from "../Markdown";
import { DAY, type House, short, type VillageData } from "./data";
import type { Lane, Layout } from "./layout";
import type { Palette } from "./palette";
import { evening, type Standing } from "./state";

/** Everything the words beside the map need to know. */
export interface Place {
  data: VillageData;
  layout: Layout;
  standings: Standing[];
  calls: number[][];
  t: number;
  live: boolean;
  covering: Palette["covering"];
  open: (house: number) => void;
}

const dateOf = (at: number, year = false) =>
  new Date(at).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "long",
    ...(year ? { year: "numeric" } : {}),
  });
/** "yesterday", "9 days ago", "in June". */
export function since(at: number, t: number): string {
  const midnight = (x: number) => new Date(x).setHours(0, 0, 0, 0);
  const days = Math.round((midnight(t) - midnight(at)) / DAY);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 45) return `${days} days ago`;
  return `on ${dateOf(at)}`;
}
const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;
const whose = (by: string, agent: string | null, you: string) =>
  `${by === you ? "your" : `${by}'s`} ${agent ?? "agent"}`;
const villageOf = (p: Place, i: number) =>
  p.layout.hamlets.find((h) => h.id === p.layout.plots[i]?.lane.village)
    ?.name ?? "";

type MarkKind = "doubt" | "new" | "cover" | "gone" | "none";
function Mark({ kind, covering }: { kind: MarkKind; covering?: string }) {
  if (kind === "none") return <i className="mark" />;
  return (
    <svg
      className="mark"
      data-kind={kind}
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
      {kind === "doubt" && <path d="M4 15V2l9 3-9 4" />}
      {kind === "new" && (
        <path d="M8 2v4M8 10v4M2.5 6l3.8 1.2M9.8 8.9l3.5 1.6M13.4 5.8 9.7 7.2M6.2 9l-3.4 2.2" />
      )}
      {kind === "gone" && <path d="M2 14h12M6 14V7l4-1v8" />}
      {kind === "cover" &&
        (covering === "snow" ? (
          <path d="M8 1.5v13M2.4 4.8l11.2 6.4M13.6 4.8 2.4 11.2" />
        ) : (
          <path d="M3 14C4 8 6 5 13 2c0 6-3 9-8 8.6" />
        ))}
    </svg>
  );
}
export function markOf(s: Standing): MarkKind {
  if (s.gone) return "gone";
  if (s.doubted) return "doubt";
  if (s.isNew) return "new";
  return s.cover > 1 ? "cover" : "none";
}

function Rows({
  place,
  houses,
  note,
  most = 4,
}: {
  place: Place;
  houses: number[];
  note?: (house: number) => string;
  most?: number;
}) {
  const [all, setAll] = useState(false);
  return (
    <ul className="rows">
      {houses.slice(0, all ? undefined : most).map((i) => {
        const s = place.standings[i] as Standing;
        return (
          <li key={i}>
            <button type="button" onClick={() => place.open(i)}>
              <Mark kind={markOf(s)} covering={place.covering} />
              <span>{short(s.text, 72)}</span>
              <small>{note ? note(i) : villageOf(place, i)}</small>
            </button>
          </li>
        );
      })}
      {!all && houses.length > most + 1 && (
        <li>
          <button type="button" className="more" onClick={() => setAll(true)}>
            {houses.length - most} more
          </button>
        </li>
      )}
      {!all && houses.length === most + 1 && (
        <Rows place={place} houses={houses.slice(most)} note={note} />
      )}
    </ul>
  );
}

/** What changed since last evening, in the order you'd want to be told. */
export function Letter({
  place,
  loud,
  onVisit,
  onLane,
  onReplay,
}: {
  place: Place;
  loud: string | null;
  onVisit: (key: string | null) => void;
  onLane: (id: string) => void;
  onReplay: () => void;
}) {
  const { data, layout, standings, t, live, covering } = place;
  const [allVisits, setAllVisits] = useState(false);
  const from = evening(t);
  const which = (f: (s: Standing, i: number) => boolean) =>
    standings.flatMap((s, i) => (s.built && f(s, i) ? [i] : []));
  const doubted = which((s) => s.doubted);
  const fresh = which((s) => s.isNew);
  const buried = which((s) => !s.gone && s.cover >= 2).sort(
    (a, b) => (standings[b]?.quiet ?? 0) - (standings[a]?.quiet ?? 0),
  );
  const visits = data.visits.filter((v) => v.at >= from && v.at <= t);
  const month = data.visits.filter(
    (v) => v.at < from && v.at > from - 28 * DAY,
  );
  const usual = (month.length / 28) * ((t - from) / DAY);
  const signs = data.concepts.filter((c) => c.at >= from && c.at <= t);
  const title =
    visits.length === 0
      ? "Nobody called"
      : visits.length > usual * 1.4
        ? "A busy night"
        : visits.length < usual * 0.6
          ? "A quiet night"
          : "A usual night";
  return (
    <div className="letter">
      <h1>{title}</h1>
      <p className="small-print">
        {dateOf(t, !live)} ·{" "}
        {count(
          standings.filter((s) => s.built && !s.gone).length,
          "memory",
          "memories",
        )}
      </p>
      {visits.length > 0 && (
        <p className="lead">
          Your agents called{" "}
          {visits.length === 1 ? "once" : `${visits.length} times`} since last
          evening
          {fresh.length > 0 &&
            `, and ${count(fresh.length, "new memory", "new memories")} arrived`}
          .{" "}
          <button type="button" className="textual" onClick={onReplay}>
            Watch the night
          </button>
        </p>
      )}
      {doubted.length > 0 && (
        <section>
          <h2>
            {doubted.length === 1
              ? "One memory is disputed"
              : `${doubted.length} memories are disputed`}
          </h2>
          <Rows
            place={place}
            houses={doubted.sort(
              (a, b) =>
                Number(data.houses[b]?.mine) - Number(data.houses[a]?.mine),
            )}
          />
        </section>
      )}
      {(fresh.length > 0 || signs.length > 0) && (
        <section>
          <h2>New since last evening</h2>
          {signs.map((c) => (
            <p key={c.id} className="dreamt">
              A dream named a lane{" "}
              <button
                type="button"
                className="textual"
                onClick={() => onLane(c.id)}
              >
                {c.name}
              </button>
              .
            </p>
          ))}
          <Rows place={place} houses={fresh} />
        </section>
      )}
      {buried.length > 0 && (
        <section>
          <h2>{covering === "snow" ? "Under the snow" : "Under the ivy"}</h2>
          <Rows
            place={place}
            houses={buried}
            note={(i) => `${Math.round(standings[i]?.quiet ?? 0)} days`}
          />
        </section>
      )}
      {visits.length > 0 && (
        <section>
          <h2>Who called</h2>
          <ul className="rows">
            {visits
              .toReversed()
              .slice(0, allVisits ? undefined : 5)
              .map((v) => (
                <li key={v.key}>
                  <button
                    type="button"
                    aria-pressed={loud === v.key}
                    onClick={() => onVisit(loud === v.key ? null : v.key)}
                  >
                    <time>
                      {new Date(v.at).toLocaleTimeString("en-GB", {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </time>
                    <span>
                      {v.agent ?? "agent"}, {count(v.stops.length, "house")}
                    </span>
                    <small>
                      {layout.hamlets.find((h) => h.id === v.project)?.name}
                    </small>
                  </button>
                </li>
              ))}
            {!allVisits && visits.length > 5 && (
              <li>
                <button
                  type="button"
                  className="more"
                  onClick={() => setAllVisits(true)}
                >
                  {visits.length - 5} more
                </button>
              </li>
            )}
          </ul>
        </section>
      )}
    </div>
  );
}
export function LanePanel({ place, lane }: { place: Place; lane: Lane }) {
  const here = lane.houses.filter((i) => place.standings[i]?.built);
  const concept = place.data.concepts.find((c) => c.id === lane.id);
  return (
    <div className="letter">
      <h2 className="lane-title">{lane.name || "The outskirts"}</h2>
      <p className="lead">
        {concept?.summary ?? "Memories that belong to no lane yet."}
      </p>
      <Rows
        place={place}
        houses={here}
        most={99}
        note={(i) => {
          const s = place.standings[i] as Standing;
          return s.gone
            ? "retired"
            : s.uses
              ? `${s.uses} calls`
              : "no calls yet";
        }}
      />
    </div>
  );
}

export function VillagePanel({
  place,
  id,
  onLane,
}: {
  place: Place;
  id: string;
  onLane: (id: string) => void;
}) {
  const v = place.layout.hamlets.find((h) => h.id === id);
  if (!v) return null;
  const standing = (l: Lane) =>
    l.houses
      .map((i) => place.standings[i] as Standing)
      .filter((s) => s.built && !s.gone);
  const lanes = v.lanes.filter((l) => standing(l).length > 0);
  if (lanes.length === 1)
    return (
      <LanePanel place={place} lane={{ ...(lanes[0] as Lane), name: v.name }} />
    );
  return (
    <div className="letter">
      <h2 className="lane-title">{v.name}</h2>
      <ul className="rows lanes">
        {lanes.map((l) => {
          const s = standing(l);
          return (
            <li key={l.id}>
              <button type="button" onClick={() => onLane(l.id)}>
                <span>{l.name || "The outskirts"}</span>
                <span className="tally" aria-hidden="true">
                  {s.map((x, i) => (
                    <i
                      key={i}
                      data-is={
                        x.doubted
                          ? "doubt"
                          : x.isNew
                            ? "new"
                            : x.cover > 1
                              ? "cover"
                              : x.lit
                                ? "lit"
                                : "calm"
                      }
                    />
                  ))}
                </span>
                <small>{s.length}</small>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Houses the same agents call at, most often first. */
function companions(data: VillageData, house: number, t: number): number[] {
  const together = new Map<number, number>();
  const all = new Map<number, number>();
  for (const v of data.visits) {
    if (v.at > t) break;
    const here = v.stops.some(([h]) => h === house);
    for (const [h] of v.stops) {
      all.set(h, (all.get(h) ?? 0) + 1);
      if (here && h !== house) together.set(h, (together.get(h) ?? 0) + 1);
    }
  }
  return [...together]
    .filter(([, n]) => n > 2)
    .map(([h, n]) => [h, n / Math.sqrt(all.get(h) ?? 1)] as const)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([h]) => h);
}

export function HousePanel({
  place,
  index,
  onChanged,
}: {
  place: Place;
  index: number;
  /** Something was saved. `said` is what the panel tells you about it. */
  onChanged: () => Promise<void>;
}) {
  const { data, standings, t, live, calls } = place;
  const h = data.houses[index] as House;
  const s = standings[index] as Standing;
  const lane = place.layout.plots[index]?.lane;
  const [writing, setWriting] = useState<"rewrite" | "doubt" | null>(null);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setWriting(null);
      await onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const path = `/memories/${h.id}`;
  const stillTrue = () =>
    act(() =>
      api(`${path}/staleness`, { method: "PUT", body: { stale: false } }),
    );
  const write = (kind: "rewrite" | "doubt") => {
    setDraft(kind === "rewrite" ? s.text : "");
    setWriting(kind);
  };
  const born = h.versions[0]?.at ?? 0;
  const called = calls[index] ?? [];
  const last = called[s.uses - 1];
  const past = h.versions.slice(0, s.versions - 1).toReversed();
  const friends = companions(data, index, t);
  const where = [
    place.layout.hamlets.find((v) => v.id === lane?.village)?.name,
    lane?.name,
  ].filter(Boolean);

  return (
    <article className="house">
      <p className="small-print">{where.join(" · ")}</p>
      <div className="says" data-gone={s.gone || undefined}>
        <Markdown text={s.text} />
      </div>
      <p className="facts">
        Learned {since(born, t)} by {whose(h.owner, h.agent, data.you)}.{" "}
        {s.uses === 0
          ? "Your agents haven't needed it yet."
          : `Your agents have been given it ${s.uses === 1 ? "once" : `${s.uses} times`}, last ${last === undefined ? "" : since(last, t)}.`}
        {h.scope === "project" && " Only you can see it."}
        {h.scope === "user" && " It goes with you into every project."}
      </p>
      {s.gone && h.retired && (
        <p className="facts">
          Retired {since(h.retired.at, t)}
          {h.retired.reason ? `. ${h.retired.reason}` : "."}
        </p>
      )}
      {live && s.gone && h.retired?.undo && (
        <div className="deeds">
          <button
            type="button"
            className="deed first"
            disabled={busy}
            onClick={() =>
              act(() =>
                api(`/activity/${h.retired?.undo}/undo`, { method: "POST" }),
              )
            }
          >
            Put it back
          </button>
        </div>
      )}
      {s.doubted && h.doubt && (
        <blockquote className="notice">
          <p>{h.doubt.says}</p>
          <footer>
            {h.doubt.by
              ? whose(h.doubt.by, h.doubt.agent, data.you)
              : "A check"}
            , {since(h.doubt.at, t)}
          </footer>
        </blockquote>
      )}
      {live && !s.gone && writing === null && (
        <div className="deeds">
          <button
            type="button"
            className="deed first"
            disabled={busy}
            onClick={stillTrue}
          >
            {s.doubted ? "The memory is right" : "Still true"}
          </button>
          {h.mine ? (
            <button
              type="button"
              className="deed"
              disabled={busy}
              onClick={() => write("rewrite")}
            >
              Rewrite
            </button>
          ) : (
            !s.doubted && (
              <button
                type="button"
                className="deed"
                disabled={busy}
                onClick={() => write("doubt")}
              >
                Dispute
              </button>
            )
          )}
          {h.mine && (
            <button
              type="button"
              className="deed quiet"
              disabled={busy}
              onClick={() => {
                if (window.confirm("Retire this memory? It stays in history."))
                  void act(() => api(path, { method: "DELETE" }));
              }}
            >
              Retire
            </button>
          )}
        </div>
      )}
      {live && s.doubted && !h.mine && (
        <p className="facts">Only {h.owner} can rewrite it.</p>
      )}
      {writing && (
        <form
          className="write"
          onSubmit={(e) => {
            e.preventDefault();
            void act(() =>
              writing === "rewrite"
                ? api(path, {
                    method: "PATCH",
                    body: { content: draft.trim() },
                  })
                : api(`${path}/staleness`, {
                    method: "PUT",
                    body: { stale: true, reason: draft.trim() },
                  }),
            );
          }}
        >
          <label>
            {writing === "rewrite"
              ? "What it should say"
              : "What is wrong with it"}
            <textarea
              // biome-ignore lint: opened by a button press, so focus belongs here
              autoFocus
              rows={4}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setWriting(null);
                }
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey))
                  e.currentTarget.form?.requestSubmit();
              }}
            />
          </label>
          <div className="deeds">
            <button
              type="submit"
              className="deed first"
              disabled={busy || !draft.trim()}
            >
              Save
            </button>
            <button
              type="button"
              className="deed quiet"
              onClick={() => setWriting(null)}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {past.length > 0 && (
        <Part title="What it said before">
          {past.map((v, i) => {
            const next = h.versions[s.versions - 1 - i];
            return (
              <div key={`${v.id}/${v.at}`} className="before">
                <del>{v.text}</del>
                {next?.reason && (
                  <p>
                    {next.reason} <small>{dateOf(next.at)}</small>
                  </p>
                )}
              </div>
            );
          })}
        </Part>
      )}
      {h.anchors.length > 0 && (
        <Part title="About this code">
          {h.anchors.map((a) => (
            <code key={a.path}>
              {a.path}
              {a.symbol ? `#${a.symbol}` : ""}
            </code>
          ))}
        </Part>
      )}
      {friends.length > 0 && (
        <Part title="Often given out together">
          <Rows
            place={place}
            houses={friends}
            note={(i) =>
              place.layout.plots[i]?.lane.name || villageOf(place, i)
            }
          />
        </Part>
      )}
    </article>
  );
}

const Part = ({ title, children }: { title: string; children: ReactNode }) => (
  <section>
    <h2>{title}</h2>
    {children}
  </section>
);

export function Found({
  place,
  houses,
  query,
}: {
  place: Place;
  houses: number[];
  query: string;
}) {
  return (
    <div className="letter">
      <p className="small-print" role="status">
        {houses.length === 0
          ? `Nothing about “${query}”`
          : count(houses.length, "house", "houses")}
      </p>
      <Rows place={place} houses={houses} most={30} />
    </div>
  );
}
