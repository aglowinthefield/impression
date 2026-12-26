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
  /** A wall with a lamp on inside. The same as `wall` by day. */
  hearth: string;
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

type Look = Omit<Palette, "night" | "covering" | "roofs" | "hearth">;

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
  ground: "#334160",
  hollow: "#283450",
  cover: "#c6d1e4",
  ink: "#0f141c",
  soft: "#6b7a9a",
  wall: "#76809c",
  side: "#565f7d",
  lane: "#475778",
  water: "#22365a",
  print: "#9aa9c6",
  tree: "#56796a",
  lit: "#ffcb5c",
  dark: "#1f2638",
  pen: "#b9c3ff",
  alarm: "#ff7a63",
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
  ground: "#2c3d40",
  hollow: "#223134",
  cover: "#6b9a70",
  lane: "#43504f",
  print: "#c2ab80",
  tree: "#41684f",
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
  ground: "#3b3844",
  hollow: "#2e2b36",
  cover: "#a8824f",
  lane: "#504b57",
  tree: "#7d6540",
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
    hearth: night ? mix(look.wall, "#ffc98a", 0.5) : look.wall,
    covering: day < 75 || day > 327 ? "snow" : "ivy",
    roofs: night ? ROOFS.map((r) => mix(r, "#1a2130", 0.08)) : ROOFS,
  };
}
