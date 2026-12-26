import { expect, test } from "vitest";
import type { House } from "./data";
import { drawHouse, houseBox } from "./draw";
import { paletteFor } from "./palette";
import type { Standing } from "./state";

/** A canvas that only remembers how far it was drawn on. Light and shadow are ellipses, and don't count. */
function measure() {
  let m = [1, 0, 0, 1, 0, 0] as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const kept: (typeof m)[] = [];
  const box = { x0: 0, y0: 0, x1: 0, y1: 0 };
  const to = (x: number, y: number) => {
    const X = m[0] * x + m[2] * y + m[4];
    const Y = m[1] * x + m[3] * y + m[5];
    box.x0 = Math.min(box.x0, X);
    box.y0 = Math.min(box.y0, Y);
    box.x1 = Math.max(box.x1, X);
    box.y1 = Math.max(box.y1, Y);
  };
  const by = (
    a: number,
    b: number,
    c: number,
    d: number,
    x: number,
    y: number,
  ) => {
    const [A, B, C, D, E, F] = m;
    m = [
      A * a + C * b,
      B * a + D * b,
      A * c + C * d,
      B * c + D * d,
      A * x + C * y + E,
      B * x + D * y + F,
    ];
  };
  const known: Record<string, unknown> = {
    save: () => kept.push(m),
    restore: () => {
      m = kept.pop() ?? m;
    },
    translate: (x: number, y: number) => by(1, 0, 0, 1, x, y),
    scale: (x: number, y: number) => by(x, 0, 0, y, 0, 0),
    rotate: (a: number) =>
      by(Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0),
    moveTo: to,
    lineTo: to,
    arc: (x: number, y: number, r: number) => {
      to(x - r, y - r);
      to(x + r, y + r);
    },
  };
  const ctx = new Proxy(known, {
    get: (o, k: string) => o[k] ?? (() => {}),
    set: () => true,
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, box };
}

test("a house is drawn inside the box that signs keep off", () => {
  const palette = paletteFor(new Date(2026, 6, 1).getTime(), false);
  for (const kind of ["decision", "gotcha", "command", "setup", null])
    for (const versions of [1, 3])
      for (const uses of [0, 200])
        for (const cover of [0, 1, 2, 3])
          for (const root of ["a", "b", "c"]) {
            const h = { root, kind, fenced: true } as House;
            const s = { versions, uses, cover, built: true } as Standing;
            const { ctx, box } = measure();
            drawHouse(ctx, h, s, { x: 0, y: 0 }, "#000000", palette, 1);
            const b = houseBox(h, s, { x: 0, y: 0 });
            expect(box.x0).toBeGreaterThanOrEqual(b.x0);
            expect(box.y0).toBeGreaterThanOrEqual(b.y0);
            expect(box.x1).toBeLessThanOrEqual(b.x1);
            expect(box.y1).toBeLessThanOrEqual(b.y1);
          }
});
