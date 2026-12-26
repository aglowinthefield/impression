import { type ReactNode, useEffect, useState } from "react";
import { ApiError, api } from "../api";
import { Markdown } from "../Markdown";
import { DAY, type House, short, type VillageData, type Words } from "./data";
import type { Hamlet, Lane, Layout } from "./layout";
import type { Palette } from "./palette";
import { type catHouse, evening, type Standing } from "./state";
import { refused, useAnswer } from "./useAnswer";

/** Everything the words beside the map need to know. */
export interface Place {
  data: VillageData;
  layout: Layout;
  standings: Standing[];
  t: number;
  live: boolean;
  covering: Palette["covering"];
  cat: ReturnType<typeof catHouse>;
  open: (house: number) => void;
  /** Changes when the map has been read again, and then so are the panel's words. */
  reads: number;
  /** Reads the map again. */
  reload: () => Promise<void>;
}

/**
 * The words behind something on the map, read again with it. `barred` means the server
 * refused them. The map still names what they were about, so it is read again too.
 */
function useWords<T>({ reads, reload }: Place, path: string | null) {
  const answer = useAnswer<T>(path, reads);
  const barred = refused(answer.error);
  useEffect(() => {
    if (barred) void reload();
  }, [barred, reload]);
  return { ...answer, barred };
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
  return `on ${dateOf(at, days > 330)}`;
}
const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;
const whose = (by: string, agent: string | null, you: string) =>
  `${by === you ? "your" : `${by}'s`} ${agent ?? "agent"}`;
/** Lanes no dream has named are one place in the words, however many the map needs. */
export const OUTSKIRTS = ":outskirts";
export function lanesOf(v: Hamlet): Lane[] {
  const named = v.lanes.filter((l) => l.name);
  const [first, ...rest] = v.lanes.filter((l) => !l.name);
  return first
    ? [
        ...named,
        {
          ...first,
          id: v.id + OUTSKIRTS,
          houses: [first, ...rest].flatMap((l) => l.houses),
        },
      ]
    : named;
}
const villageOf = (p: Place, i: number) =>
  p.layout.hamlets.find((h) => h.id === p.layout.plots[i]?.lane.village)
    ?.name ?? "";

