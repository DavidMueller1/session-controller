import { reactive, ref } from "vue";

// The board's colours, editable in Settings → Colours. Each one drives a CSS variable; a few
// more are mixed from them so tints (flashing, parked wash) follow along.
export const THEME_DEFAULTS = {
  bg: "#0c1016",
  panel: "#10151c",
  strip: "#151b23",
  border: "#232b35",
  chip: "#1e2530",
  taxiway: "#090c11",
  taxiLine: "#d9a441",
  text: "#d7dde5",
  textHi: "#e8edf3",
  textDim: "#8b949e",
  textFaint: "#6e7681",
  inflight: "#3fb950",
  holding: "#e0a92e",
  parked: "#e0823c",
  hangar: "#3fa7a3",
  mia: "#7d8590",
  landed: "#4cc38a",
  ok: "#3fb950",
  blue: "#58a6ff",
  red: "#f85149",
  acct: "#c297ff",
};
export type ThemeKey = keyof typeof THEME_DEFAULTS;
export type Theme = Record<ThemeKey, string>;

export const THEME_GROUPS: { title: string; keys: { k: ThemeKey; label: string }[] }[] = [
  {
    title: "Surfaces",
    keys: [
      { k: "bg", label: "Background" },
      { k: "panel", label: "Panels" },
      { k: "strip", label: "Strips" },
      { k: "border", label: "Borders" },
      { k: "chip", label: "Chips" },
      { k: "taxiway", label: "Taxiways" },
      { k: "taxiLine", label: "Taxi lines" },
    ],
  },
  {
    title: "Text",
    keys: [
      { k: "textHi", label: "Titles" },
      { k: "text", label: "Text" },
      { k: "textDim", label: "Secondary" },
      { k: "textFaint", label: "Faint" },
    ],
  },
  {
    title: "Lanes",
    keys: [
      { k: "inflight", label: "In-flight" },
      { k: "holding", label: "Holding" },
      { k: "parked", label: "Parked" },
      { k: "hangar", label: "Hangar" },
      { k: "mia", label: "MIA" },
      { k: "landed", label: "Landed" },
    ],
  },
  {
    title: "Accents",
    keys: [
      { k: "ok", label: "Live / OK" },
      { k: "blue", label: "Links & PRs" },
      { k: "red", label: "Errors" },
      { k: "acct", label: "Second login" },
    ],
  },
];

const HEX = /^#[0-9a-f]{6}$/i;
const clean = (t: Partial<Record<string, unknown>>): Partial<Theme> =>
  Object.fromEntries(Object.entries(t).filter(([k, v]) => k in THEME_DEFAULTS && typeof v === "string" && HEX.test(v))) as Partial<Theme>;

/** only the colours you changed; the rest are the defaults */
export const themeOverrides = ref<Partial<Theme>>({});
export const theme = reactive<Theme>({ ...THEME_DEFAULTS });
/** lane colours for code that needs real values (animations, inline styles) */
export const laneColors = reactive({
  inflight: THEME_DEFAULTS.inflight,
  holding: THEME_DEFAULTS.holding,
  parked: THEME_DEFAULTS.parked,
  hangar: THEME_DEFAULTS.hangar,
  mia: THEME_DEFAULTS.mia,
  landed: THEME_DEFAULTS.landed,
  cold: "#4d5560",
});

/** a real colour between two #rrggbb (pct of a), for code that can't use color-mix() */
export function hexMix(a: string, pct: number, b: string): string {
  const n = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [n(a), n(b)];
  return "#" + x.map((v, i) => Math.round(v * (pct / 100) + y[i] * (1 - pct / 100)).toString(16).padStart(2, "0")).join("");
}

const mix = (a: string, pct: number, b: string) => `color-mix(in srgb, ${a} ${pct}%, ${b})`;

export function applyTheme(): void {
  Object.assign(theme, THEME_DEFAULTS, themeOverrides.value);
  for (const k of ["inflight", "holding", "parked", "hangar", "mia", "landed"] as const) laneColors[k] = theme[k];
  const t = theme;
  const vars: Record<string, string> = {
    "--bg": t.bg,
    "--panel": t.panel,
    "--strip": t.strip,
    "--border": t.border,
    "--border-soft": mix(t.border, 70, t.bg),
    "--chip": t.chip,
    "--taxiway": t.taxiway,
    "--taxi-line": t.taxiLine,
    "--text": t.text,
    "--text-hi": t.textHi,
    "--text-dim": t.textDim,
    "--text-faint": t.textFaint,
    "--green": t.ok,
    "--amber": t.holding,
    "--amber-deep": mix(t.holding, 55, t.bg),
    "--amber-bg": mix(t.holding, 16, t.strip),
    "--parked": t.parked,
    "--parked-bg": mix(t.parked, 13, "transparent"),
    "--blue": t.blue,
    "--red": t.red,
    "--acct": t.acct,
    "--lane-inflight": t.inflight,
    "--lane-hangar": t.hangar,
    "--lane-mia": t.mia,
    "--lane-landed": t.landed,
    "--landed-spine": mix(t.landed, 55, t.bg),
  };
  const root = document.documentElement.style;
  for (const [k, v] of Object.entries(vars)) root.setProperty(k, v);
}

export async function loadTheme(): Promise<void> {
  try {
    const r = (await (await fetch("/api/theme")).json()) as { theme?: Partial<Record<string, unknown>> };
    themeOverrides.value = clean(r.theme ?? {});
  } catch {
    /* keep what we have */
  }
  applyTheme();
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** change one colour (null = back to the default): applies at once, saves shortly after */
export function setThemeColor(k: ThemeKey, v: string | null): void {
  const next = { ...themeOverrides.value };
  if (v && HEX.test(v) && v.toLowerCase() !== THEME_DEFAULTS[k]) next[k] = v.toLowerCase();
  else delete next[k];
  themeOverrides.value = next;
  applyTheme();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void saveTheme(), 400);
}

export function resetTheme(): void {
  themeOverrides.value = {};
  applyTheme();
  void saveTheme();
}

async function saveTheme(): Promise<void> {
  try {
    await fetch("/api/theme", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ theme: themeOverrides.value }) });
  } catch {
    /* applied locally; saved with the next change */
  }
}

// another window (the app vs. a browser tab) may have changed them: pick that up on focus
if (typeof window !== "undefined") window.addEventListener("focus", () => void loadTheme());
