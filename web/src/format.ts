import type { Aircraft, ActivityState, Lane } from "./types";
import { hexMix, theme } from "./theme";

interface StateMeta {
  lane: Lane;
  color: string;
  label: string;
}

/** state → lane + control-tower color + badge label */
export const STATE: Record<ActivityState, StateMeta> = {
  working: { lane: "inflight", label: "In-flight", get color() { return theme.inflight; } },
  "needs-input": { lane: "holding", label: "Needs you", get color() { return theme.holding; } },
  error: { lane: "holding", label: "Go-around", get color() { return theme.red; } },
  // archived desktop sessions are done-ish; the Approach lane is now driven by the
  // server's `approach` flag (merged PR), not by this state.
  // the quiet states live in the MIA rail and wear its colour
  "suspected-done": { lane: "mia", label: "Wrapped up", get color() { return theme.mia; } },
  // idle = mid-work but gone quiet → the MIA rail ("lost contact").
  idle: { lane: "mia", label: "MIA", get color() { return theme.mia; } },
  // Cold is no longer a state — it's the Landed overflow (see App.vue). Everything that
  // isn't actively in a lane and isn't landed lives in the MIA rail so nothing vanishes.
  dormant: { lane: "mia", label: "Dormant", get color() { return theme.mia; } },
  unknown: { lane: "mia", label: "Unknown", get color() { return theme.mia; } },
};

export function isMia(a: Aircraft): boolean {
  return a.state === "idle" && !a.landed;
}

/** spine colours from your theme (real values: the taxi animation fades between them) */
export const landedColor = () => hexMix(theme.landed, 55, theme.bg);
export const parkedColor = () => theme.parked;
export const hangarColor = () => theme.hangar;

/** "until …" for a hangar strip: a time today, a weekday this week, else a date */
export function hangarUntil(until: number | null | undefined): string | null {
  if (!until) return null;
  const d = new Date(until);
  const now = new Date();
  const hm = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return hm;
  if (until - now.getTime() < 6 * 86_400_000) return `${d.toLocaleDateString(undefined, { weekday: "short" })} ${hm}`;
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
}

/** hangar presets: back in an hour, tomorrow morning, Monday morning */
export function hangarPresets(now = new Date()): { label: string; until: number | null }[] {
  const at9 = (days: number) => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    d.setHours(9, 0, 0, 0);
    return d.getTime();
  };
  const toMonday = ((8 - now.getDay()) % 7) || 7;
  return [
    { label: "Until it runs again", until: null },
    { label: "For an hour", until: now.getTime() + 3_600_000 },
    { label: "Until tomorrow 9:00", until: at9(1) },
    { label: "Until Monday 9:00", until: at9(toMonday) },
  ];
}

/** the tag for a session under a second Claude login (~/.claude-<name>); null for the default one */
export function accountTag(account: string | null | undefined): string | null {
  return account && account !== "default" ? account.toUpperCase() : null;
}

export function laneOf(a: Aircraft): Lane {
  if (a.state === "working") return "inflight"; // a thinking session is ALWAYS in-flight
  if (a.landed) return "landed"; // human decision (App splits Landed→Cold by what fits on screen)
  if (a.hangar) return "hangar"; // set aside for later, until it works again / its time is up
  if (isParked(a)) return "parked"; // a "needs you" strip you've triaged (added a note) → set aside
  return STATE[a.state]?.lane ?? "mia"; // needs-input/error→holding · everything else quiet→MIA rail
  // NB: approach (merged PR) is no longer a lane — it's a badge (see Strip.vue) that can ride
  // on any strip, e.g. a Holding strip that's also "Approach".
}

/** a "needs you" aircraft you've triaged (added a note) is "parked" — set aside in its own
 *  lane, steady rather than flashing for attention */
export function isParked(a: Aircraft): boolean {
  return (a.state === "needs-input" || a.state === "error") && !!(a.note || a.noteTag) && !a.landed && !a.hangar;
}

export function isFlashing(a: Aircraft): boolean {
  // a strip put away in the hangar waits quietly: no flashing, no notification
  return (a.state === "needs-input" || a.state === "error") && !a.note && !a.noteTag && !a.hangar;
}