type MarkKind = "doubt" | "objection" | "new" | "cover" | "gone" | "none";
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
      {kind === "objection" && (
        <path d="M8 15V9.5M2.5 1.5h11v8h-11zM8 3.4v2.4M8 7.5v.1" />
      )}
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
  if (s.objects) return "objection";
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
              <span dir="auto">
                {short(place.data.houses[i]?.title ?? "", 72)}
              </span>
              <small dir="auto">{note ? note(i) : villageOf(place, i)}</small>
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
  onVillage,
  onReplay,
}: {
  place: Place;
  loud: string | null;
  onVisit: (key: string | null) => void;
  onLane: (id: string) => void;
  onVillage: (id: string) => void;
  onReplay: () => void;
}) {
  const { data, layout, standings, t, live, covering } = place;
  const [allVisits, setAllVisits] = useState(false);
  const [allVillages, setAllVillages] = useState(false);
  const from = evening(t);
  const which = (f: (s: Standing, i: number) => boolean) =>
    standings.flatMap((s, i) => (s.built && f(s, i) ? [i] : []));
  const doubted = which((s) => s.doubted);
  const objecting = which((s) => s.objects && !s.doubted);
  const fresh = which((s) => s.isNew);
  const buried = which((s) => !s.gone && s.cover >= 2).sort(
    (a, b) => (standings[b]?.quiet ?? 0) - (standings[a]?.quiet ?? 0),
  );
  const mineFirst = (a: number, b: number) =>
    Number(data.houses[b]?.mine) - Number(data.houses[a]?.mine);
  const visits = data.visits.filter((v) => v.at >= from && v.at <= t);
  const usual = data.usual * ((t - from) / DAY);
  const signs = data.concepts.filter((c) => c.at >= from && c.at <= t);
  const villages = layout.hamlets.flatMap((v) => {
    const n = v.lanes
      .flatMap((l) => l.houses)
      .filter((i) => standings[i]?.built && !standings[i]?.gone).length;
    return v.lanes.some((l) => l.houses.some((i) => standings[i]?.built))
      ? [{ ...v, n }]
      : [];
  });
  const faded = from < data.tracksFrom;
  const title = faded
    ? "The tracks have faded"
    : visits.length === 0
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
      {data.houses.length < data.total && (
        <p className="full">
          The map has room for {data.houses.length.toLocaleString("en-GB")} of{" "}
          {data.total.toLocaleString("en-GB")} memories: disputed ones, then the
          newest. The{" "}
          <a className="textual" href="/memories">
            Memories tab
          </a>{" "}
          has them all.
        </p>
      )}
      {faded && (
        <p className="lead">Footprints last a week. The houses stay.</p>
      )}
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
          <Rows place={place} houses={doubted.sort(mineFirst)} />
        </section>
      )}
      {objecting.length > 0 && (
        <section>
          <h2>
            {objecting.length === 1
              ? "One memory objects to the code"
              : `${objecting.length} memories object to the code`}
          </h2>
          <Rows place={place} houses={objecting.sort(mineFirst)} />
        </section>
      )}
      {(fresh.length > 0 || signs.length > 0) && (
        <section>
          <h2>New since last evening</h2>
          {signs.slice(0, 5).map((c) => (
            <p key={c.id} className="dreamt">
              A dream named a lane{" "}
              <button
                type="button"
                className="textual"
                dir="auto"
                onClick={() => onLane(c.id)}
              >
                {c.name}
              </button>
              .
            </p>
          ))}
          {signs.length > 5 && (
            <p className="dreamt">{signs.length - 5} more lanes got a name.</p>
          )}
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
      <section>
        <h2>Villages</h2>
        <ul className="rows lanes">
          {villages.slice(0, allVillages ? undefined : 6).map((v) => (
            <li key={v.id}>
              <button type="button" onClick={() => onVillage(v.id)}>
                <span dir="auto">{v.name}</span>
                <span />
                <small>{v.n}</small>
              </button>
            </li>
          ))}
          {!allVillages && villages.length > 6 && (
            <li>
              <button
                type="button"
                className="more"
                onClick={() => setAllVillages(true)}
              >
                {villages.length - 6} more
              </button>
            </li>
          )}
        </ul>
      </section>
    </div>
  );
}

/** What stands on the map before the first memory. `children` are the steps still to take. */
export function Vacant({ children }: { children?: ReactNode }) {
  return (
    <div className="letter">
      <h1>Room to settle</h1>
      <p className="lead">
        Every memory your agents keep becomes a house here. Each project grows
        into a village, and you'll learn your way around.
      </p>
      {children ?? (
        <p className="lead">
          <a className="textual" href="/start">
            Set up your first agent
          </a>
        </p>
      )}
    </div>
  );
}

