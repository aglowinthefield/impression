import {
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type House, MINUTE, short, type VillageData } from "./data";
import {
  type Camera,
  drawCat,
  drawLand,
  drawMark,
  drawRobin,
  drawSmoke,
  drawWalker,
  heightOf,
  houseBox,
  type Scene,
  shapeOf,
} from "./draw";
import { type Box, clearSpot, type Layout, type Point, route } from "./layout";
import type { Palette } from "./palette";
import { evening, type Standing } from "./state";

export interface MapHandle {
  /** Walks the view to some houses. One house keeps the current height if you're already low enough. */
  visit(houses: number[]): void;
  valley(): void;
  zoom(by: number): void;
  focus(): void;
}

export const still = () =>
  matchMedia("(prefers-reduced-motion: reduce)").matches;
/** How far out the view goes: far enough for a village of 1,500 or forty small ones. */
const FURTHEST = 0.07;
/** Below this the lanes have no signs. */
const HIGH = 0.62;
interface Bird {
  at: Point;
  from: Point;
  to: Point;
  since: number;
}
const FLIGHT = 900;
/** Where the robin is on her way. With reduced motion she is there already. */
export function birdAt(b: Bird, now: number, quiet: boolean) {
  const k = quiet ? 1 : Math.min(1, (now - b.since) / FLIGHT);
  if (k === 1) return { at: b.to, flying: false };
  const e = k * k * (3 - 2 * k);
  return {
    at: {
      x: b.from.x + (b.to.x - b.from.x) * e,
      y: b.from.y + (b.to.y - b.from.y) * e - Math.sin(k * Math.PI) * 60,
    },
    flying: true,
  };
}
const CAMERA_KEY = "impression.village.camera";

