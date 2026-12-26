import type { House } from "./data";
import {
  type Box,
  dice,
  hash,
  type Layout,
  type Plot,
  type Point,
  type Tree,
} from "./layout";
import type { Palette } from "./palette";
import type { Standing } from "./state";

type Ctx = CanvasRenderingContext2D;

export type Shape = "cottage" | "hall" | "tower" | "mill" | "barn";
/** Each kind of memory has its own silhouette. */
const SHAPES = {
  decision: "hall",
  gotcha: "tower",
  command: "mill",
  setup: "barn",
} as const;
export const shapeOf = (h: Pick<House, "kind">): Shape =>
  h.kind ? SHAPES[h.kind] : "cottage";
/** Front width, wall height, gable height, depth. */
const BODY: Record<Shape, [number, number, number, number]> = {
  cottage: [15, 10, 9, 17],
  hall: [16, 16, 11, 21],
  tower: [12, 27, 9, 9],
  mill: [13, 15, 9, 12],
  barn: [20, 10, 9, 15],
};
export const heightOf = (s: Shape) => BODY[s][1] + BODY[s][2];

const growth = (s: Standing) => 0.86 + Math.min(1, s.uses / 90) * 0.5;
/** All the land a drawn house may cover, with its lean-tos, sails, chimney, drifts and fence. */
export function houseBox(h: House, s: Standing, at: Point): Box {
  const [w, wall, gable, deep] = BODY[shapeOf(h)];
  const x = (w + deep * 0.8) / 2;
  const leanTos = 8 * Math.min(2, s.versions - 1);
  const k = growth(s);
  return {
    x0: at.x - k * (x + Math.max(8, leanTos) + 2),
    y0: at.y - k * (wall + gable + 13),
    x1: at.x + k * (x + deep * 0.2 + 8),
    y1: at.y + k * 7,
  };
}