export function LanePanel({ place, lane }: { place: Place; lane: Lane }) {
  const here = lane.houses.filter((i) => place.standings[i]?.built);
  const outskirts = lane.id.endsWith(OUTSKIRTS);
  const { value, barred } = useWords<{ summary: string }>(
    place,
    outskirts ? null : `/village/lanes/${lane.id}`,
  );
  if (barred) return <p role="alert">This lane isn't here any more.</p>;
  return (
    <div className="letter">
      <h2 className="lane-title" dir="auto">
        {lane.name || "The outskirts"}
      </h2>
      <p className="lead" dir="auto">
        {outskirts ? "Memories that belong to no lane yet." : value?.summary}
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
              ? count(s.uses, "call")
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
  const lanes = lanesOf(v).filter((l) =>
    l.houses.some((i) => place.standings[i]?.built),
  );
  if (lanes.length === 1)
    return (
      <LanePanel place={place} lane={{ ...(lanes[0] as Lane), name: v.name }} />
    );
  return (
    <div className="letter">
      <h2 className="lane-title" dir="auto">
        {v.name}
      </h2>
      <ul className="rows lanes">
        {lanes.map((l) => {
          const s = standing(l);
          return (
            <li key={l.id}>
              <button type="button" onClick={() => onLane(l.id)}>
                <span dir="auto">{l.name || "The outskirts"}</span>
                <span className="tally" aria-hidden="true">
                  {s.slice(0, 80).map((x, i) => (
                    <i
                      key={i}
                      data-is={
                        x.doubted
                          ? "doubt"
                          : x.objects
                            ? "objection"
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

/** Houses the same agents call at, most telling first: one everybody visits says little. */
function companions(place: Place, words: Words): number[] {
  const at = new Map(place.data.houses.map((h, i) => [h.id, i]));
  return words.together
    .flatMap(({ id, times }) => {
      const i = at.get(id);
      const uses = i === undefined ? 0 : (place.standings[i]?.uses ?? 0);
      return i === undefined || !place.standings[i]?.built
        ? []
        : [{ i, weight: times / Math.sqrt(Math.max(uses, times)) }];
    })
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 3)
    .map(({ i }) => i);
}

export function HousePanel({ place, index }: { place: Place; index: number }) {
  const { data, standings, t, live } = place;
  const h = data.houses[index] as House;
  const s = standings[index] as Standing;
  const lane = place.layout.plots[index]?.lane;
  const {
    value: words,
    error: lost,
    sure,
    barred,
  } = useWords<Words>(place, `/village/houses/${h.id}`);
  // The words are read after the map, so they are right where the two differ. Nobody
  // should settle a dispute or an objection that isn't in front of them.
  const then = <T extends { at: number }>(x?: T | null) =>
    x && (live || x.at * 1000 <= t) ? x : null;
  const doubt = then(words?.doubt);
  const objection = then(words?.objection);
  const retired = then(words?.retired);
  const doubted = words ? doubt !== null : s.doubted;
  const objects = words ? objection !== null : s.objects;
  const gone = words ? retired !== null : s.gone;
  const versions = (words?.versions ?? []).filter((v) => then(v));
  const text = versions.at(-1)?.text ?? words?.versions[0]?.text;
  const [writing, setWriting] = useState<"rewrite" | "doubt" | null>(null);
  /** The wording a rewrite began from, which the server checks is still there. */
  const [from, setFrom] = useState("");
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      setWriting(null);
      await place.reload();
    } catch (e) {
      setError((e as Error).message);
      // Refused, or changed by somebody else: either way the page is out of date.
      if (refused(e) || (e instanceof ApiError && e.status === 409))
        await place.reload();
    } finally {
      setBusy(false);
    }
  };
  const path = `/memories/${h.id}`;
  const stillTrue = () =>
    act(() =>
      api(`${path}/staleness`, {
        method: "PUT",
        body: { stale: false, objection: words?.objection?.says ?? null },
      }),
    );
  const write = (kind: "rewrite" | "doubt") => {
    setFrom(text ?? "");
    setDraft(kind === "rewrite" ? (text ?? "") : "");
    setWriting(kind);
  };
  const last = h.calls[s.uses - 1];
  const past = versions.slice(0, -1).toReversed();
  const friends = words ? companions(place, words) : [];
  const where = [
    place.layout.hamlets.find((v) => v.id === lane?.village)?.name,
    lane?.name,
  ].filter(Boolean);

  return (
    <article className="house">
      <p className="small-print" dir="auto">
        {where.join(" · ")}
      </p>
      <div
        className="says"
        dir="auto"
        data-gone={gone || undefined}
        aria-busy={!words && !lost}
      >
        {text === undefined ? (
          !barred && <p className="md">{short(h.title, 78)}</p>
        ) : (
          <Markdown text={text} />
        )}
      </div>
      {lost && (
        <p role="alert">
          {barred
            ? "This memory isn't here any more."
            : "Couldn't fetch the rest of this memory. Reload the page to try again."}
        </p>
      )}
      <p className="facts">
        Learned {since(h.built[0] ?? 0, t)}
        {words && ` by ${whose(words.owner, words.agent, data.you)}`}.{" "}
        {s.uses === 0
          ? "Your agents haven't needed it yet."
          : `Your agents have been given it ${s.uses === 1 ? "once" : `${s.uses} times`}, last ${last === undefined ? "" : since(last, t)}.`}
        {h.fenced && " Only you can see it."}
        {h.project === null && " It goes with you into every project."}
        {index === place.cat?.house &&
          ` The cat sleeps here, because it's ${place.cat.tied ? "one of the most used" : "the one they used most"} this week.`}
      </p>
      {retired && (
        <p className="facts">
          Retired {since(retired.at * 1000, t)}
          {retired.reason ? `. ${retired.reason}` : "."}
        </p>
      )}
      {live && retired?.undo && (
        <div className="deeds">
          <button
            type="button"
            className="deed first"
            disabled={busy || !sure}
            onClick={() =>
              act(() =>
                api(`/activity/${retired.undo}/undo`, {
                  method: "POST",
                }),
              )
            }
          >
            Put it back
          </button>
        </div>
      )}
      {objection && (
        <blockquote className="notice" data-kind="objection">
          <p>
            <strong>The code no longer follows this memory.</strong>{" "}
            <span dir="auto">{objection.says}</span>
          </p>
          <footer>A check, {since(objection.at * 1000, t)}</footer>
        </blockquote>
      )}
      {doubt && (
        <blockquote className="notice">
          <p dir="auto">{doubt.says}</p>
          <footer>
            {!doubt.by
              ? "A check"
              : doubt.agent
                ? whose(doubt.by, doubt.agent, data.you)
                : doubt.by === data.you
                  ? "You or your agent"
                  : doubt.by}
            , {since(doubt.at * 1000, t)}
          </footer>
        </blockquote>
      )}
      {live && !gone && writing === null && (
        <div className="deeds">
          {(h.mine || !objects) && (
            <button
              type="button"
              className="deed first"
              disabled={busy || !sure}
              onClick={stillTrue}
            >
              {doubted || objects ? "The memory is right" : "Still true"}
            </button>
          )}
          {h.mine && objects && (
            <button
              type="button"
              className="deed"
              title="Retires the memory. You can put it back."
              disabled={busy || !sure}
              onClick={() => act(() => api(path, { method: "DELETE" }))}
            >
              The change was meant
            </button>
          )}
          {h.mine ? (
            <button
              type="button"
              className="deed"
              disabled={busy || !sure}
              onClick={() => write("rewrite")}
            >
              Rewrite
            </button>
          ) : (
            !doubted && (
              <button
                type="button"
                className="deed"
                disabled={busy || !sure}
                onClick={() => write("doubt")}
              >
                Dispute
              </button>
            )
          )}
          {h.mine && !objects && (
            <button
              type="button"
              className="deed quiet"
              disabled={busy || !sure}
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
      {live && (doubted || objects) && !h.mine && (
        <p className="facts">
          Only {words?.owner ?? "its author"} can{" "}
          {objects ? "settle" : "rewrite"} it.
        </p>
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
                    body: { content: draft.trim(), expectedContent: from },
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
              dir="auto"
              maxLength={writing === "rewrite" ? 10_000 : 1000}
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
            const next = versions[versions.length - 1 - i];
            return (
              <div key={`${v.at}/${i}`} className="before">
                <del dir="auto">{v.text}</del>
                {next?.reason && (
                  <p>
                    {next.reason} <small>{dateOf(next.at * 1000)}</small>
                  </p>
                )}
              </div>
            );
          })}
        </Part>
      )}
      {words && words.anchors.length > 0 && (
        <Part title="About this code">
          {words.anchors.map((a) => (
            <code key={`${a.path}#${a.symbol}`}>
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
  missing,
  query,
}: {
  place: Place;
  houses: number[];
  /** Matches the map has no room for. */
  missing: number;
  query: string;
}) {
  return (
    <div className="letter">
      <p className="small-print" role="status">
        {houses.length === 0
          ? `Nothing about “${query}”`
          : count(houses.length, "house", "houses")}
      </p>
      {missing > 0 && (
        <p className="full">
          {count(missing, "match", "matches")} not on the map. Look in the{" "}
          <a className="textual" href="/memories">
            Memories tab
          </a>
          .
        </p>
      )}
      <Rows place={place} houses={houses} most={30} />
    </div>
  );
}