export function MapView({
  data,
  layout,
  standings,
  palette,
  t,
  playing,
  selected,
  found,
  robin,
  robinSays,
  cat,
  loudVisit,
  start,
  arrive,
  onSelect,
  onLane,
  onVillage,
  ref,
}: {
  data: VillageData;
  layout: Layout;
  standings: Standing[];
  palette: Palette;
  t: number;
  playing: "night" | "year" | null;
  selected: number | null;
  found: Set<number> | null;
  /** The house the robin sits on. */
  robin: number | null;
  robinSays: string | null;
  /** The house the cat sleeps at. */
  cat: number | null;
  loudVisit: string | null;
  /** The village to open on when there is no remembered view. */
  start: string;
  /** Open on `start` even when there is a remembered view, because the link named it. */
  arrive: boolean;
  onSelect: (house: number | null) => void;
  onLane: (id: string) => void;
  onVillage: (id: string) => void;
  ref: Ref<MapHandle>;
}) {
  const box = useRef<HTMLDivElement>(null);
  const land = useRef<HTMLCanvasElement>(null);
  const air = useRef<HTMLCanvasElement>(null);
  const signs = useRef<HTMLDivElement>(null);
  const cam = useRef<Camera | null>(null);
  const flight = useRef<{
    from: Camera;
    to: Camera;
    at: number;
    ms: number;
  } | null>(null);
  const bird = useRef<Bird | null>(null);
  const stale = useRef(true);
  /** When the view last moved. */
  const swept = useRef(0);
  const [hover, setHover] = useState<number | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

  const paths = useMemo(
    () => new Map(data.visits.map((v) => [v.key, route(layout, v)])),
    [data, layout],
  );

  const trails = useMemo(() => {
    if (playing === "year") return [];
    const from = evening(t);
    return data.visits
      .filter((v) => (v.at >= from && v.at <= t) || v.key === loudVisit)
      .flatMap((v) => {
        // Replayed walks are slowed to something the eye can follow.
        const last = (v.stops.at(-1)?.[1] ?? 0) * MINUTE;
        const takes = Math.max(playing ? 80 * MINUTE : 0, last, MINUTE);
        const done = v.key === loudVisit ? 1 : Math.min(1, (t - v.at) / takes);
        return (paths.get(v.key) ?? []).map((points) => ({
          points,
          walked: Math.ceil(points.length * done),
          loud: v.key === loudVisit,
          walking: done < 1,
        }));
      });
  }, [data, t, playing, loudVisit, paths]);

  const scene: Scene = {
    layout,
    houses: data.houses,
    standings,
    trails,
    palette,
    found,
    rise: (i) => {
      const born = data.houses[i]?.built[0] ?? 0;
      return playing
        ? Math.min(
            1,
            (t - born) / (playing === "night" ? 40 * MINUTE : 4000 * MINUTE),
          )
        : 1;
    },
  };
  const live = useRef({
    scene,
    selected,
    hover,
    cat,
    trails,
    data,
    playing,
  });
  live.current = { scene, selected, hover, cat, trails, data, playing };
  stale.current = true;

  /** Where the top of a house is, in the land's own measure. */
  const top = useCallback(
    (i: number): Point => {
      const p = layout.plots[i] ?? { x: 0, y: 0 };
      const h = data.houses[i] as House;
      return { x: p.x - 4, y: p.y - heightOf(shapeOf(h)) - 3 };
    },
    [layout, data],
  );

  const fit = useCallback(
    (pts: Point[], pad: number, max: number): Camera => {
      const { w, h } = size;
      const xs = pts.map((p) => p.x);
      const ys = pts.map((p) => p.y);
      const x0 = Math.min(...xs) - pad;
      const x1 = Math.max(...xs) + pad;
      const y0 = Math.min(...ys) - pad;
      const y1 = Math.max(...ys) + pad * 0.7;
      return {
        x: (x0 + x1) / 2,
        y: (y0 + y1) / 2,
        z: Math.min(
          max,
          Math.max(FURTHEST, Math.min(w / (x1 - x0), h / (y1 - y0))),
        ),
      };
    },
    [size],
  );

  const fly = useCallback((to: Camera) => {
    const from = cam.current;
    if (!from || still()) {
      cam.current = to;
      flight.current = null;
    } else {
      const far = Math.hypot(to.x - from.x, to.y - from.y) * from.z;
      flight.current = {
        from: { ...from },
        to,
        at: performance.now(),
        ms: Math.min(720, 260 + far * 0.4),
      };
    }
    stale.current = true;
  }, []);

  const everything = useCallback(
    () =>
      layout.plots.length > 0
        ? fit(layout.plots.filter(Boolean), 90, 2)
        : { x: 0, y: -30, z: 1.7 },
    [fit, layout],
  );
  const villageView = useCallback(
    (id: string) => {
      const v = layout.hamlets.find((h) => h.id === id) ?? layout.hamlets[0];
      return v && v.lanes.length > 0
        ? fit(
            v.lanes.flatMap((l) =>
              l.houses.map((i) => layout.plots[i] as Point),
            ),
            60,
            1.7,
          )
        : everything();
    },
    [layout, fit, everything],
  );

  useImperativeHandle(ref, () => ({
    visit(houses) {
      const pts = houses.flatMap((i) => layout.plots[i] ?? []);
      if (pts.length === 0) return;
      if (pts.length > 1) return fly(fit(pts, 110, 1.6));
      const p = pts[0] as Point;
      fly({
        x: p.x,
        y: p.y - 20,
        z: Math.max(1.25, Math.min(2.4, cam.current?.z ?? 1.5)),
      });
    },
    valley: () => fly(everything()),
    zoom(by) {
      const c = cam.current;
      if (c) fly({ ...c, z: Math.max(FURTHEST, Math.min(4, c.z * by)) });
    },
    focus: () => box.current?.focus(),
  }));

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const see = new ResizeObserver(() =>
      setSize({ w: el.clientWidth, h: el.clientHeight }),
    );
    see.observe(el);
    return () => see.disconnect();
  }, []);

  // Open where you left off, or in the busiest village.
  useEffect(() => {
    if (!size.w || cam.current) return;
    try {
      const kept = JSON.parse(localStorage.getItem(CAMERA_KEY) ?? "null");
      if (!arrive && kept && Number.isFinite(kept.z + kept.x + kept.y))
        cam.current = kept;
    } catch {}
    cam.current ??= villageView(start);
    stale.current = true;
  }, [size, start, arrive, villageView]);

  // The robin flies when what she is worried about changes.
  useEffect(() => {
    if (robin === null) {
      bird.current = null;
      return;
    }
    const to = top(robin);
    const was = bird.current;
    bird.current =
      was && !still()
        ? { at: was.at, from: was.at, to, since: performance.now() }
        : { at: to, from: to, to, since: 0 };
  }, [robin, top]);

  useEffect(() => {
    const { w, h } = size;
    const lc = land.current;
    const ac = air.current;
    if (!w || !lc || !ac) return;
    const dpr = Math.min(2, devicePixelRatio || 1);
    for (const c of [lc, ac]) {
      c.width = Math.round(w * dpr);
      c.height = Math.round(h * dpr);
    }
    stale.current = true;
    const lctx = lc.getContext("2d", { alpha: false });
    const actx = ac.getContext("2d");
    if (!lctx || !actx) return;
    const quiet = still();
    let frame = 0;
    let beatWas = -1;
    // The last full drawing. A crowded map slides this along while the view moves,
    // and is drawn properly once it rests or this covers too little of the view.
    const photo = document.createElement("canvas");
    let taken: { c: Camera; scene: Scene } | null = null;

    // Finding room for the signs looks at every house, so it isn't done again while the view slides.
    let places: Place[] = [];
    let placedFor: { z: number; standings: Standing[] } | null = null;
    let shown: Box[] = [];

    const tick = (now: number) => {
      frame = requestAnimationFrame(tick);
      const f = flight.current;
      if (f) {
        const k = Math.min(1, (now - f.at) / f.ms);
        const e = 1 - (1 - k) ** 3;
        cam.current = {
          x: f.from.x + (f.to.x - f.from.x) * e,
          y: f.from.y + (f.to.y - f.from.y) * e,
          z: f.from.z * (f.to.z / f.from.z) ** e,
        };
        swept.current = now;
        if (k === 1) {
          flight.current = null;
          swept.current = 0;
        }
        stale.current = true;
      }
      const c = cam.current;
      if (!c) return;
      const b = bird.current;
      const perch = b && birdAt(b, now, quiet);
      const flying = perch?.flying ?? false;
      if (b && perch) b.at = perch.at;
      const beat = quiet ? 0 : Math.floor(now / 83);
      const drawAir = stale.current || flying || beat !== beatWas;
      if (!drawAir) return;
      beatWas = beat;
      const { scene, selected, hover, trails, data } = live.current;
      const p = scene.palette;
      if (stale.current) {
        const covers = (photo: Camera) => covered(photo, c, w, h) >= 0.5;
        const moving =
          taken?.scene === scene && now - swept.current < 140 ? taken : null;
        const slide = moving && covers(moving.c);
        // On a long flight the end is drawn early. It covers more of the way than a
        // drawing of any one moment, and from high up it is quicker to draw.
        const to = flight.current?.to;
        const ahead = moving && !slide && to && covers(to) ? to : null;
        if (!slide) {
          stale.current = ahead !== null;
          const view = ahead ?? c;
          const crowded = drawLand(lctx, scene, view, w, h) > 400;
          taken = null;
          if (crowded || ahead) {
            photo.width = lc.width;
            photo.height = lc.height;
            photo.getContext("2d")?.drawImage(lc, 0, 0);
            taken = { c: { ...view }, scene };
          }
        }
        if (taken && (slide || ahead)) {
          const by = c.z / taken.c.z;
          lctx.setTransform(1, 0, 0, 1, 0, 0);
          lctx.globalAlpha = 1;
          lctx.fillStyle = p.ground;
          lctx.fillRect(0, 0, lc.width, lc.height);
          lctx.drawImage(
            photo,
            lc.width / 2 + dpr * (taken.c.x - c.x) * c.z - (lc.width / 2) * by,
            lc.height / 2 +
              dpr * (taken.c.y - c.y) * c.z -
              (lc.height / 2) * by,
            lc.width * by,
            lc.height * by,
          );
        }
        if (
          signs.current &&
          (placedFor?.z !== c.z || placedFor.standings !== scene.standings)
        ) {
          places = signPlaces(signs.current, scene, c.z);
          placedFor = { z: c.z, standings: scene.standings };
        }
        shown = putSigns(places, c, w, h);
        if (!flight.current)
          localStorage.setItem(CAMERA_KEY, JSON.stringify(c));
      }
      const toScreen = (q: Point) => ({
        x: (q.x - c.x) * c.z + w / 2,
        y: (q.y - c.y) * c.z + h / 2,
      });
      actx.setTransform(1, 0, 0, 1, 0, 0);
      actx.clearRect(0, 0, ac.width, ac.height);
      const wide = () =>
        actx.setTransform(
          dpr * c.z,
          0,
          0,
          dpr * c.z,
          dpr * (w / 2 - c.x * c.z),
          dpr * (h / 2 - c.y * c.z),
        );
      const flat = () => actx.setTransform(dpr, 0, 0, dpr, 0, 0);
      wide();
      layout.plots.forEach((plot, i) => {
        const s = scene.standings[i];
        const house = data.houses[i];
        if (s?.warm && s.built && house && (!scene.found || scene.found.has(i)))
          drawSmoke(actx, plot, house, s, p, beat);
      });
      for (const tr of trails)
        if (tr.walking && tr.walked > 0)
          drawWalker(
            actx,
            tr.points[Math.min(tr.walked, tr.points.length) - 1] as Point,
            p,
            beat,
          );
      const { cat } = live.current;
      const bed = cat === null ? undefined : layout.plots[cat];
      if (bed && c.z > 0.5 && !scene.found && !live.current.playing)
        drawCat(actx, bed, p, beat);
      flat();
      const mark = Math.max(0.62, Math.min(1.15, c.z));
      const onTop = (
        i: number,
        kind: "doubt" | "objection" | "new",
        dx: number,
      ) => {
        const at = toScreen(top(i));
        actx.save();
        actx.translate(at.x + dx * c.z, at.y);
        actx.scale(mark, mark);
        drawMark(actx, kind, 0, 0, p);
        actx.restore();
      };
      // What words on the map keep off: the edges, the buttons, the slider and every flag.
      const keepOff: Box[] = [
        { x0: -1e6, y0: -1e6, x1: 0, y1: 1e6 },
        { x0: w - 4, y0: -1e6, x1: 1e6, y1: 1e6 },
        { x0: -1e6, y0: -1e6, x1: 1e6, y1: 44 },
        { x0: -1e6, y0: h - 60, x1: 1e6, y1: 1e6 },
      ];
      scene.standings.forEach((s, i) => {
        if (!s.built || (scene.found && !scene.found.has(i))) return;
        if (s.isNew) onTop(i, "new", -3);
        if (s.objects) onTop(i, "objection", s.doubted ? -3 : 16);
        if (s.doubted) {
          onTop(i, "doubt", 13);
          const at = toScreen(top(i));
          const x = at.x + 13 * c.z;
          keepOff.push({ x0: x - 2, y0: at.y - 20, x1: x + 15, y1: at.y });
        }
      });
      for (const [i, strong] of [
        [hover, false],
        [selected, true],
      ] as const) {
        const plot = i === null ? undefined : layout.plots[i];
        if (!plot || i === null || (!strong && i === selected)) continue;
        const at = toScreen({
          x: plot.x + 1,
          y: plot.y - heightOf(shapeOf(data.houses[i] as House)) * 0.42,
        });
        ring(actx, at, 31 * c.z, strong ? p.pen : p.soft, strong ? 2.4 : 1.6);
      }
      if (b && !scene.found && !live.current.playing) {
        const at = toScreen(b.at);
        actx.save();
        // From high up her house is narrower than she is, so she moves over for its flag.
        actx.translate(at.x + Math.min(0, 13 * c.z - 13), at.y);
        const s = Math.max(0.85, Math.min(1.3, c.z));
        actx.scale(s, s);
        drawRobin(
          actx,
          0,
          0,
          p,
          flying,
          Math.floor(now / 90),
          flying ? b.to.x < b.from.x : false,
        );
        actx.restore();
      }
      const bubble = signs.current?.querySelector<HTMLElement>("[data-robin]");
      let words: Box | null = null;
      if (bubble && b) {
        const at = toScreen(b.to);
        bubble.hidden =
          flying || at.x < 10 || at.x > w - 10 || at.y < 90 || at.y > h - 10;
        const { offsetWidth: wide, offsetHeight: tall } = bubble;
        // Near the right edge it slides back over the map.
        const x = Math.max(0, Math.min(at.x + 12, w - wide - 8));
        // Above her and the flag. From high up a village's name is there, so below.
        const above = at.y - 36 - tall;
        const below = at.y + 8;
        const under = c.z < HIGH ? below + tall < h - 60 : above < 44;
        const half = { w: wide / 2, h: tall / 2 };
        const from = (y: number) =>
          clearSpot(
            { x: x + half.w, y: y + half.h },
            y > at.y ? Math.PI / 2 : -Math.PI / 2,
            half,
            [...keepOff, ...shown],
          );
        const mid = under ? (from(below) ?? from(above)) : from(above);
        // With no room she says nothing here. The list beside the map says it too.
        bubble.style.visibility = mid ? "" : "hidden";
        if (mid && !bubble.hidden) {
          const [left, y] = [mid.x - half.w, mid.y - half.h];
          bubble.toggleAttribute("data-under", y > at.y);
          bubble.style.transform = `translate(${Math.round(left)}px, ${Math.round(y)}px)`;
          words = { x0: left, y0: y, x1: left + wide, y1: y + tall };
        }
      }
      const caption =
        signs.current?.querySelector<HTMLElement>("[data-caption]");
      const plot = hover === null ? undefined : layout.plots[hover];
      if (caption && plot && hover !== null) {
        const half = {
          w: caption.offsetWidth / 2,
          h: caption.offsetHeight / 2,
        };
        const foot = toScreen({ x: plot.x, y: plot.y + 12 });
        const roof = toScreen(top(hover));
        const own = {
          x0: foot.x - 20 * c.z,
          y0: roof.y,
          x1: foot.x + 20 * c.z,
          y1: foot.y,
        };
        const start = { x: foot.x, y: foot.y + half.h };
        const at =
          clearSpot(
            start,
            Math.PI / 2,
            half,
            words ? [words, own, ...keepOff] : [own, ...keepOff],
          ) ?? start;
        caption.style.transform = `translate(${Math.round(at.x)}px, ${Math.round(at.y)}px) translate(-50%, -50%)`;
      }
    };
    frame = requestAnimationFrame(tick);
    // Names are wider in their own font, so they are placed again once it is here.
    void document.fonts?.ready.then(() => {
      placedFor = null;
      stale.current = true;
    });
    return () => cancelAnimationFrame(frame);
  }, [size, layout, top]);

  const at = (e: { clientX: number; clientY: number }): Point | null => {
    const r = box.current?.getBoundingClientRect();
    const c = cam.current;
    return r && c
      ? {
          x: (e.clientX - r.left - r.width / 2) / c.z + c.x,
          y: (e.clientY - r.top - r.height / 2) / c.z + c.y,
        }
      : null;
  };
  const houseAt = (q: Point | null, reach = 24): number | null => {
    if (!q) return null;
    let best: number | null = null;
    let near = Math.max(reach, 14 / (cam.current?.z ?? 1));
    layout.plots.forEach((p, i) => {
      if (!standings[i]?.built) return;
      const tall = heightOf(shapeOf(data.houses[i] as House)) * 0.45;
      const d = Math.hypot(p.x + 1 - q.x, p.y - tall - q.y);
      if (d < near) {
        near = d;
        best = i;
      }
    });
    return best;
  };

  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const moved = useRef(0);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    // Added by hand: React's wheel listener can't stop the page from scrolling.
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const c = cam.current;
      const r = el.getBoundingClientRect();
      if (!c) return;
      const z = Math.max(
        FURTHEST,
        Math.min(4, c.z * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0016))),
      );
      const px = e.clientX - r.left - r.width / 2;
      const py = e.clientY - r.top - r.height / 2;
      flight.current = null;
      cam.current = {
        x: c.x + px / c.z - px / z,
        y: c.y + py / c.z - py / z,
        z,
      };
      swept.current = performance.now();
      stale.current = true;
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);

  /** The next house over in some direction, for the arrow keys. */
  const step = (dx: number, dy: number) => {
    const c = cam.current;
    if (!c) return;
    const from =
      selected === null
        ? { x: c.x, y: c.y }
        : (layout.plots[selected] as Point);
    let best: number | null = null;
    let score = Number.POSITIVE_INFINITY;
    layout.plots.forEach((p, i) => {
      if (i === selected || !standings[i]?.built || (found && !found.has(i)))
        return;
      const x = p.x - from.x;
      const y = (p.y - from.y) * 1.5;
      const along = x * dx + y * dy;
      const across = Math.abs(x * dy) + Math.abs(y * dx);
      if (selected !== null && (along <= 2 || across > along * 1.6)) return;
      const s = selected === null ? Math.hypot(x, y) : along + across * 1.8;
      if (s < score) {
        score = s;
        best = i;
      }
    });
    if (best !== null) onSelect(best);
  };

  const told = hover ?? null;
  return (
    <div
      ref={box}
      className="land"
      role="application"
      aria-label="Map of your memories"
      aria-describedby="land-keys"
      // biome-ignore lint: the map is one control with its own keys
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey)
          return;
        const way = {
          ArrowLeft: [-1, 0],
          ArrowRight: [1, 0],
          ArrowUp: [0, -1],
          ArrowDown: [0, 1],
        }[e.key];
        if (!way) return;
        e.preventDefault();
        step(way[0] as number, way[1] as number);
      }}
      onPointerDown={(e) => {
        if ((e.target as HTMLElement).closest("button")) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        moved.current = 0;
        flight.current = null;
      }}
      onPointerMove={(e) => {
        const f = fingers.current.get(e.pointerId);
        if (!f) {
          if (e.pointerType === "mouse") {
            // What lies behind a sign or the robin's words isn't what is pointed at.
            const sign = (e.target as HTMLElement).closest("button");
            setHover(sign ? null : houseAt(at(e)));
          }
          return;
        }
        const c = cam.current;
        if (!c) return;
        const others = [...fingers.current].filter(
          ([id]) => id !== e.pointerId,
        );
        const dx = e.clientX - f.x;
        const dy = e.clientY - f.y;
        moved.current += Math.abs(dx) + Math.abs(dy);
        const o = others[0]?.[1];
        if (o) {
          const was = Math.hypot(f.x - o.x, f.y - o.y);
          const is = Math.hypot(e.clientX - o.x, e.clientY - o.y);
          c.z = Math.max(FURTHEST, Math.min(4, (c.z * is) / Math.max(was, 1)));
        }
        c.x -= dx / c.z / (o ? 2 : 1);
        c.y -= dy / c.z / (o ? 2 : 1);
        fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        swept.current = performance.now();
        stale.current = true;
      }}
      onPointerUp={(e) => {
        const was = fingers.current.delete(e.pointerId);
        // The map keeps hold of a press, so ask what it was really let go on.
        const on = document.elementFromPoint(e.clientX, e.clientY);
        if (!e.currentTarget.contains(on) || on?.closest("button")) return;
        if (was && moved.current < 8) onSelect(houseAt(at(e)));
      }}
      onPointerCancel={(e) => fingers.current.delete(e.pointerId)}
      onPointerLeave={() => setHover(null)}
      data-over={hover !== null}
    >
      <canvas ref={land} />
      <div ref={signs} className="signs">
        {layout.hamlets.map((v) => (
          <button
            key={v.id}
            type="button"
            className="village-name"
            data-x={v.centre.x}
            dir="auto"
            title={v.name}
            disabled={v.lanes.length === 0}
            data-y={
              Math.min(
                v.centre.y,
                ...v.lanes.flatMap((l) =>
                  l.houses.map((i) => layout.plots[i]?.y ?? 0),
                ),
              ) - 45
            }
            onClick={() => {
              fly(villageView(v.id));
              onVillage(v.id);
            }}
          >
            {v.name}
          </button>
        ))}
        {layout.hamlets.flatMap((v) =>
          v.lanes.flatMap((l) =>
            l.at !== null &&
            l.at <= t &&
            l.houses.some((i) => standings[i]?.built) ? (
              <button
                key={l.id}
                type="button"
                className="lane-sign"
                dir="auto"
                title={l.name}
                data-x={l.sign.x}
                data-y={l.sign.y}
                data-turn={turnOf(l.path)}
                data-new={l.at >= evening(t) || undefined}
                onClick={() => onLane(l.id)}
              >
                {l.name}
              </button>
            ) : (
              []
            ),
          ),
        )}
        {told !== null && standings[told]?.built && (
          <span className="caption" dir="auto" data-caption>
            {short(data.houses[told]?.title ?? "", 64)}
          </span>
        )}
        {robin !== null && robinSays && !found && !playing && (
          <button
            type="button"
            className="robin-says"
            data-robin
            hidden
            onClick={() => onSelect(robin)}
          >
            {robinSays}
          </button>
        )}
      </div>
      {/* After the signs, so no sign covers a flag. */}
      <canvas ref={air} />
      <p id="land-keys" className="sr-only">
        Arrow keys walk from house to house. The list beside the map has every
        village, lane and house on it.
      </p>
    </div>
  );
}

