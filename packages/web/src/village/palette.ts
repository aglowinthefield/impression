export interface Palette {
  night: boolean;
  /** What settles on a place nobody visits: snow in winter, ivy the rest of the year. */
  covering: "snow" | "ivy";
  ground: string;
  hollow: string;
  cover: string;
  ink: string;
  soft: string;
  wall: string;
  side: string;
  lane: string;
  water: string;
  print: string;
  tree: string;
  lit: string;
  dark: string;
  pen: string;
  alarm: string;
  roofs: string[];
}

type Look = Omit<Palette, "night" | "covering" | "roofs">;

const winterDay: Look = {
  ground: "#efeee8",
  hollow: "#e2e2dd",
  cover: "#fffefa",
  ink: "#2b2f36",
  soft: "#a5a69f",
  wall: "#f8f4e9",
  side: "#e6dfcd",
  lane: "#e3e0d6",
  water: "#c9d6d9",
  print: "#6d7f90",
  tree: "#7d9484",
  lit: "#f2b63c",
  dark: "#8a8b86",
  pen: "#3049b8",
  alarm: "#b8342c",
};
const winterNight: Look = {
  ground: "#2b3548",
  hollow: "#232c3d",
  cover: "#a3b4c9",
  ink: "#0f141c",
  soft: "#56667f",
  wall: "#5b6780",
  side: "#465169",
  lane: "#374359",
  water: "#1a2434",
  print: "#9fb2c8",
  tree: "#4b675c",
  lit: "#ffcb5c",
  dark: "#1a202b",
  pen: "#a5b1f2",
  alarm: "#ff8a78",
};
const summerDay: Look = {
  ...winterDay,
  ground: "#e6e8d0",
  hollow: "#d6dbbd",
  cover: "#86a35f",
  lane: "#efe6cd",
  print: "#93794f",
  tree: "#6e9160",
};
const summerNight: Look = {
  ...winterNight,
  ground: "#222c2b",
  hollow: "#1c2524",
  cover: "#4d7257",
  lane: "#2f3835",
  print: "#c2ab80",
  tree: "#2f4b3a",
};
const autumnDay: Look = {
  ...summerDay,
  ground: "#efe6d0",
  hollow: "#e2d5b8",
  cover: "#b98a4c",
  tree: "#b8894a",
};
const autumnNight: Look = {
  ...summerNight,
  ground: "#2a2a2d",
  cover: "#7f643f",
  tree: "#59482f",
};

const ROOFS = [
  "#b85c48",
  "#5b7f9b",
  "#c5923a",
  "#6d8b57",
  "#8d6388",
  "#478482",
  "#c0747c",
  "#a5703c",
  "#6a6fa3",
  "#8f8a4a",
  "#a8505f",
  "#577a68",
];

const rgb = (hex: string) =>
  [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
export function mix(a: string, b: string, t: number): string {
  const x = rgb(a);
  const y = rgb(b);
  return `#${x
    .map((v, i) =>
      Math.round(v + ((y[i] ?? 0) - v) * t)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}
function blend(a: Look, b: Look, t: number): Look {
  const out = { ...a };
  for (const k of Object.keys(a) as (keyof Look)[]) out[k] = mix(a[k], b[k], t);
  return out;
}

/** Day of the year on which each season has fully arrived, and its two looks. */
const YEAR: [number, Look, Look][] = [
  [-20, winterDay, winterNight],
  [55, winterDay, winterNight],
  [95, summerDay, summerNight],
  [250, summerDay, summerNight],
  [285, autumnDay, autumnNight],
  [315, autumnDay, autumnNight],
  [340, winterDay, winterNight],
  [420, winterDay, winterNight],
];

/** The land's colours on a date. `night` is the app's dark mode. */
export function paletteFor(t: number, night: boolean): Palette {
  const d = new Date(t);
  const day = (t - new Date(d.getFullYear(), 0, 1).getTime()) / 86_400_000;
  const i = Math.max(
    1,
    YEAR.findIndex(([at]) => at >= day),
  );
  const a = YEAR[i - 1] as (typeof YEAR)[number];
  const b = YEAR[i] as (typeof YEAR)[number];
  const k = Math.max(0, Math.min(1, (day - a[0]) / (b[0] - a[0])));
  const look = blend(night ? a[2] : a[1], night ? b[2] : b[1], k);
  return {
    ...look,
    night,
    covering: day < 75 || day > 327 ? "snow" : "ivy",
    roofs: night ? ROOFS.map((r) => mix(r, "#1a2130", 0.22)) : ROOFS,
  };
}
