import "./village.css";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../api";
import { DAY, MINUTE, unpack, type VillageData, type VillageMap } from "./data";
import { layOut, type Seats } from "./layout";
import { type MapHandle, MapView, still } from "./MapView";
import { paletteFor } from "./palette";
import {
  Found,
  HousePanel,
  LanePanel,
  lanesOf,
  Letter,
  type Place,
  Vacant,
  VillagePanel,
} from "./Panel";
import { catHouse, evening, standing } from "./state";
import { useAnswer } from "./useAnswer";

type Seen =
  | { kind: "letter" }
  /** By `root`, which is the same after the map is read again. */
  | { kind: "house"; root: string }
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

/**
 * The whole memory as a place: villages for projects, lanes for concepts, a house
 * for each memory. `setup` is what's left to do for someone with no memories yet.
 */
export function Village({
  project,
  setup,
}: {
  project: string;
  setup?: ReactNode;
}) {
  const {
    value: map,
    at: readAt,
    error,
    reads,
    read,
  } = useAnswer<VillageMap>("/village");
  const data = useMemo(() => map && unpack(map, readAt), [map, readAt]);
  useEffect(() => {
    // No polling. A tab you come back to after a while is read again, once.
    const back = () => {
      if (!document.hidden && Date.now() - readAt > 10 * MINUTE) void read();
    };
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  }, [read, readAt]);
  if (error && !data)
    return (
      <div className="village-away">
        <p role="alert">The map didn't load. {error.message}</p>
        {setup}
      </div>
    );
  return data ? (
    <Standing
      data={data}
      reads={reads}
      old={error !== null}
      reload={read}
      project={project}
      setup={setup}
    />
  ) : null;
}