export function formatAge(ms: number | null): string {
  if (ms == null || !isFinite(ms)) return "—";
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

/**
 * Build a dev-server link for a port from a per-repo template. `{port}` is substituted;
 * a template with no scheme gets `http://`; empty/null falls back to localhost. A template
 * without `{port}` is treated as a fixed URL (used as-is for every candidate).
 */
export function devUrl(template: string | null | undefined, port: number): string {
  let t = (template ?? "").trim() || "http://localhost:{port}";
  if (!/^https?:\/\//i.test(t)) t = "http://" + t;
  return t.includes("{port}") ? t.replace(/\{port\}/g, String(port)) : t;
}

export function projectName(p: string | null): string {
  if (!p) return "—";
  const parts = p.split("/").filter(Boolean);
  return parts[parts.length - 1] || p;
}

/**
 * A dollar figure at a precision that stays readable across four orders of magnitude:
 * cents for a single session, whole dollars once a lifetime total gets large. Sub-cent
 * amounts round to "<$0.01" rather than to a misleading "$0.00".
 */
export function formatUsd(usd: number | null | undefined): string {
  if (usd == null || !isFinite(usd)) return "—";
  if (usd === 0) return "$0.00";
  if (usd < 0.01) return "<$0.01";
  if (usd < 100) return `$${usd.toFixed(2)}`;
  if (usd < 10_000) return `$${Math.round(usd).toLocaleString()}`;
  return `$${(usd / 1000).toFixed(1)}k`;
}

/** compact token count for the cost breakdown: 12.3k / 4.5M */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** the Claude logo, inline (it takes currentColor) */
export const CLAUDE_MARK = `<svg width="16" height="16" viewBox="0 0 100 100" aria-hidden="true" style="display:block"><path fill="currentColor" d="m19.6 66.5 19.7-11 .3-1-.3-.5h-1l-3.3-.2-11.2-.3L14 53l-9.5-.5-2.4-.5L0 49l.2-1.5 2-1.3 2.9.2 6.3.5 9.5.6 6.9.4L38 49.1h1.6l.2-.7-.5-.4-.4-.4L29 41l-10.6-7-5.6-4.1-3-2-1.5-2-.6-4.2 2.7-3 3.7.3.9.2 3.7 2.9 8 6.1L37 36l1.5 1.2.6-.4.1-.3-.7-1.1L33 25l-6-10.4-2.7-4.3-.7-2.6c-.3-1-.4-2-.4-3l3-4.2L28 0l4.2.6L33.8 2l2.6 6 4.1 9.3L47 29.9l2 3.8 1 3.4.3 1h.7v-.5l.5-7.2 1-8.7 1-11.2.3-3.2 1.6-3.8 3-2L61 2.6l2 2.9-.3 1.8-1.1 7.7L59 27.1l-1.5 8.2h.9l1-1.1 4.1-5.4 6.9-8.6 3-3.5L77 13l2.3-1.8h4.3l3.1 4.7-1.4 4.9-4.4 5.6-3.7 4.7-5.3 7.1-3.2 5.7.3.4h.7l12-2.6 6.4-1.1 7.6-1.3 3.5 1.6.4 1.6-1.4 3.4-8.2 2-9.6 2-14.3 3.3-.2.1.2.3 6.4.6 2.8.2h6.8l12.6 1 3.3 2 1.9 2.7-.3 2-5.1 2.6-6.8-1.6-16-3.8-5.4-1.3h-.8v.4l4.6 4.5 8.3 7.5L89 80.1l.5 2.4-1.3 2-1.4-.2-9.2-7-3.6-3-8-6.8h-.5v.7l1.8 2.7 9.8 14.7.5 4.5-.7 1.4-2.6 1-2.7-.6-5.8-8-6-9-4.7-8.2-.5.4-2.9 30.2-1.3 1.5-3 1.2-2.5-2-1.4-3 1.4-6.2 1.6-8 1.3-6.4 1.2-7.9.7-2.6v-.2H49L43 72l-9 12.3-7.2 7.6-1.7.7-3-1.5.3-2.8L24 86l10-12.8 6-7.9 4-4.6-.1-.5h-.3L17.2 77.4l-4.7.6-2-2 .2-3 1-1 8-5.5Z"/></svg>`;

/** the Session Controller logo (web/public/logo.svg), inline so it takes currentColor */
export const SC_MARK = `<svg viewBox="0 0 1600 1600" fill="currentColor" aria-hidden="true" style="display:block"><polygon points="1276.73 384.36 1182.44 745.15 417.56 745.15 323.27 384.36 532.36 384.36 576.57 538.14 595.38 603.57 1037.04 603.57 1047.39 538.14 634.94 538.14 590.73 384.36 496.92 56.28 1103.06 56.28 1027.96 318.94 800 318.94 800 384.36 1276.73 384.36"/><polygon points="1142.98 785.56 1100.66 956.82 721.1 956.82 800 1201.69 800 1372.45 967.09 1372.45 968.21 1543.72 631.77 1543.72 634.04 1201.69 555.14 956.82 499.34 956.82 457 785.56 1142.98 785.56"/></svg>`;

/** the mini host indicator on a strip: where its session runs or last ran */
export function hostMeta(host: string | null | undefined): { icon: string | null; svg: string | null; label: string } | null {
  if (!host) return null;
  if (host === "app") return { icon: null, svg: SC_MARK, label: "Runs in Session Controller" };
  if (host === "desktop") return { icon: null, svg: CLAUDE_MARK, label: "Claude desktop app" };
  if (host === "iterm") return { icon: "ti-terminal-2", svg: null, label: "iTerm" };
  if (host === "jetbrains") return { icon: "ti-code", svg: null, label: "PhpStorm / JetBrains IDE" };
  const names: Record<string, string> = { terminal: "Terminal", warp: "Warp", ghostty: "Ghostty", kitty: "kitty", wezterm: "WezTerm", alacritty: "Alacritty" };
  return { icon: "ti-terminal", svg: null, label: names[host] ?? host };
}

/** a dev server process still running for a landed strip ("engines on") */
export interface Engine {
  pid: number;
  ports: number[];
  label: string;
  /** a strip whose folder it runs in — the one to ask to stop it */
  owner: string;
  title: string;
}

function enginesOf(a: Aircraft): Engine[] {
  const by = new Map<number, Engine>();
  for (const c of a.devServer?.candidates ?? []) {
    const e = by.get(c.pid) ?? by.set(c.pid, { pid: c.pid, ports: [], label: c.label || c.proc, owner: a.id, title: a.title || "" }).get(c.pid)!;
    e.ports.push(c.port);
  }
  return [...by.values()];
}

/** servers a strip would leave running: the ones no other strip still on the board uses */
export function enginesLeftBy(id: string, all: Aircraft[]): Engine[] {
  const a = all.find((x) => x.id === id);
  if (!a) return [];
  const used = new Set(all.filter((x) => x.id !== id && !x.landed).flatMap((x) => (x.devServer?.candidates ?? []).map((c) => c.pid)));
  return enginesOf(a).filter((e) => !used.has(e.pid));
}

/** servers that only landed strips still have running, one entry per process */
export function orphanEngines(all: Aircraft[]): Engine[] {
  const used = new Set(all.filter((x) => !x.landed).flatMap((x) => (x.devServer?.candidates ?? []).map((c) => c.pid)));
  const out = new Map<number, Engine>();
  for (const a of all) if (a.landed) for (const e of enginesOf(a)) if (!used.has(e.pid) && !out.has(e.pid)) out.set(e.pid, e);
  return [...out.values()];
}

/** stop a dev server through a strip it runs for (the backend only stops servers it found there) */
export async function stopEngine(e: { owner: string; pid: number }): Promise<boolean> {
  try {
    const r = await fetch(`/api/aircraft/${encodeURIComponent(e.owner)}/dev/kill`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pid: e.pid }) });
    return r.ok;
  } catch {
    return false;
  }
}
