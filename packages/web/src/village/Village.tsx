import "./village.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { DAY, type VillageData } from "./data";
import { layOut, type Seats } from "./layout";
import { type MapHandle, MapView, still } from "./MapView";
import { paletteFor } from "./palette";
import {
  Found,
  HousePanel,
  LanePanel,
  Letter,
  type Place,
  VillagePanel,
} from "./Panel";
import { calls, evening, standing } from "./state";

type Seen =
  | { kind: "letter" }
  | { kind: "house"; house: number }
  | { kind: "lane"; id: string }
  | { kind: "village"; id: string };

const SEATS_KEY = "impression.village.seats";
const readSeats = (): Seats => {
  try {
    return JSON.parse(localStorage.getItem(SEATS_KEY) ?? "{}") ?? {};
  } catch {
    return {};
  }
};
const THEME_KEY = "impression.village.night";

function useNight(): [boolean, (n: boolean) => void] {
  const dark = matchMedia("(prefers-color-scheme: dark)");
  const [night, setNight] = useState(() => {
    const kept = sessionStorage.getItem(THEME_KEY);
    return kept === null ? dark.matches : kept === "yes";
  });
  useEffect(() => {
    const on = () => {
      if (sessionStorage.getItem(THEME_KEY) === null) setNight(dark.matches);
    };
    dark.addEventListener("change", on);
    return () => dark.removeEventListener("change", on);
  });
  useEffect(() => {
    document.documentElement.dataset.theme = night
      ? "compline"
      : "compline-light";
    return () => {
      delete document.documentElement.dataset.theme;
    };
  }, [night]);
  return [
    night,
    (n) => {
      sessionStorage.setItem(THEME_KEY, n ? "yes" : "no");
      setNight(n);
    },
  ];
}

/** The whole memory as a place: villages for projects, lanes for concepts, a house for each memory. */
export function Village({ project }: { project: string }) {
  const [data, setData] = useState<VillageData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setData(await api<VillageData>("/village"));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);
  if (error && !data) return <p role="alert">{error}</p>;
  return data ? <Standing data={data} reload={load} project={project} /> : null;
}