/** Draws with a slightly unsteady hand. The same seed gives the same line. */
function pen(ctx: Ctx, seed: number, shake = 0.55) {
  const roll = dice(seed);
  const off = () => (roll() - 0.5) * 2 * shake;
  return {
    path(points: number[], close = false) {
      ctx.beginPath();
      for (let i = 0; i < points.length; i += 2) {
        const x = (points[i] as number) + off();
        const y = (points[i + 1] as number) + off();
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      if (close) ctx.closePath();
    },
    shape(points: number[], fill: string | null, line = true) {
      this.path(points, true);
      if (fill) {
        ctx.fillStyle = fill;
        ctx.fill();
      }
      if (line) ctx.stroke();
    },
    line(...points: number[]) {
      this.path(points);
      ctx.stroke();
    },
  };
}

function smooth(ctx: Ctx, pts: Point[]) {
  const [first, ...rest] = pts;
  if (!first) return;
  ctx.beginPath();
  ctx.moveTo(first.x, first.y);
  rest.forEach((p, i) => {
    const n = rest[i + 1] ?? p;
    ctx.quadraticCurveTo(p.x, p.y, (p.x + n.x) / 2, (p.y + n.y) / 2);
  });
}

export function drawHouse(
  ctx: Ctx,
  h: House,
  s: Standing,
  at: Point,
  roof: string,
  p: Palette,
  grown: number,
  /** Nought to one while a house goes up. */
  rise = 1,
) {
  const seed = hash(h.root);
  const kind = shapeOf(h);
  const scale = grown * growth(s);
  ctx.save();
  ctx.translate(at.x, at.y);
  ctx.scale(scale, scale);
  ctx.lineWidth = 0.9;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  const line = p.night ? "#0d1219" : p.ink;
  const front = s.lit ? p.hearth : p.wall;
  ctx.strokeStyle = line;
  const hand = pen(ctx, seed);
  const [w, wall, gable, deep] = BODY[kind];
  const x = -(w + deep * 0.8) / 2;
  const dx = deep;
  const dy = -deep * 0.34;

  if (s.gone) {
    // A hearth and a few stones where it stood.
    ctx.strokeStyle = p.soft;
    ctx.setLineDash([3, 2.5]);
    hand.shape([x, 0, x + w, 0, x + w + dx, dy, x + dx, dy], p.hollow);
    ctx.setLineDash([]);
    hand.shape([x + 5, -1, x + 9, -1, x + 9, -10, x + 5, -8], p.side);
    hand.line(x + 5, -4, x + 9, -4);
    ctx.restore();
    return;
  }
  if (rise < 1) {
    ctx.beginPath();
    ctx.rect(x - 20, -70 * rise, 90, 80);
    ctx.clip();
  }

  // Shadow, always to the right, so the land reads as lit from one side.
  ctx.fillStyle = p.hollow;
  ctx.beginPath();
  ctx.ellipse(
    x + w * 0.5 + dx * 0.8,
    dy * 0.3 + 1,
    (w + dx) * 0.62,
    5.2,
    -0.12,
    0,
    7,
  );
  ctx.fill();

  // One lean-to for each time it was rewritten.
  for (let i = Math.min(2, s.versions - 1); i > 0; i--) {
    const lx = x - 8 * i;
    hand.shape([lx, 0, lx + 8, 0, lx + 8, -9, lx, -6], front);
    hand.shape(
      [
        lx - 1,
        -6,
        lx + 8,
        -10,
        lx + 8 + dx * 0.5,
        -10 + dy * 0.5,
        lx + dx * 0.5,
        -6 + dy * 0.5,
      ],
      s.cover > 1 ? p.cover : roof,
    );
  }

  hand.shape(
    [x + w, 0, x + w + dx, dy, x + w + dx, dy - wall, x + w, -wall],
    p.side,
  );
  hand.shape(
    [x, 0, x + w, 0, x + w, -wall, x + w / 2, -wall - gable, x, -wall],
    front,
  );

  const glass = s.lit ? p.lit : p.dark;
  const pane = (px: number, py: number, pw: number, ph: number) => {
    if (s.lit && p.night) {
      ctx.save();
      ctx.globalAlpha = 0.22;
      ctx.fillStyle = p.lit;
      ctx.beginPath();
      ctx.ellipse(px + pw / 2, py + ph / 2, pw * 2, ph * 1.6, 0, 0, 7);
      ctx.fill();
      ctx.restore();
    }
    hand.shape([px, py, px + pw, py, px + pw, py + ph, px, py + ph], glass);
  };
  const slope = (px: number, py: number, pw: number, ph: number) => {
    const k = dy / dx;
    hand.shape(
      [px, py, px + pw, py + pw * k, px + pw, py + ph + pw * k, px, py + ph],
      glass,
    );
  };
  if (kind === "barn") {
    hand.shape([x + 5, 0, x + 15, 0, x + 15, -8, x + 5, -8], p.side);
    hand.line(x + 5, 0, x + 15, -8);
    hand.line(x + 5, -8, x + 15, 0);
    slope(x + w + 4, -wall + 2.5, 5, 3.5);
  } else {
    const door = x + w * (kind === "tower" ? 0.3 : 0.14);
    hand.shape(
      [door, 0, door + 4.6, 0, door + 4.6, -7.5, door, -7.5],
      p.night ? p.side : roof,
    );
    if (kind === "tower") {
      pane(x + 3.4, -wall + 1, 5, 6);
      hand.line(x + 5.9, -wall + 1, x + 5.9, -wall + 7);
      pane(x + 4.4, -wall + 13, 3, 3.6);
    } else {
      pane(x + w * 0.58, -wall + 2.4, 4.2, 4);
      if (kind === "hall") {
        pane(x + w * 0.18, -wall + 2.4, 4.2, 4);
        ctx.beginPath();
        ctx.arc(x + w / 2, -wall - 3.6, 2.3, 0, 7);
        ctx.fillStyle = p.wall;
        ctx.fill();
        ctx.stroke();
      }
      slope(x + w + 3.5, -wall + 3, 4, 4);
      if (deep > 14) slope(x + w + deep * 0.6, -wall + 3 + dy * 0.36, 4, 4);
    }
  }

  // The roof keeps its colour while people come. What covers it hides that.
  const peak = -wall - gable;
  const eave = 2.4;
  const plane = [
    x + w / 2,
    peak,
    x + w / 2 + dx,
    peak + dy,
    x + w + dx + eave,
    dy - wall + eave * 0.9,
    x + w + eave,
    -wall + eave * 1.1,
  ];
  hand.shape(plane, s.cover >= 2 ? p.cover : roof);
  const cap = s.cover === 0 ? 0.2 : 0.62;
  if (s.cover < 2) {
    // A little along the ridge even on a busy house.
    const at2 = (t: number, u: number): [number, number] => [
      x + w / 2 + dx * u + (w / 2 + eave) * t,
      peak + dy * u + (gable + eave * 1.1) * t,
    ];
    const edge: number[] = [];
    for (let i = 6; i >= 0; i--)
      edge.push(...at2(cap + (i % 2 ? 0.1 : -0.06), i / 6));
    ctx.beginPath();
    hand.shape([...at2(0, 0), ...at2(0, 1), ...edge], p.cover);
  }
  ctx.save();
  ctx.lineWidth = s.cover >= 2 ? 3.6 : 2.4;
  ctx.strokeStyle = line;
  hand.line(x - 2, -wall + 2, x + w / 2, peak - 0.4, x + w + 1.6, -wall + 2);
  ctx.lineWidth = s.cover >= 2 ? 2.2 : 1.1;
  ctx.strokeStyle = s.cover === 0 ? p.wall : p.cover;
  hand.line(x - 2, -wall + 2, x + w / 2, peak - 0.4, x + w + 1.6, -wall + 2);
  ctx.restore();

  if (kind !== "tower") {
    const cx = x + w / 2 + dx * 0.62;
    const cy = peak + dy * 0.62;
    hand.shape(
      [cx, cy + 4, cx + 4, cy + 5, cx + 4, cy - 5, cx, cy - 5],
      p.side,
    );
    hand.shape(
      [
        cx - 0.7,
        cy - 4.5,
        cx + 4.7,
        cy - 4.5,
        cx + 4.2,
        cy - 7,
        cx - 0.2,
        cy - 7,
      ],
      p.cover,
    );
  } else {
    hand.line(x + w / 2, peak, x + w / 2, peak - 8);
    hand.shape(
      [x + w / 2, peak - 8, x + w / 2 + 7, peak - 6.4, x + w / 2, peak - 4.6],
      roof,
    );
  }
  if (kind === "mill") {
    ctx.save();
    ctx.translate(x + w / 2, peak + 5);
    ctx.rotate((seed % 90) / 57);
    for (let i = 0; i < 4; i++) {
      ctx.rotate(Math.PI / 2);
      hand.line(0, 0, 0, -13);
      hand.shape([0.6, -4, 4, -4, 4, -13, 0.6, -13], p.cover);
    }
    ctx.restore();
  }

  if (s.cover >= 2) {
    // Drifts climb the walls: past the sill when it has been a season.
    const d = s.cover === 3 ? wall * (kind === "tower" ? 0.55 : 0.85) : 5;
    hand.shape(
      [
        x - 9,
        2.5,
        x - 4,
        -d * 0.55,
        x + w * 0.35,
        -d,
        x + w,
        -d * 0.7,
        x + w + dx * 0.55,
        dy - d * 0.8,
        x + w + dx + 7,
        dy + 1,
        x + w + dx * 0.6,
        dy * 0.4 + 4,
        x + w * 0.6,
        3.4,
      ],
      p.cover,
    );
    if (p.covering === "ivy")
      for (let i = 0; i < 9; i++) {
        const t = i / 9;
        ctx.beginPath();
        ctx.arc(
          x - 4 + t * (w + dx),
          t * dy - d * (0.2 + ((i * 7) % 5) / 9),
          1.5,
          0,
          4,
        );
        ctx.stroke();
      }
  }
  if (h.fenced) {
    // A fence: only you can see this one.
    ctx.strokeStyle = p.night ? p.cover : p.ink;
    for (let i = 0; i < 7; i++) hand.line(x - 5 + i * 5, 6, x - 5 + i * 5, 1.4);
    hand.line(x - 7, 3.2, x + 27, 3.2);
  }
  ctx.restore();
}

/** Below this a house is a few pixels wide, and its walls, windows and doors are wasted ink. */
const DISTANT = 0.2;

/** A house from far up: a wall, a roof and whatever covers it. */
function drawDistantHouse(
  ctx: Ctx,
  h: House,
  s: Standing,
  at: Point,
  roof: string,
  p: Palette,
  grown: number,
) {
  const [w, wall, gable, deep] = BODY[shapeOf(h)];
  const scale = grown * growth(s);
  const x = at.x - ((w + deep) / 2) * scale;
  const wide = (w + deep) * scale;
  if (s.gone) {
    ctx.fillStyle = p.hollow;
    ctx.fillRect(x, at.y - 5, wide, 5);
    return;
  }
  ctx.fillStyle = p.night && s.lit ? p.lit : p.side;
  ctx.fillRect(x, at.y - wall * scale, wide, wall * scale);
  ctx.fillStyle = s.cover > 1 ? p.cover : roof;
  ctx.beginPath();
  ctx.moveTo(x - 2, at.y - wall * scale);
  ctx.lineTo(x + wide / 2, at.y - (wall + gable + 3) * scale);
  ctx.lineTo(x + wide + 2, at.y - wall * scale);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = p.night ? "#0d1219" : p.ink;
  ctx.lineWidth = 1.6;
  ctx.stroke();
}

function drawTree(ctx: Ctx, t: Tree, p: Palette) {
  ctx.save();
  ctx.translate(t.x, t.y);
  ctx.scale(t.size, t.size);
  ctx.lineWidth = 0.9;
  ctx.strokeStyle = p.night ? "#121922" : p.soft;
  const hand = pen(ctx, t.seed, 0.9);
  if (t.seed % 7 === 0) {
    // One in seven has lost its leaves.
    hand.line(0, 0, 0.5, -13, -4, -20);
    hand.line(0.4, -10, 5, -18);
    hand.line(0.5, -13, 2, -22);
  } else {
    hand.line(0, 0, 0, -5);
    hand.shape([-7, -4, 7, -4, 0, -15], p.tree);
    hand.shape([-5.4, -11, 5.4, -11, 0, -23], p.tree);
    if (p.covering === "snow") {
      hand.shape([-2.6, -17, 0, -23.4, 3.4, -15.4, 0.4, -17], p.cover, false);
      hand.shape([-4, -9, -1, -12.4, 1, -9.6, 5, -8, 1, -6.8], p.cover, false);
    }
  }
  ctx.restore();
}

export interface Trail {
  points: Point[];
  /** How many of them have been walked. */
  walked: number;
  loud: boolean;
}

export interface Scene {
  layout: Layout;
  houses: House[];
  standings: Standing[];
  trails: Trail[];
  palette: Palette;
  /** Set while searching: everything else steps back. */
  found: Set<number> | null;
  rise: (i: number) => number;
}

export interface Camera {
  x: number;
  y: number;
  z: number;
}

/** The whole land, back to front. Anything off the edge is skipped. Returns how many things stood on it. */
export function drawLand(
  ctx: Ctx,
  scene: Scene,
  cam: Camera,
  w: number,
  h: number,
): number {
  const { layout, palette: p } = scene;
  const dpr = ctx.canvas.width / w;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalAlpha = 1;
  ctx.fillStyle = p.ground;
  ctx.fillRect(0, 0, w, h);
  ctx.setTransform(
    dpr * cam.z,
    0,
    0,
    dpr * cam.z,
    dpr * (w / 2 - cam.x * cam.z),
    dpr * (h / 2 - cam.y * cam.z),
  );
  const see = (q: Point, m = 60) =>
    Math.abs(q.x - cam.x) < w / 2 / cam.z + m &&
    Math.abs(q.y - cam.y) < h / 2 / cam.z + m;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  for (const hill of layout.hills) {
    if (!see(hill, 260)) continue;
    const hand = pen(ctx, Math.floor(hill.x * 13), 2);
    ctx.beginPath();
    ctx.moveTo(hill.x - hill.w, hill.y);
    ctx.quadraticCurveTo(
      hill.x - hill.w * 0.2,
      hill.y - hill.h * 2,
      hill.x + hill.w,
      hill.y,
    );
    ctx.fillStyle = p.hollow;
    ctx.fill();
    ctx.strokeStyle = p.soft;
    ctx.lineWidth = 1.2;
    ctx.stroke();
    for (let i = 0; i < 5; i++) {
      const x = hill.x + hill.w * (0.1 + i * 0.13);
      hand.line(
        x,
        hill.y - hill.h * (0.86 - i * 0.14),
        x + 9,
        hill.y - hill.h * (0.5 - i * 0.09),
      );
    }
  }

  smooth(ctx, layout.stream);
  ctx.strokeStyle = p.soft;
  ctx.lineWidth = 25;
  ctx.stroke();
  ctx.strokeStyle = p.water;
  ctx.lineWidth = 22;
  ctx.stroke();

  for (const [width, colour] of [
    [15, p.hollow],
    [12, p.lane],
  ] as const) {
    ctx.strokeStyle = colour;
    ctx.lineWidth = width;
    for (const r of layout.roads) {
      smooth(ctx, r);
      ctx.stroke();
    }
    for (const v of layout.hamlets) {
      // A green with no lanes is waiting for its first house.
      if (
        v.lanes.length > 0 &&
        !v.lanes.some((l) => l.houses.some((i) => scene.standings[i]?.built))
      )
        continue;
      for (const l of v.lanes) {
        // A lane is only as long as the houses on it.
        const last = Math.max(
          -1,
          ...l.houses.map((i) =>
            scene.standings[i]?.built ? (layout.plots[i]?.step ?? 0) : -1,
          ),
        );
        if (last < 0) continue;
        smooth(ctx, [v.centre, ...l.path.slice(0, last + 3)]);
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.ellipse(v.centre.x, v.centre.y, 50, 33, 0, 0, 7);
      ctx.fillStyle = colour;
      ctx.fill();
      if (width === 15) ctx.stroke();
    }
  }

  if (p.night) drawLamplight(ctx, scene, cam.z, see);

  for (const t of scene.trails)
    if (cam.z < DISTANT) drawDistantTrail(ctx, t, p);
    else drawTrail(ctx, t, p, see);

  const items: { y: number; draw: () => void }[] = [];
  const faint = (on: boolean) => {
    ctx.globalAlpha = on ? 1 : 0.22;
  };
  // Houses shrink a little slower than the land, so they still read as houses from high up.
  const grown = Math.max(1, Math.min(1.35, 0.6 / cam.z));
  // From far up a whole forest is only specks, so fewer trees stand for it.
  const wood = Math.min(1, (cam.z / 0.5) ** 2);
  for (const t of layout.trees)
    if (see(t) && (t.seed % 1000) / 1000 < wood)
      items.push({
        y: t.y,
        draw: () => {
          faint(!scene.found);
          drawTree(ctx, t, p);
        },
      });
  layout.plots.forEach((plot, i) => {
    const s = scene.standings[i];
    const house = scene.houses[i];
    if (!s?.built || !house || !see(plot)) return;
    items.push({
      y: plot.y,
      draw: () => {
        faint(!scene.found || scene.found.has(i));
        const roof = p.roofs[plot.lane.tint % p.roofs.length] as string;
        if (cam.z < DISTANT)
          drawDistantHouse(ctx, house, s, plot, roof, p, grown);
        else drawHouse(ctx, house, s, plot, roof, p, grown, scene.rise(i));
      },
    });
  });
  for (const v of layout.hamlets)
    if (see(v.centre))
      items.push({
        y: v.centre.y + 8,
        draw: () => drawGreen(ctx, v.centre, p, scene.found !== null),
      });
  items.sort((a, b) => a.y - b.y);
  for (const i of items) i.draw();
  ctx.globalAlpha = 1;
  return items.length;
}

/**
 * Light from the windows on the ground. Neighbours' light runs together into one
 * pool, and reaches further from high up, so a village in use is warm from anywhere.
 */
function drawLamplight(
  ctx: Ctx,
  { layout, standings, found }: Scene,
  z: number,
  see: (q: Point, m?: number) => boolean,
) {
  const reach = Math.max(1, Math.min(1.8, 0.6 / z));
  const lit = layout.plots.filter((plot, i) => {
    const s = standings[i];
    return (
      s?.built && s.lit && !s.gone && (!found || found.has(i)) && see(plot, 120)
    );
  });
  ctx.fillStyle = "#ffa040";
  for (const [r, strength] of [
    [44, 0.11],
    [33, 0.14],
    [22, 0.2],
  ] as const) {
    ctx.beginPath();
    for (const q of lit) {
      const wide = r * reach;
      ctx.moveTo(q.x + wide, q.y);
      ctx.ellipse(q.x, q.y, wide, wide * 0.6, 0, 0, 7);
    }
    ctx.globalAlpha = strength;
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

/** The tree in the middle, so every village has somewhere to start from. */
function drawGreen(ctx: Ctx, c: Point, p: Palette, quiet: boolean) {
  ctx.globalAlpha = quiet ? 0.22 : 1;
  drawTree(ctx, { x: c.x, y: c.y + 8, size: 2.1, seed: 12 }, p);
  if (p.covering !== "snow") return;
  // Dressed for the season, lights and all.
  const roll = dice(3);
  for (let i = 0; i < 12; i++) {
    const up = roll();
    ctx.beginPath();
    ctx.arc(c.x + (roll() - 0.5) * 24 * (1 - up), c.y - 3 - up * 34, 1.5, 0, 7);
    ctx.fillStyle = [p.lit, p.alarm, p.pen][i % 3] as string;
    ctx.fill();
  }
}

/** Footprints from far up run together into a dotted line. */
function drawDistantTrail(ctx: Ctx, t: Trail, p: Palette) {
  ctx.beginPath();
  t.points
    .slice(0, t.walked)
    .forEach((q, i) => (i ? ctx.lineTo(q.x, q.y) : ctx.moveTo(q.x, q.y)));
  ctx.strokeStyle = t.loud ? p.pen : p.print;
  ctx.lineWidth = t.loud ? 4 : 2.4;
  ctx.setLineDash([5, 9]);
  ctx.stroke();
  ctx.setLineDash([]);
}

function drawTrail(ctx: Ctx, t: Trail, p: Palette, see: (q: Point) => boolean) {
  ctx.fillStyle = t.loud ? p.pen : p.print;
  let carry = 0;
  let foot = 1;
  for (let i = 1; i < t.walked; i++) {
    const a = t.points[i - 1] as Point;
    const b = t.points[i] as Point;
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len === 0) continue;
    const ux = (b.x - a.x) / len;
    const uy = (b.y - a.y) / len;
    for (; carry < len; carry += 5.2) {
      foot = -foot;
      const q = {
        x: a.x + ux * carry - uy * 1.7 * foot,
        y: a.y + uy * carry + ux * 1.5 * foot,
      };
      if (!see(q)) continue;
      const big = t.loud ? 1.5 : 1.1;
      ctx.beginPath();
      ctx.ellipse(q.x, q.y, 1.5 * big, 0.8 * big, Math.atan2(uy, ux), 0, 7);
      ctx.fill();
    }
    carry -= len;
  }
}

/** Somebody out walking with a lantern. Only seen while the night is replayed. */
export function drawWalker(ctx: Ctx, at: Point, p: Palette, step: number) {
  ctx.save();
  ctx.translate(at.x, at.y);
  ctx.globalAlpha = 0.3;
  ctx.fillStyle = p.lit;
  ctx.beginPath();
  ctx.arc(5, -5, 11, 0, 7);
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.strokeStyle = p.night ? p.cover : p.ink;
  ctx.fillStyle = p.night ? p.cover : p.ink;
  ctx.lineWidth = 1.5;
  const swing = step % 2 ? 2 : -2;
  ctx.beginPath();
  ctx.moveTo(-swing, 0);
  ctx.lineTo(0, -5);
  ctx.lineTo(swing, 0);
  ctx.moveTo(0, -5);
  ctx.lineTo(0, -10);
  ctx.moveTo(0, -9);
  ctx.lineTo(4.5, -7);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(0, -12, 2.3, 0, 7);
  ctx.fill();
  ctx.fillStyle = p.lit;
  ctx.fillRect(3.4, -7, 2.6, 3.4);
  ctx.restore();
}

/** Marks that must be findable from any height, so they don't shrink with the map. */
export function drawMark(
  ctx: Ctx,
  kind: "doubt" | "objection" | "new",
  x: number,
  y: number,
  p: Palette,
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (kind === "doubt") {
    const flag = new Path2D("M0 2V-17L12 -13.2 0 -8.6");
    // An edge of the other tone first, so it shows on snow, roofs and signs alike.
    ctx.strokeStyle = p.night ? p.ink : p.cover;
    ctx.lineWidth = 4;
    ctx.stroke(flag);
    ctx.fillStyle = p.alarm;
    ctx.fill(flag);
    ctx.strokeStyle = p.night ? p.cover : p.ink;
    ctx.lineWidth = 1.3;
    ctx.stroke(flag);
  } else if (kind === "objection") {
    // A placard: the house itself has something to say.
    ctx.strokeStyle = p.night ? p.cover : p.ink;
    ctx.lineWidth = 1.3;
    ctx.beginPath();
    ctx.moveTo(0, 2);
    ctx.lineTo(0, -8);
    ctx.stroke();
    ctx.fillStyle = p.night ? p.ink : p.wall;
    ctx.strokeStyle = p.alarm;
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.rect(-6.5, -20, 13, 12);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, -17.2);
    ctx.lineTo(0, -13.4);
    ctx.moveTo(0, -10.8);
    ctx.lineTo(0, -10.7);
    ctx.stroke();
  } else {
    ctx.strokeStyle = p.pen;
    ctx.lineWidth = 1.8;
    for (let i = 0; i < 5; i++) {
      const a = (i / 5) * Math.PI * 2 - 1.4;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * 1.4, -8 + Math.sin(a) * 1.4);
      ctx.lineTo(Math.cos(a) * 5.8, -8 + Math.sin(a) * 5.8);
      ctx.stroke();
    }
  }
  ctx.restore();
}

/** Smoke from a chimney an agent sat by last night. `beat` moves it on, twelve a second. */
export function drawSmoke(
  ctx: Ctx,
  plot: Plot,
  h: House,
  s: Standing,
  p: Palette,
  beat: number,
) {
  const kind = shapeOf(h);
  if (kind === "tower" || s.gone) return;
  const scale = 0.86 + Math.min(1, s.uses / 90) * 0.5;
  const [w, wall, gable, deep] = BODY[kind];
  const x = plot.x + scale * (-(w + deep * 0.8) / 2 + w / 2 + deep * 0.62 + 2);
  const y = plot.y - scale * (wall + gable + deep * 0.21 + 8);
  ctx.strokeStyle = p.night ? p.cover : p.soft;
  ctx.lineWidth = 1.5;
  ctx.lineCap = "round";
  ctx.beginPath();
  const own = hash(h.root) % 100;
  for (let i = 0; i <= 8; i++) {
    const px =
      x + i * 0.9 + Math.sin(i * 0.9 - beat / 7 + own) * (0.6 + i * 0.32);
    if (i === 0) ctx.moveTo(px, y);
    else ctx.lineTo(px, y - i * 2.3);
  }
  ctx.stroke();
}

/** The cat, asleep by the door your agents use most. Now and then the tip of its tail moves. */
export function drawCat(ctx: Ctx, at: Point, p: Palette, beat: number) {
  const tail = beat % 70 < 8 ? Math.sin((beat % 70) * 0.8) * 2 : 0;
  ctx.save();
  ctx.translate(at.x - 6, at.y + 9);
  ctx.lineWidth = 0.9;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.strokeStyle = p.night ? "#0d1219" : p.ink;
  ctx.fillStyle = "#d98c4a";
  // Curled up: a back, two ears, and the tail round the front.
  const cat = new Path2D(
    "M-6.5 0C-8 -5 -3 -7.4 1 -6.4L1.6 -9 3.6 -7 5.6 -9 6.6 -5.6C8 -3 7 0 4.6 0Z",
  );
  ctx.fill(cat);
  ctx.stroke(cat);
  ctx.stroke(
    new Path2D(
      "M2.6 -4.1l1.2 .5M5 -3.6l1.1 -.4M-3.4 -5.6l.8 1.6M-1 -6.2l.6 1.7",
    ),
  );
  for (const [colour, width] of [
    [ctx.strokeStyle, 3.2],
    ["#f3d9b5", 1.6],
  ] as const) {
    ctx.strokeStyle = colour;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(-6, -0.6);
    ctx.quadraticCurveTo(-2, 1.6, 2, 0.2 - tail);
    ctx.stroke();
  }
  ctx.restore();
}

/** The robin. She sits on whatever needs you most. `z` keeps her a readable size. */
export function drawRobin(
  ctx: Ctx,
  x: number,
  y: number,
  p: Palette,
  flying: boolean,
  beat: number,
  left: boolean,
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(left ? -1.15 : 1.15, 1.15);
  ctx.lineWidth = 1.3;
  ctx.lineJoin = "round";
  ctx.strokeStyle = p.night ? "#0d1219" : p.ink;
  ctx.fillStyle = p.night ? "#b5a58f" : "#8c7458";
  if (!flying) {
    ctx.save();
    ctx.strokeStyle = p.night ? p.cover : p.ink;
    ctx.beginPath();
    ctx.moveTo(-1, -3);
    ctx.lineTo(-1.6, 1);
    ctx.moveTo(2, -3);
    ctx.lineTo(2.2, 1);
    ctx.stroke();
    ctx.restore();
  }
  ctx.beginPath();
  ctx.moveTo(-7, -9);
  ctx.lineTo(-15, -6.5);
  ctx.lineTo(-13.5, -4);
  ctx.lineTo(-5, -4.6);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(-8, -8);
  ctx.bezierCurveTo(-6, -15, 0, -21, 6, -19);
  ctx.bezierCurveTo(11, -17.4, 11, -11, 8, -6.4);
  ctx.bezierCurveTo(5, -1.6, -4, -1.4, -8, -8);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = p.night ? "#f08a5d" : "#cf4e2b";
  ctx.beginPath();
  ctx.moveTo(8.4, -17.2);
  ctx.bezierCurveTo(12, -12, 9, -4, 3, -3.6);
  ctx.bezierCurveTo(0.6, -8, 2, -14, 8.4, -17.2);
  ctx.fill();
  ctx.fillStyle = p.night ? "#0d1219" : p.ink;
  ctx.beginPath();
  ctx.arc(5.4, -15.6, 1.1, 0, 7);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(10, -16);
  ctx.lineTo(14, -14.6);
  ctx.lineTo(10, -13.6);
  ctx.fill();
  ctx.fillStyle = p.night ? "#968772" : "#6f5a43";
  ctx.beginPath();
  if (flying) {
    const up = beat % 2 ? -14 : 7;
    ctx.moveTo(-4, -11);
    ctx.lineTo(-8, -10 + up);
    ctx.lineTo(3, -10);
  } else {
    ctx.moveTo(-6.4, -9.4);
    ctx.bezierCurveTo(-2, -14, 3, -11, 0.6, -6);
    ctx.bezierCurveTo(-2, -5, -5, -6, -6.4, -9.4);
  }
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}