/** How much of the view a picture taken from another one covers, from 0 to 1. */
function covered(photo: Camera, c: Camera, w: number, h: number) {
  const along = (off: number, size: number) => {
    const half = size / 2 / c.z;
    const reach = size / 2 / photo.z;
    const over = Math.min(half, off + reach) - Math.max(-half, off - reach);
    return Math.max(0, over) / (half * 2);
  };
  return along(photo.x - c.x, w) * along(photo.y - c.y, h);
}

/** Which way a lane is going where it ends. */
function turnOf(path: Point[]) {
  const [a, b] = path.slice(-2);
  return a && b ? Math.atan2(b.y - a.y, b.x - a.x) : 0;
}

/** Where a name or sign goes at one zoom, in pixels from the middle of the land. */
interface Place extends Point {
  el: HTMLElement;
  half: { w: number; h: number };
  name: boolean;
  /** False for a sign that would cover a house or flag wherever it stood. */
  free: boolean;
}

/** Finds each sign a place that covers no house, flag or other sign. */
export function signPlaces(
  el: HTMLElement,
  { layout, houses, standings }: Scene,
  z: number,
): Place[] {
  const high = z < HIGH;
  el.dataset.height = high ? "high" : z < 1 ? "middle" : "low";
  const taken: Box[] = high
    ? []
    : layout.plots.flatMap((p, i) => {
        const s = standings[i];
        const h = houses[i];
        if (!s?.built || !h) return [];
        const b = houseBox(h, s, p);
        // Marks stand on the roof and don't grow with it.
        const mark = s.doubted || s.objects || s.isNew;
        const roof = (p.y - heightOf(shapeOf(h)) - 3) * z;
        return [
          {
            x0: b.x0 * z,
            y0: mark ? Math.min(b.y0 * z, roof - 25) : b.y0 * z,
            x1: mark ? Math.max(b.x1 * z, (p.x + 12) * z + 17) : b.x1 * z,
            y1: b.y1 * z,
          },
        ];
      });
  return [...el.querySelectorAll<HTMLElement>("[data-x]")].map((s) => {
    const name = s.classList.contains("village-name");
    const at = { x: Number(s.dataset.x) * z, y: Number(s.dataset.y) * z };
    const half = { w: s.offsetWidth / 2, h: s.offsetHeight / 2 };
    if (name || high) return { el: s, half, name, free: name, ...at };
    const spot = clearSpot(at, Number(s.dataset.turn), half, taken);
    if (spot) taken.push(around(spot, half));
    return { el: s, half, name, free: spot !== null, ...(spot ?? at) };
  });
}
const around = (p: Point, half: { w: number; h: number }): Box => ({
  x0: p.x - half.w,
  y0: p.y - half.h,
  x1: p.x + half.w,
  y1: p.y + half.h,
});