function Standing({
  data,
  reload,
  project,
}: {
  data: VillageData;
  reload: () => Promise<void>;
  project: string;
}) {
  const layout = useMemo(() => {
    const l = layOut(data, readSeats());
    localStorage.setItem(SEATS_KEY, JSON.stringify(l.seats));
    return l;
  }, [data]);
  const called = useMemo(() => calls(data), [data]);
  const [night, setNight] = useNight();
  const map = useRef<MapHandle>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLElement>(null);

  // `at` is null for now. The slider and the replays set it.
  const [at, setAt] = useState<number | null>(null);
  const [playing, setPlaying] = useState<"night" | "year" | null>(null);
  const t = at ?? data.now;
  const first = useMemo(
    () => Math.min(...data.houses.map((h) => h.versions[0]?.at ?? data.now)),
    [data],
  );

  const standings = useMemo(
    () => data.houses.map((h, i) => standing(h, called[i] ?? [], t)),
    [data, called, t],
  );
  // The words hold still while the map plays.
  const settled = playing ? data.now : t;
  const calm = useMemo(
    () =>
      playing
        ? data.houses.map((h, i) => standing(h, called[i] ?? [], data.now))
        : standings,
    [playing, standings, data, called],
  );
  const day = Math.floor(t / DAY) * DAY;
  const palette = useMemo(() => paletteFor(day, night), [day, night]);

  const [seen, setSeen] = useState<Seen>(() => {
    const root = new URLSearchParams(location.search).get("house");
    const house = data.houses.findIndex((h) => h.root === root);
    return house < 0 ? { kind: "letter" } : { kind: "house", house };
  });
  const [loud, setLoud] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<number[] | null>(null);

  const selected = seen.kind === "house" ? seen.house : null;
  const look = useCallback(
    (next: Seen) => {
      setSeen(next);
      setLoud(null);
      const url = new URL(location.href);
      if (next.kind === "house")
        url.searchParams.set("house", data.houses[next.house]?.root ?? "");
      else url.searchParams.delete("house");
      history.replaceState(null, "", url);
      panel.current?.scrollTo(0, 0);
    },
    [data],
  );
  const open = useCallback(
    (house: number) => {
      look({ kind: "house", house });
      map.current?.visit([house]);
    },
    [look],
  );
  const lane = (id: string) => {
    look({ kind: "lane", id });
    const l = layout.hamlets.flatMap((h) => h.lanes).find((x) => x.id === id);
    if (l) map.current?.visit(l.houses);
  };

  // Linked straight to a house: walk there once the map is up.
  useEffect(() => {
    if (selected !== null) setTimeout(() => map.current?.visit([selected]), 60);
    // biome-ignore lint: only on arrival
  }, []);

  useEffect(() => {
    const q = query.trim();
    if (!q) return setFound(null);
    const wait = setTimeout(async () => {
      const r = await api<{ results: { id: string }[] }>("/search", {
        body: { query: q, source: "web", limit: 24 },
      }).catch(() => null);
      if (!r) return;
      const where = new Map(data.houses.map((h, i) => [h.id, i]));
      const hits = r.results.flatMap((m) => where.get(m.id) ?? []);
      setFound(hits);
      if (hits.length > 0) map.current?.visit(hits);
    }, 220);
    return () => clearTimeout(wait);
  }, [query, data]);

  const rate = useRef(0);
  const play = useCallback(
    (what: "night" | "year") => {
      const from = what === "night" ? evening(data.now) : first;
      // A night takes fifteen seconds, all the months take twenty-five.
      rate.current = (data.now - from) / (what === "night" ? 15_000 : 25_000);
      look({ kind: "letter" });
      setAt(from);
      setPlaying(what);
      const calledAt = data.visits
        .filter((v) => v.at >= from)
        .map((v) => v.project);
      const busiest = calledAt.toSorted(
        (a, b) =>
          calledAt.filter((x) => x === b).length -
          calledAt.filter((x) => x === a).length,
      )[0];
      if (what === "year" || !busiest) map.current?.valley();
      else
        map.current?.visit(
          layout.plots.flatMap((p, i) =>
            p.lane.village === busiest ? [i] : [],
          ),
        );
    },
    [data, first, look, layout],
  );
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let was = performance.now();
    // With reduced motion the replay turns pages, one a second, and nothing glides.
    const page = still() ? 1000 : 0;
    const go = (now: number) => {
      if (now - was < page) {
        frame = requestAnimationFrame(go);
        return;
      }
      const passed = page || Math.min(100, now - was);
      was = now;
      setAt((a) => {
        const next = (a ?? data.now) + passed * rate.current;
        if (next < data.now) return next;
        setPlaying(null);
        return null;
      });
      frame = requestAnimationFrame(go);
    };
    frame = requestAnimationFrame(go);
    return () => cancelAnimationFrame(frame);
  }, [playing, data.now]);

  // She worries about disputes you can settle first, then any dispute, then what is new.
  const robin = useMemo(() => {
    const ask = (f: (i: number) => boolean) =>
      data.houses.findIndex((_, i) => f(i));
    const s = (i: number) => calm[i];
    for (const f of [
      (i: number) => Boolean(s(i)?.doubted && data.houses[i]?.mine),
      (i: number) => Boolean(s(i)?.doubted),
      (i: number) => Boolean(s(i)?.isNew),
    ]) {
      const i = ask(f);
      if (i >= 0) return i;
    }
    return null;
  }, [data, calm]);
  const doubt = robin === null ? null : data.houses[robin]?.doubt;
  const robinSays =
    robin === null || selected === robin
      ? null
      : doubt && calm[robin]?.doubted
        ? `${doubt.by ? cap(doubt.by) : "Someone"} says this is wrong. Is it?`
        : "This one is new.";

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") {
        if (playing) {
          setPlaying(null);
          setAt(null);
        } else if (query) setQuery("");
        else look({ kind: "letter" });
        map.current?.focus();
        return;
      }
      if (el.closest("input, textarea, select")) return;
      const keys: Record<string, () => void> = {
        "/": () => searchBox.current?.focus(),
        "+": () => map.current?.zoom(1.35),
        "=": () => map.current?.zoom(1.35),
        "-": () => map.current?.zoom(1 / 1.35),
        "0": () => map.current?.valley(),
        r: () => robin !== null && open(robin),
        w: () => play("night"),
        n: () => setNight(!night),
      };
      const deed = keys[e.key];
      if (!deed) return;
      e.preventDefault();
      deed();
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  });

  const place: Place = {
    data,
    layout,
    standings: calm,
    calls: called,
    t: settled,
    live: at === null,
    covering: palette.covering,
    open,
  };
  const seenLane =
    seen.kind === "lane"
      ? layout.hamlets.flatMap((h) => h.lanes).find((l) => l.id === seen.id)
      : undefined;
  const start =
    data.projects.find((p) => p.key === project)?.id ??
    data.projects[0]?.id ??
    "";
  const tonight = playing === "night" || t > evening(data.now);
  const clock = tonight
    ? new Date(t).toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
      })
    : new Date(t).toLocaleDateString("en-GB", {
        day: "numeric",
        month: "long",
        year: "numeric",
      });

  return (
    <div className="village" data-night={night || undefined}>
      <div className="outdoors">
        <MapView
          ref={map}
          data={data}
          layout={layout}
          standings={standings}
          palette={palette}
          t={t}
          playing={playing}
          selected={selected}
          found={useMemo(() => (found ? new Set(found) : null), [found])}
          robin={robin}
          robinSays={robinSays}
          loudVisit={loud}
          start={start}
          arrive={project !== ""}
          onSelect={(i) => {
            if (i === null) return look({ kind: "letter" });
            open(i);
          }}
          onLane={lane}
          onVillage={(id) => look({ kind: "village", id })}
        />
        <div className="map-tools">
          <button
            type="button"
            title="Whole valley (0)"
            onClick={() => map.current?.valley()}
          >
            Whole valley
          </button>
          <button
            type="button"
            title="Day or night (N)"
            onClick={() => setNight(!night)}
          >
            {night ? "Day" : "Night"}
          </button>
          <button
            type="button"
            className="sign"
            aria-label="Closer"
            title="Closer (+)"
            onClick={() => map.current?.zoom(1.35)}
          >
            +
          </button>
          <button
            type="button"
            className="sign"
            aria-label="Further"
            title="Further (-)"
            onClick={() => map.current?.zoom(1 / 1.35)}
          >
            −
          </button>
        </div>
        <div className="time">
          <button
            type="button"
            onClick={() => {
              if (!playing) return play("year");
              setPlaying(null);
              setAt(null);
            }}
          >
            {playing ? "Stop" : "Watch it grow"}
          </button>
          <input
            type="range"
            aria-label="Date"
            aria-valuetext={at === null ? "Now" : clock}
            min={first}
            max={data.now}
            step="any"
            value={t}
            onChange={(e) => {
              const v = Number(e.target.value);
              setPlaying(null);
              setAt(v > data.now - DAY / 4 ? null : v);
            }}
          />
          <output>{at === null ? "Now" : clock}</output>
        </div>
      </div>
      <aside ref={panel} className="indoors">
        <div className="find">
          <input
            ref={searchBox}
            type="search"
            aria-label="Search memories"
            placeholder="Search"
            title="Search (/)"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (seen.kind !== "letter") look({ kind: "letter" });
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && found?.[0] !== undefined) open(found[0]);
            }}
          />
          {seen.kind !== "letter" && (
            <button
              type="button"
              className="textual"
              title="Back (Esc)"
              onClick={() => look({ kind: "letter" })}
            >
              Back
            </button>
          )}
        </div>
        <div aria-live="polite" key={JSON.stringify(seen)}>
          {seen.kind === "house" && data.houses[seen.house] ? (
            <HousePanel place={place} index={seen.house} onChanged={reload} />
          ) : seenLane ? (
            <LanePanel place={place} lane={seenLane} />
          ) : seen.kind === "village" ? (
            <VillagePanel place={place} id={seen.id} onLane={lane} />
          ) : found ? (
            <Found place={place} houses={found} query={query.trim()} />
          ) : (
            <Letter
              place={place}
              loud={loud}
              onVisit={(key) => {
                setLoud(key);
                const v = data.visits.find((x) => x.key === key);
                if (v) map.current?.visit(v.stops.map(([h]) => h));
              }}
              onLane={lane}
              onReplay={() => play("night")}
            />
          )}
        </div>
      </aside>
    </div>
  );
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