function Standing({
  data,
  reads,
  old,
  reload,
  project,
  setup,
}: {
  data: VillageData;
  /** How often the map has been read, so the open panel reads its words again too. */
  reads: number;
  /** The last read failed, so this is the map from before. */
  old: boolean;
  reload: () => Promise<void>;
  project: string;
  setup?: ReactNode;
}) {
  const layout = useMemo(() => {
    const l = layOut(data, readSeats());
    try {
      localStorage.setItem(SEATS_KEY, JSON.stringify(l.seats));
    } catch {
      // Storage is full or off. The map still draws; a lane that loses a house may close up.
    }
    return l;
  }, [data]);
  const [night, setNight] = useNight();
  const map = useRef<MapHandle>(null);
  const searchBox = useRef<HTMLInputElement>(null);
  const panel = useRef<HTMLElement>(null);

  // `at` is null for now. The slider and the replays set it.
  const [at, setAt] = useState<number | null>(null);
  const [playing, setPlaying] = useState<"night" | "year" | null>(null);
  const t = at ?? data.now;
  const first = useMemo(
    () => Math.min(data.now, ...data.houses.map((h) => h.built[0] ?? data.now)),
    [data],
  );

  const standings = useMemo(
    () => data.houses.map((h) => standing(h, t)),
    [data, t],
  );
  // The words hold still while the map plays.
  const settled = playing ? data.now : t;
  const calm = useMemo(
    () => (playing ? data.houses.map((h) => standing(h, data.now)) : standings),
    [playing, standings, data],
  );
  const day = Math.floor(t / DAY) * DAY;
  const palette = useMemo(() => paletteFor(day, night), [day, night]);

  const [seen, setSeen] = useState<Seen>(() => {
    const root = new URLSearchParams(location.search).get("house");
    return root ? { kind: "house", root } : { kind: "letter" };
  });
  const [loud, setLoud] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  /** Ids, not places in the list: the map may be read again under them. */
  const [matches, setMatches] = useState<string[] | null>(null);
  const found = useMemo(() => {
    if (!matches) return null;
    const where = new Map(data.houses.map((h, i) => [h.id, i]));
    const houses = matches.flatMap((id) => where.get(id) ?? []);
    return { houses, missing: matches.length - houses.length };
  }, [matches, data]);

  // Null as well when a link names a house that isn't here for you.
  const selected = useMemo(() => {
    const i =
      seen.kind === "house"
        ? data.houses.findIndex((h) => h.root === seen.root)
        : -1;
    return i < 0 ? null : i;
  }, [data, seen]);
  const look = useCallback((next: Seen) => {
    setSeen(next);
    setLoud(null);
    const url = new URL(location.href);
    if (next.kind === "house") url.searchParams.set("house", next.root);
    else url.searchParams.delete("house");
    history.replaceState(null, "", url);
    const words = panel.current;
    words?.scrollTo(0, 0);
    // On a phone the words are below the map and scroll with the page.
    if (words && words.getBoundingClientRect().top < 0) words.scrollIntoView();
  }, []);
  // What was pressed may be gone with the words it was in. Then the new words get the focus.
  useEffect(() => {
    if (seen.kind !== "letter" && document.activeElement === document.body)
      panel.current?.focus({ preventScroll: true });
  }, [seen]);
  const open = useCallback(
    (house: number) => {
      look({ kind: "house", root: data.houses[house]?.root ?? "" });
      map.current?.visit([house]);
    },
    [data, look],
  );
  const lanes = useMemo(() => layout.hamlets.flatMap(lanesOf), [layout]);
  const lane = (id: string) => {
    look({ kind: "lane", id });
    const l = lanes.find((x) => x.id === id);
    if (l) map.current?.visit(l.houses);
  };
  const village = (id: string) => {
    look({ kind: "village", id });
    const v = layout.hamlets.find((h) => h.id === id);
    if (v) map.current?.visit(v.lanes.flatMap((l) => l.houses));
  };

  // Linked straight to a house: walk there once the map is up.
  useEffect(() => {
    if (selected !== null) setTimeout(() => map.current?.visit([selected]), 60);
    // biome-ignore lint: only on arrival
  }, []);

  useEffect(() => {
    const q = query.trim();
    if (!q) return setMatches(null);
    let late = false;
    const wait = setTimeout(async () => {
      const r = await api<{ results: { id: string }[] }>("/search", {
        body: { query: q, source: "web", limit: 24 },
      }).catch(() => null);
      // An answer to what you typed before.
      if (late) return;
      const ids = r?.results.map((m) => m.id) ?? null;
      setMatches(ids);
      const houses = data.houses.flatMap((h, i) =>
        ids?.includes(h.id) ? [i] : [],
      );
      if (houses.length > 0) map.current?.visit(houses);
    }, 220);
    return () => {
      late = true;
      clearTimeout(wait);
    };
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

  // She worries about disputes and objections you can settle first, then any, then what is new.
  const robin = useMemo(() => {
    const ask = (f: (i: number) => boolean) =>
      data.houses.findIndex((_, i) => f(i));
    const s = (i: number) => calm[i];
    const troubled = (i: number) => Boolean(s(i)?.doubted || s(i)?.objects);
    for (const f of [
      (i: number) => troubled(i) && Boolean(data.houses[i]?.mine),
      troubled,
      (i: number) => Boolean(s(i)?.isNew),
    ]) {
      const i = ask(f);
      if (i >= 0) return i;
    }
    return null;
  }, [data, calm]);
  const cat = useMemo(() => catHouse(data.houses, settled), [data, settled]);
  const doubt = robin === null ? null : data.houses[robin]?.doubt;
  const robinSays =
    robin === null || selected === robin
      ? null
      : doubt && calm[robin]?.doubted
        ? `${doubt.by ? cap(doubt.by) : "Someone"} says this is wrong. Is it?`
        : calm[robin]?.objects
          ? "The code no longer follows this. Which is right?"
          : "This one is new.";

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") {
        // A search field's native Escape would also clear the results under the house.
        e.preventDefault();
        if (playing) {
          setPlaying(null);
          setAt(null);
        } else if (seen.kind !== "letter") {
          look({ kind: "letter" });
          if (query) return searchBox.current?.focus();
        } else if (query) setQuery("");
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
    t: settled,
    live: at === null,
    covering: palette.covering,
    cat,
    open,
    reads,
    reload,
  };
  const seenLane =
    seen.kind === "lane" ? lanes.find((l) => l.id === seen.id) : undefined;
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
          found={useMemo(() => (found ? new Set(found.houses) : null), [found])}
          robin={robin}
          robinSays={robinSays}
          cat={cat?.house ?? null}
          loudVisit={loud}
          start={start}
          arrive={project !== ""}
          onSelect={(i) => {
            if (i === null) return look({ kind: "letter" });
            open(i);
          }}
          onLane={lane}
          onVillage={village}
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
        {data.houses.length > 0 && (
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
        )}
      </div>
      <aside
        ref={panel}
        className="indoors"
        aria-label="Beside the map"
        tabIndex={-1}
      >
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
              const best = found?.houses[0];
              if (e.key === "Enter" && best !== undefined) open(best);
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
        {old && (
          <p role="alert" className="full">
            Couldn't check for changes, so this map may be old.{" "}
            <button
              type="button"
              className="textual"
              onClick={() => void reload()}
            >
              Try again
            </button>
          </p>
        )}
        <div aria-live="polite" key={JSON.stringify(seen)}>
          {selected !== null ? (
            <HousePanel place={place} index={selected} />
          ) : seenLane ? (
            <LanePanel place={place} lane={seenLane} />
          ) : seen.kind === "village" ? (
            <VillagePanel place={place} id={seen.id} onLane={lane} />
          ) : found ? (
            <Found place={place} {...found} query={query.trim()} />
          ) : data.houses.length === 0 ? (
            <Vacant>{setup}</Vacant>
          ) : (
            <>
              {seen.kind === "house" && (
                <p className="lead" role="status">
                  That house isn't on your map. It may be private, or gone
                  {data.houses.length < data.total && ", or left off for room"}.
                </p>
              )}
              {setup}
              <Letter
                place={place}
                loud={loud}
                onVisit={(key) => {
                  setLoud(key);
                  const v = data.visits.find((x) => x.key === key);
                  if (v) map.current?.visit(v.stops.map(([h]) => h));
                }}
                onLane={lane}
                onVillage={village}
                onReplay={() => play("night")}
              />
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