/** Moves names and signs along with the view. Gives back what each one in view covers. */
function putSigns(places: Place[], c: Camera, w: number, h: number): Box[] {
  const names: { x: number; y: number; half: number }[] = [];
  const shown: Box[] = [];
  for (const { el, half, name, free, ...at } of places) {
    let x = at.x - c.x * c.z + w / 2;
    let y = at.y - c.y * c.z + h / 2;
    let hidden = !free || x < -90 || y < -40 || x > w + 90 || y > h + 60;
    if (name) {
      // A village in view keeps its whole name in view, and names never cover each other.
      if (x > 0 && x < w && half.w * 2 < w - 12)
        x = Math.max(half.w + 6, Math.min(w - half.w - 6, x));
      y = Math.max(half.h * 2, y);
      hidden ||= names.some(
        (n) => Math.abs(n.x - x) < n.half + half.w && Math.abs(n.y - y) < 30,
      );
      if (!hidden) names.push({ x, y, half: half.w });
      // A name stands above its point, a sign is centred on it.
      y -= half.h + 10;
    }
    el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px) translate(-50%, -50%)`;
    el.style.visibility = hidden ? "hidden" : "";
    if (!hidden) shown.push(around({ x, y }, half));
  }
  return shown;
}

/** A quick circle round a house, not quite closed. */
function ring(
  ctx: CanvasRenderingContext2D,
  at: Point,
  r: number,
  colour: string,
  width: number,
) {
  ctx.strokeStyle = colour;
  ctx.lineWidth = width;
  ctx.lineCap = "round";
  ctx.beginPath();
  for (let i = 0; i <= 34; i++) {
    const a = -2 + (i / 32) * Math.PI * 2;
    const k = r * (1 + Math.sin(i * 0.7) * 0.025 + i * 0.0022);
    const x = at.x + Math.cos(a) * k * 1.08;
    const y = at.y + Math.sin(a) * k * 0.9;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();
}
