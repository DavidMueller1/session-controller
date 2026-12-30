<script setup lang="ts">
import { computed, onBeforeUnmount, onBeforeUpdate, onMounted, onUpdated, ref, watch } from "vue";
import Strip from "./components/Strip.vue";
import FlightBoard from "./components/FlightBoard.vue";
import Panel from "./components/Panel.vue";
import Overlay from "./components/Overlay.vue";
import LayoutRestore from "./components/LayoutRestore.vue";
import Settings from "./components/Settings.vue";
import Help from "./components/Help.vue";
import Whatsnew from "./components/Whatsnew.vue";
import Clock from "./components/Clock.vue";
import SegNumber from "./components/SegNumber.vue";
import ArcGauge from "./components/ArcGauge.vue";
import Clouds from "./components/Clouds.vue";
import Helicopter from "./components/Helicopter.vue";
import TerminalPanel from "./components/TerminalPanel.vue";
import QuickSwitch from "./components/QuickSwitch.vue";
import NewSession from "./components/NewSession.vue";
import { dockEnabled, loadDockSetting, setTermMode, setupOpen, showTerminal, termId } from "./appTerm";
import { useBoard } from "./useBoard";
import { isDemo } from "./demo";
import { accountTag, laneOf, isFlashing, formatUsd, projectName, type Engine, enginesLeftBy, orphanEngines, stopEngine } from "./format";
import { defaultSkip, fetchLayout, restoreLayout, savedWhen } from "./itermLayout";
import type { Aircraft, CostSummary, LanePartition, PlanUsage, SettingKey } from "./types";

// Compact mode for the menu-bar popover (loaded as /?panel). Renders just the mini-board
// and tells useBoard to stay silent (the full dashboard owns notifications).
const panel = new URLSearchParams(location.search).has("panel");
// Right-edge floating rail (loaded as /?overlay), hosted in a transparent always-on-top
// panel. Also silent — the full dashboard owns notifications.
const overlay = new URLSearchParams(location.search).has("overlay");

const { aircraft, status, health, costs, plans, desktopLayoutChanged, itermOffer, connected, now, version, currentBuild, update, updating, applyUpdate, start, setNote, removeNote, land, unland, open, openHint, notifySupported, notifyEnabled, toggleNotify } = useBoard({ notify: !panel && !overlay });
onMounted(start);

// Cost readout: today's spend leads (it's the number that changes), the running month
// trails it — the figure you'd weigh against a subscription. Deliberately no all-time
// total: it only covers transcripts Claude Code hasn't cleaned up yet, so it reads as a
// precise number while meaning something nobody can state.
// Airbus RMP-style readout: two amber 7-segment windows (TODAY / MONTH). Fixed format
// "####.##" — four integer digits (leading positions blanked → ghost, right-aligned), a
// decimal point, then two decimals. Caps at 9999.99 so the decimal stays put.
function segCost(v: number): string {
  if (!isFinite(v) || v < 0) return "    .  ";
  const [intp, decp] = Math.min(v, 9999.99).toFixed(2).split(".");
  return " ".repeat(Math.max(0, 4 - intp.length)) + intp + "." + decp;
}
// PLAN section: the weekly limit gauge + the extra-usage credits window
const CURRENCY_SIGN: Record<string, string> = { EUR: "€", USD: "$", GBP: "£" };
const creditSignOf = (p: PlanUsage | null) => CURRENCY_SIGN[p?.credits?.currency ?? "USD"] ?? p?.credits?.currency ?? "$";
function planTipFor(p: PlanUsage | null): string {
  if (!p) return "";
  if (!p.hasPlan) return "No Claude plan on this login —\nusage is billed per token (see API).";
  const resets = p.weekResetsAt ? new Date(p.weekResetsAt).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" }) : "unknown";
  const fmt = (v: number) => `${creditSignOf(p)}${v.toFixed(2)}`;
  const c = p.credits;
  const credits = !c ? "" : !c.enabled ? "Extra credits off." : `Extra credits ${fmt(c.used)}${c.limit != null ? ` of ${fmt(c.limit)}` : ""} used this month.`;
  return [`Weekly limit ${Math.round(p.weekPct ?? 0)}% used — resets ${resets}.`, credits].filter(Boolean).join("\n");
}
function costTipFor(c: CostSummary | null, p: PlanUsage | null): string {
  if (!c) return "";
  const parts = [
    p && !p.hasPlan
      ? "Estimated API cost of the tokens —\nno plan on this login, so this is billed."
      : "API-equivalent cost of the tokens —\non a subscription this is not an amount billed.",
    !c.scanned ? "Still scanning the transcript history; earlier days this month may be missing." : "",
    c.unpricedSessions ? `${c.unpricedSessions} session(s) ran on a model with no price on file — both figures are lower bounds.` : "",
  ];
  return parts.filter(Boolean).join(" ");
}

// One PLAN + API pair per Claude account, each hideable in Settings. The default login shows
// both until turned off; another login (~/.claude-<name>) starts hidden.
type Section = "plan" | "api";
const showKey = (kind: Section, id: string) => (id === "default" ? `fc-show-${kind}` : `fc-show-${kind}:${id}`);
const showPrefs = ref<Record<string, boolean>>({});
function isShown(kind: Section, id: string): boolean {
  const k = showKey(kind, id);
  if (k in showPrefs.value) return showPrefs.value[k];
  const v = localStorage.getItem(k);
  return v == null ? id === "default" : v !== "0";
}
function setShown(kind: Section, id: string, v: boolean) {
  const k = showKey(kind, id);
  showPrefs.value = { ...showPrefs.value, [k]: v };
  localStorage.setItem(k, v ? "1" : "0");
}
const accountIds = computed(() => ["default", ...Object.keys({ ...costs.value, ...plans.value }).filter((id) => id !== "default")]);
const headerAccounts = computed(() =>
  accountIds.value.map((id) => {
    const p = plans.value[id] ?? null;
    const c = costs.value[id] ?? null;
    return {
      id,
      tag: accountTag(id),
      plan: isShown("plan", id) ? p : null,
      cost: isShown("api", id) ? c : null,
      planTip: planTipFor(p),
      costTip: costTipFor(c, p),
      sign: creditSignOf(p),
      credits: p?.hasPlan && p.credits ? segCost(p.credits.used) : "    .  ",
      today: c ? segCost(c.today) : "",
      month: c ? segCost(c.month) : "",
    };
  }),
);
const sectionPrefs = computed(() => accountIds.value.map((id) => ({ id, tag: accountTag(id), plan: isShown("plan", id), api: isShown("api", id) })));

// Board layout: the flight-layer (one animated coordinate space) is the default; the
// toggle drops to the simple per-lane list. Only an explicit "0" opts out of flight,
// so a fresh visitor (no stored preference) gets the flight board.
const flight = ref(localStorage.getItem("fc-flight") !== "0");
function toggleFlight() {
  flight.value = !flight.value;
  localStorage.setItem("fc-flight", flight.value ? "1" : "0");
}
// transition debug mode (flight layer only) — client-side lane overrides for testing.
// No visible control now that flight is the default board; toggle it with Shift+D (a dev
// affordance that still works on the built dist, unlike an import.meta.env.DEV gate).
const debug = ref(false);
function onKey(e: KeyboardEvent) {
  if (!e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key.toLowerCase() !== "d") return;
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
  debug.value = !debug.value;
}
onMounted(() => window.addEventListener("keydown", onKey));
onBeforeUnmount(() => window.removeEventListener("keydown", onKey));

// Debug rewrites each overridden aircraft's STATE (not just its position), so EVERYTHING
// downstream reacts: the header split-flap counters roll, strip colours change, and the
// flight-layer animates the moves. Actions are driven from the FlightBoard's debug bar
// (Step/Shuffle/Reset) or by clicking a strip to cycle it.
type DebugState = "working" | "needs-input" | "error" | "parked" | "approach" | "landed" | "mia" | "wrapped";
const DEBUG_STATES: DebugState[] = ["working", "needs-input", "error", "parked", "approach", "landed", "mia", "wrapped"];
const debugOverride = ref<Record<string, DebugState>>({});
watch(debug, (on) => { if (!on) debugOverride.value = {}; });

function applyDebug(a: Aircraft, ds: DebugState): Aircraft {
  const base = { ...a, landed: false, approach: false, note: null };
  switch (ds) {
    case "working": return { ...base, state: "working" };
    case "needs-input": return { ...base, state: "needs-input" };
    case "error": return { ...base, state: "error" };
    case "parked": return { ...base, state: "needs-input", note: "parked (debug)" };
    case "approach": return { ...base, state: "needs-input", approach: true }; // Needs you + Approach badge
    case "landed": return { ...base, state: "needs-input", landed: true };
    case "mia": return { ...base, state: "idle" };
    case "wrapped": return { ...base, state: "suspected-done" };
  }
}
const effectiveAircraft = computed<Aircraft[]>(() =>
  debug.value ? aircraft.value.map((a) => (debugOverride.value[a.id] ? applyDebug(a, debugOverride.value[a.id]) : a)) : aircraft.value,
);

function onDbgCycle(id: string) {
  const cur = debugOverride.value[id];
  const next = DEBUG_STATES[(cur ? DEBUG_STATES.indexOf(cur) + 1 : 0) % DEBUG_STATES.length];
  debugOverride.value = { ...debugOverride.value, [id]: next };
}
function onDbgStep() {
  const list = effectiveAircraft.value;
  if (!list.length) return;
  const a = list[Math.floor(Math.random() * list.length)];
  const opts = DEBUG_STATES.filter((s) => s !== debugOverride.value[a.id]);
  debugOverride.value = { ...debugOverride.value, [a.id]: opts[Math.floor(Math.random() * opts.length)] };
}
function onDbgShuffle() {
  const o: Record<string, DebugState> = {};
  for (const a of aircraft.value) o[a.id] = DEBUG_STATES[Math.floor(Math.random() * DEBUG_STATES.length)];
  debugOverride.value = o;
}
function onDbgReset() { debugOverride.value = {}; }

// Claude service-status banner (from status.claude.com, pushed over the WS)
const statusColor = (s: string): string =>
  s === "major_outage" ? "var(--red)"
  : s === "partial_outage" ? "#f0883e"
  : s === "degraded_performance" ? "var(--amber)"
  : s === "under_maintenance" ? "var(--blue)"
  : "var(--gray)";
const prettyStatus = (s: string) => s.replace(/_/g, " ");
const showStatus = computed(() => {
  const s = status.value;
  return !!s && (s.components.length > 0 || s.incidents.length > 0 || (!!s.indicator && s.indicator !== "none"));
});
// header icon: its colour is the worst state, the dot marks a state you haven't opened yet
const statusLevel = computed<"ok" | "maint" | "minor" | "major">(() => {
  const s = status.value;
  if (!s || !showStatus.value) return "ok";
  const i = s.indicator;
  if (i === "critical" || i === "major" || s.components.some((c) => c.status === "major_outage")) return "major";
  if (i === "minor" || s.components.some((c) => c.status !== "under_maintenance") || s.incidents.length) return "minor";
  return "maint";
});
const statusTip = computed(() => ({ ok: "CLAUDE STATUS · ALL GOOD", maint: "CLAUDE STATUS · MAINTENANCE", minor: "CLAUDE STATUS · DEGRADED", major: "CLAUDE STATUS · OUTAGE" })[statusLevel.value]);
const statusSig = computed(() => {
  const s = status.value;
  if (!s || !showStatus.value) return "";
  return JSON.stringify([s.incidents.map((i) => [i.name, i.status]), s.components.map((c) => [c.name, c.status])]);
});
const statusSeen = ref(localStorage.getItem("fc-status-seen") ?? "");
const statusNews = computed(() => !!statusSig.value && statusSig.value !== statusSeen.value);
const statusOpen = ref(false);
function toggleStatus() {
  statusOpen.value = !statusOpen.value;
  if (statusOpen.value && statusSig.value) {
    statusSeen.value = statusSig.value;
    localStorage.setItem("fc-status-seen", statusSig.value);
  }
}
function closeStatusOutside(e: MouseEvent) {
  if (statusOpen.value && !(e.target as HTMLElement).closest(".status-wrap")) statusOpen.value = false;
}
onMounted(() => window.addEventListener("click", closeStatusOutside));
onBeforeUnmount(() => window.removeEventListener("click", closeStatusOutside));
const statusSev = computed(() => {
  const i = status.value?.indicator;
  return i === "critical" || i === "major" ? "major" : i === "minor" ? "minor" : "info";
});

// Hooks-health banner — only surfaces when the tracking pipeline is degraded/down, so a
// silent regression (e.g. a Claude update rewrites settings.json) becomes visible.
const showHealth = computed(() => !!health.value && health.value.status !== "healthy");
const healthSev = computed(() => (health.value?.status === "down" ? "major" : "minor"));
const healthTitle = computed(() => {
  const h = health.value;
  if (!h) return "";
  const last = h.lastWriteAt ? new Date(h.lastWriteAt).toLocaleTimeString() : "never";
  return `installed: ${h.installedEvents.join(", ") || "none"} · fresh hook writes: ${h.freshWrites} · last: ${last}`;
});

// Which strips leave the board (only landings beyond the kept count) is the server's call,
// so the board renders whatever it sends.
const boardAircraft = computed<Aircraft[]>(() => effectiveAircraft.value);

// header scratchpad search: the board keeps only strips whose title, branch or folder matches
const search = ref("");
const searchEl = ref<HTMLInputElement | null>(null);
const searchTerm = computed(() => search.value.trim().toLowerCase());
const searchedAircraft = computed<Aircraft[]>(() => {
  const q = searchTerm.value;
  if (!q) return boardAircraft.value;
  return boardAircraft.value.filter((a) => [a.title, a.branch, projectName(a.project), accountTag(a.account)].some((f) => f?.toLowerCase().includes(q)));
});
function clearSearch() {
  search.value = "";
  searchEl.value?.blur();
}
function onSlash(e: KeyboardEvent) {
  if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target as HTMLElement | null;
  if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
  e.preventDefault();
  searchEl.value?.focus();
}
onMounted(() => window.addEventListener("keydown", onSlash));
// ⌘K (Ctrl+K): jump to any session by name, folder or branch — also from inside a terminal
const quick = ref(false);
function onQuick(e: KeyboardEvent) {
  if (e.key.toLowerCase() !== "k" || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
  e.preventDefault();
  e.stopPropagation();
  quick.value = !quick.value;
}
function onQuickOpen(id: string) {
  quick.value = false;
  onOpen(id);
}
onMounted(() => window.addEventListener("keydown", onQuick, true));
onBeforeUnmount(() => window.removeEventListener("keydown", onQuick, true));
onBeforeUnmount(() => window.removeEventListener("keydown", onSlash));

// order by when each entered its state, so tool calls / thinking don't reshuffle the
// board — a strip only moves when its state actually changes.
const orderKey = (a: { stateSince?: number | null; lastActivityAt: number | null }) =>
  a.stateSince ?? a.lastActivityAt ?? 0;

// Partition into the five rendered lanes in ONE pass (was five filter+sort passes here, and
// FlightBoard used to re-derive the same five from the same data). Computed once, shared.
const lanes = computed<LanePartition>(() => {
  const p: LanePartition = { inflight: [], holding: [], parked: [], landed: [], mia: [], hangar: [] };
  for (const a of searchedAircraft.value) {
    const l = laneOf(a);
    if (l === "inflight" || l === "holding" || l === "parked" || l === "landed" || l === "mia" || l === "hangar") p[l].push(a);
  }
  p.hangar.sort((x, y) => (y.hangar?.at ?? 0) - (x.hangar?.at ?? 0));
  const byTime = (x: Aircraft, y: Aircraft) => orderKey(y) - orderKey(x);
  p.inflight.sort(byTime);
  p.parked.sort(byTime);
  // the one you just landed comes first, not wherever its last activity puts it
  p.landed.sort((x, y) => (y.landedAt ?? 0) - (x.landedAt ?? 0) || byTime(x, y));
  p.mia.sort(byTime);
  // holding: time order, then the flashing "needs you" ones first (stable sort keeps the time order)
  p.holding.sort(byTime);
  p.holding.sort((a, b) => Number(isFlashing(b)) - Number(isFlashing(a)));
  return p;
});
const inflight = computed(() => lanes.value.inflight);
const mia = computed(() => lanes.value.mia);
const hangar = computed(() => lanes.value.hangar);
const parked = computed(() => lanes.value.parked);
const landed = computed(() => lanes.value.landed);
const holding = computed(() => lanes.value.holding);


// true only when served by the Vite dev server (pnpm ui / dev:live on :5173); false in the
// built bundle the installed app serves — so the DEV badge shows only on a dev board.
const isDev = import.meta.env.DEV && !isDemo;

// Bind the logo URL at runtime rather than `src="/logo.svg"`: a static src makes Vite
// inline the SVG as a data-URI at compile time, and in dev that inlined copy gets cached
// and goes stale when the file changes (the header showed the old logo while the favicon
// updated). A runtime binding is fetched as a plain URL, so it always reflects the file.
const logoUrl = "/logo.svg";

// Easter egg: mouse-interactive smoke over the board. Hidden trigger — click the logo 5×
// in quick succession to toggle it (the counter resets if you pause between clicks).
const cloudsOn = ref(false);
// Easter egg: helicopter that chases the cursor and blasts the clouds aside. Hidden for now
// (work in progress — tuning the flight feel + deciding a trigger).
const heliOn = ref(false);
// keep the layer mounted through its 2s dissipate-out; it emits `faded` when fully gone.
const cloudsMounted = ref(false);
watch(cloudsOn, (on) => { if (on) cloudsMounted.value = true; });
let logoClicks = 0;
let logoTimer: ReturnType<typeof setTimeout> | null = null;
function onLogoClick() {
  logoClicks++;
  if (logoTimer) clearTimeout(logoTimer);
  logoTimer = setTimeout(() => (logoClicks = 0), 1200);
  if (logoClicks >= 5) {
    cloudsOn.value = !cloudsOn.value;
    logoClicks = 0;
    clearTimeout(logoTimer);
  }
}

// iTerm layout of an earlier iTerm run: restore with the preview's defaults, preview, or dismiss
const layoutOpen = ref(false);
const layoutRestoring = ref(false);
async function restoreLayoutNow() {
  const l = await fetchLayout();
  if (!l) return;
  layoutRestoring.value = true;
  if (!(await restoreLayout(l.at, defaultSkip(l)))) layoutOpen.value = true; // let the preview show what failed
  layoutRestoring.value = false;
}
function dismissLayout() {
  const at = itermOffer.value?.at;
  itermOffer.value = null;
  if (at) void fetch("/api/iterm-layout/dismiss", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ at }) });
}
function openLayoutFromSettings() {
  settingsOpen.value = false;
  layoutOpen.value = true;
}

const settingsOpen = ref(false);
// a Settings row to scroll to + highlight when Settings opens from a Help link
const settingsFocus = ref<SettingKey | null>(null);
function openSettingsAt(key: SettingKey) {
  closeHelp();
  settingsFocus.value = key;
  settingsOpen.value = true;
}
const helpOpen = ref(false);
// Open Help automatically on each visit until the user has closed it once (full board only).
function closeHelp() {
  helpOpen.value = false;
  localStorage.setItem("fc-help-seen", "1");
}
onMounted(() => {
  if (!panel && !isDemo && !localStorage.getItem("fc-help-seen")) helpOpen.value = true;
  if (!panel && !overlay) loadLatestLog(); // for the What's-new dot
});

// What's new: a dot on the header icon marks unseen changes (no auto-popup — opening is the
// user's choice). A brand-new install baselines silently, so updates after that light the dot.
const whatsnewOpen = ref(false);
const seenBuild = ref<number | null>(Number(localStorage.getItem("fc-seen-build") ?? "") || null);
// the newest build that actually has a changelog entry — the dot is driven by THIS, not the
// running build, so releases with no log (build bumps only) never light the dot.
const latestLogBuild = ref<number | null>(null);
async function loadLatestLog() {
  try {
    const r = await fetch("/api/changelog");
    const builds = ((await r.json()).entries ?? []).map((e: { build: number | null }) => e.build).filter((b: unknown): b is number => typeof b === "number");
    latestLogBuild.value = builds.length ? Math.max(...builds) : null;
  } catch {
    /* ignore */
  }
}
const hasUnseen = computed(() => latestLogBuild.value != null && seenBuild.value != null && latestLogBuild.value > seenBuild.value);
function closeWhatsnew() {
  whatsnewOpen.value = false;
  if (currentBuild.value != null) {
    seenBuild.value = currentBuild.value;
    localStorage.setItem("fc-seen-build", String(currentBuild.value));
  }
}
let whatsnewChecked = false;
watch(currentBuild, (b) => {
  if (whatsnewChecked || panel || overlay || b == null) return;
  whatsnewChecked = true;
  // a fresh install starts "caught up" (no dot); updates after that light the dot.
  if (localStorage.getItem("fc-seen-build") == null) {
    seenBuild.value = b;
    localStorage.setItem("fc-seen-build", String(b));
  }
});

// cross-column FLIP: measure before patch, tween from old → new screen position. This fires
// on every re-render (incl. the 1s clock tick), so guard it with a signature of the ordered
// strips — when nothing reordered we skip the querySelectorAll + getBoundingClientRect passes
// entirely (which would otherwise force a synchronous layout over every strip each second).
let firstRects = new Map<string, DOMRect>();
const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
const laneSig = () => [inflight.value, holding.value, parked.value, mia.value, landed.value].map((l) => l.map((a) => a.id).join(",")).join("|");
let lastLaneSig = "";
let flipReorder = false;
onBeforeUpdate(() => {
  if (flight.value) return; // the flight-layer handles its own movement
  const sig = laneSig();
  flipReorder = sig !== lastLaneSig;
  lastLaneSig = sig;
  if (!flipReorder) return; // no reorder → don't measure
  firstRects = new Map();
  document.querySelectorAll<HTMLElement>("[data-fid]").forEach((el) => firstRects.set(el.dataset.fid!, el.getBoundingClientRect()));
});
onUpdated(() => {
  if (flight.value || reduceMotion || !flipReorder) return;
  document.querySelectorAll<HTMLElement>("[data-fid]").forEach((el) => {
    const first = firstRects.get(el.dataset.fid!);
    if (!first) return;
    const last = el.getBoundingClientRect();
    const dx = first.left - last.left;
    const dy = first.top - last.top;
    if (dx || dy) el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 450, easing: "cubic-bezier(.2,.7,.2,1)" });
  });
});

// wheel over the landed row scrolls it sideways (vertical wheel → horizontal), so you
// don't need a horizontal gesture to reach older landings.
function onLandedWheel(e: WheelEvent) {
  const el = e.currentTarget as HTMLElement;
  if (el.scrollWidth <= el.clientWidth) return; // nothing to scroll
  if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return; // let native horizontal gestures pass
  el.scrollLeft += e.deltaY;
  e.preventDefault();
}

// v-fade: mask a scroll container's edges, but only on the side(s) that still have
// hidden content — so a scrollable list looks like it continues rather than being cut.
const FADE = 28;
function updateFade(el: HTMLElement) {
  const xOver = el.scrollWidth - el.clientWidth > 1;
  const yOver = el.scrollHeight - el.clientHeight > 1;
  const build = (dir: string, start: boolean, end: boolean) => {
    const stops = [start ? "transparent 0" : "#000 0"];
    if (start) stops.push(`#000 ${FADE}px`);
    if (end) stops.push(`#000 calc(100% - ${FADE}px)`);
    stops.push(end ? "transparent 100%" : "#000 100%");
    return `linear-gradient(to ${dir}, ${stops.join(", ")})`;
  };
  let mask = "";
  // these containers each scroll a single axis — pick whichever actually overflows
  if (xOver && el.scrollWidth - el.clientWidth >= el.scrollHeight - el.clientHeight) {
    mask = build("right", el.scrollLeft > 1, el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  } else if (yOver) {
    mask = build("bottom", el.scrollTop > 1, el.scrollTop + el.clientHeight < el.scrollHeight - 1);
  }
  el.style.setProperty("-webkit-mask-image", mask);
  el.style.setProperty("mask-image", mask);
}
const fadeCleanups = new WeakMap<HTMLElement, () => void>();
const vFade = {
  mounted(el: HTMLElement) {
    const upd = () => updateFade(el);
    el.addEventListener("scroll", upd, { passive: true });
    const ro = new ResizeObserver(upd);
    ro.observe(el);
    fadeCleanups.set(el, () => { el.removeEventListener("scroll", upd); ro.disconnect(); });
    requestAnimationFrame(upd);
  },
  updated(el: HTMLElement) { requestAnimationFrame(() => updateFade(el)); },
  unmounted(el: HTMLElement) { fadeCleanups.get(el)?.(); fadeCleanups.delete(el); },
};

function onSet(id: string, note: string, tag?: string | null) { setNote(id, note, tag ?? null); }
function onRemove(id: string) { removeNote(id); }
// landing a strip whose dev server nobody else uses asks whether to shut that down too
const leftRunning = ref<{ title: string; engines: Engine[] } | null>(null);
let leftTimer: ReturnType<typeof setTimeout> | null = null;
function onLand(id: string) {
  const engines = enginesLeftBy(id, boardAircraft.value);
  land(id);
  if (leftTimer) clearTimeout(leftTimer);
  leftRunning.value = engines.length ? { title: boardAircraft.value.find((a) => a.id === id)?.title || "Session", engines } : null;
  if (engines.length) leftTimer = setTimeout(() => (leftRunning.value = null), 15_000);
}
async function stopEngines(list: Engine[]) {
  leftRunning.value = null;
  for (const e of list) await stopEngine(e);
}
const engines = computed(() => orphanEngines(boardAircraft.value));
function onUnland(id: string) { unland(id); }
// the popover and the overlay have no room for a terminal: theirs opens in a browser tab
setTermMode(panel || overlay ? "tab" : "dock");
if (!panel && !overlay) void loadDockSetting();
function onOpen(id: string) {
  if (aircraft.value.find((a) => a.id === id)?.inApp) showTerminal(id);
  else open(id);
}
// a click on the board's empty space deselects: the dock goes back to its placeholder
function onBoardClick(e: MouseEvent) {
  if (!termId.value) return;
  if ((e.target as HTMLElement).closest(".strip, button, a, input, select, textarea, label, [role=button], .mia-gutter")) return;
  termId.value = null;
}
// the MIA rail folds away (shared with the flight board)
const miaFolded = ref(localStorage.getItem("fc-mia-folded") === "1");
function toggleMia() {
  miaFolded.value = !miaFolded.value;
  localStorage.setItem("fc-mia-folded", miaFolded.value ? "1" : "0");
}
const termAircraft = computed(() => (termId.value ? (aircraft.value.find((a) => a.id === termId.value) ?? null) : null));
// the dock's width, dragged on its left edge
const termW = ref(Number(localStorage.getItem("fc-term-w")) || Math.round(Math.min(1000, Math.max(520, window.innerWidth * 0.45))));
function dragTerm(e: PointerEvent) {
  const startX = e.clientX;
  const startW = termW.value;
  const move = (m: PointerEvent) => (termW.value = Math.round(Math.min(window.innerWidth - 640, Math.max(380, startW + startX - m.clientX))));
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    document.body.style.cursor = "";
    localStorage.setItem("fc-term-w", String(termW.value));
  };
  document.body.style.cursor = "col-resize";
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}
</script>

<template>
  <Panel
    v-if="panel"
    :aircraft="boardAircraft"
    :now="now"
    :connected="connected"
    @set-note="onSet"
    @remove-note="onRemove"
    @land="onLand"
    @unland="onUnland"
    @open="onOpen"
  />
  <Overlay v-else-if="overlay" :aircraft="boardAircraft" :now="now" @open="onOpen" />
  <div v-else class="wrap" :class="{ docked: dockEnabled }">

    <div
      v-if="showHealth && health"
      class="status-bar health-bar"
      :class="'sev-' + healthSev"
      :title="healthTitle"
    >
      <i class="ti ti-webhook"></i>
      <span class="s-desc">{{ health.detail }}</span>
      <span class="s-chips">
        <span
          v-for="e in health.missingRequired"
          :key="e"
          class="s-badge"
          :style="{ color: 'var(--red)', borderColor: 'var(--red)' }"
        >missing: {{ e }}</span>
      </span>
      <span class="s-link">{{ health.installedEvents.length }} hook{{ health.installedEvents.length === 1 ? '' : 's' }} wired</span>
    </div>

    <!-- Claude changed where it keeps desktop sessions: still tracked (full scan), but slower -->
    <div v-if="desktopLayoutChanged" class="status-bar health-bar sev-minor">
      <i class="ti ti-folder-search"></i>
      <span class="s-desc">
        Claude has changed how it stores desktop-app sessions. They're still tracked, using a slower full
        scan that drains more battery. An update of Session Controller should fix this.
      </span>
    </div>

    <!-- a newer build is on `main`; the app applies it at startup, so prompt a restart -->
    <div v-if="update.available" class="status-bar sev-info">
      <i class="ti ti-arrow-up-circle"></i>
      <span class="s-desc">Update available{{ update.latest ? ' — ' + update.latest.pretty : '' }}</span>
      <button class="s-action" :disabled="updating" @click="applyUpdate">{{ updating ? 'Updating…' : 'Update now' }}</button>
    </div>

    <!-- iTerm (or the Mac) restarted since the last saved layout -->
    <div v-if="itermOffer" class="status-bar sev-info">
      <i class="ti ti-app-window"></i>
      <span class="s-desc">
        iTerm layout from {{ savedWhen(itermOffer.at) }}: {{ itermOffer.windows }} window{{ itermOffer.windows === 1 ? "" : "s" }},
        {{ itermOffer.tabs }} tab{{ itermOffer.tabs === 1 ? "" : "s" }}, {{ itermOffer.claude }} with Claude
      </span>
      <span class="s-acts">
        <button class="s-action" :disabled="layoutRestoring" @click="restoreLayoutNow">{{ layoutRestoring ? "Restoring…" : "Restore" }}</button>
        <button class="s-action s-quiet" @click="layoutOpen = true">Preview</button>
        <button class="s-x" aria-label="Dismiss" @click="dismissLayout"><i class="ti ti-x"></i></button>
      </span>
    </div>

    <!-- a click that could not be routed (session gone, host never recorded) -->
    <div v-if="openHint" class="status-bar sev-info">
      <i class="ti ti-app-window"></i>
      <span class="s-desc">{{ openHint }}</span>
    </div>

    <header>
      <div class="brand">
        <img :src="logoUrl" class="brand-logo" alt="" @click="onLogoClick" />
        <span class="name"><span class="w1">Session</span><span class="w2">Controller</span></span>
        <span v-if="isDev" class="dev-badge" title="Development build (Vite dev server) — not the installed app">DEV</span>
      </div>
      <div class="stats">
        <span class="rmp-field search-field">
        <span class="rmp-cap rmp-cap-sect">SEARCH</span>
        <label class="scratchpad" :class="{ active: searchTerm }">
          <span class="sp-prompt" aria-hidden="true">&gt;</span>
          <input
            ref="searchEl"
            v-model="search"
            class="sp-input"
            type="text"
            spellcheck="false"
            autocomplete="off"
            aria-label="Search strips by title, branch or folder"
            @keydown.esc="clearSearch"
          />
          <span v-if="searchTerm" class="sp-count">{{ searchedAircraft.length }}/{{ boardAircraft.length }}</span>
          <button v-if="searchTerm" class="sp-clear" aria-label="Clear search" @click.prevent="clearSearch"><i class="ti ti-x"></i></button>
          <span v-else class="sp-key" aria-hidden="true">/</span>
        </label>
        </span>
        <template v-for="h in headerAccounts" :key="h.id">
        <template v-if="h.tag && (h.plan || h.cost)">
          <span class="hdr-div" aria-hidden="true"></span>
          <span class="acct-chip acct-tag" :title="`${h.id} Claude account`"><i class="ti ti-user"></i>{{ h.tag.toLowerCase() }}</span>
        </template>
        <span v-if="h.plan && !h.tag" class="hdr-div" aria-hidden="true"></span>
        <span v-if="h.plan" class="stat plan" :class="{ 'no-plan': !h.plan.hasPlan }" :data-tip="h.planTip">
          <span class="rmp">
            <span class="rmp-field">
              <span class="rmp-cap">WEEK</span>
              <ArcGauge :pct="h.plan.hasPlan ? h.plan.weekPct : null" :severity="h.plan.weekSeverity" />
            </span>
            <span class="rmp-sect">PLAN</span>
            <span class="rmp-field">
              <span class="rmp-cap">CREDITS</span>
              <span class="rmp-window"><SegNumber :value="h.credits" /><span class="rmp-cur">{{ h.sign }}</span></span>
            </span>
          </span>
          <!-- an inoperative-instrument placard over the whole section when there is no plan -->
          <button v-if="!h.plan.hasPlan" class="inop" aria-label="No plan — hide this section" @click="setShown('plan', h.id, false)">
            <span class="inop-face">NO PLAN</span><span class="inop-face inop-hover">HIDE?</span>
          </button>
        </span>
        <span v-if="h.cost && (!h.tag || h.plan)" class="hdr-div" aria-hidden="true"></span>
        <span v-if="h.cost" class="stat cost" :class="{ 'cost-partial': !h.cost.scanned || h.cost.unpricedSessions > 0 }" :data-tip="h.costTip">
          <span class="rmp">
            <span class="rmp-field">
              <span class="rmp-cap">TODAY</span>
              <span class="rmp-window"><SegNumber :value="h.today" /><span class="rmp-cur">$</span></span>
            </span>
            <span class="rmp-sect">API</span>
            <span class="rmp-field">
              <span class="rmp-cap">MONTH</span>
              <span class="rmp-window"><SegNumber :value="h.month" /><span class="rmp-cur">$</span></span>
            </span>
            <span v-if="!h.cost.scanned || h.cost.unpricedSessions > 0" class="cost-approx">*</span>
          </span>
        </span>
        </template>
        <span class="hdr-div" aria-hidden="true"></span>
        <button v-if="dockEnabled" class="bell" data-tip="NEW SESSION" aria-label="New session" @click="setupOpen = true">
          <i class="ti ti-plus"></i>
        </button>
        <!-- Claude service status: the icon's colour is the state, a dot marks news you haven't opened -->
        <span class="status-wrap">
          <button
            class="bell status-btn"
            :class="'st-' + statusLevel"
            :data-tip="statusOpen ? undefined : statusTip"
            :aria-label="'Claude service status: ' + statusTip.toLowerCase()"
            :aria-expanded="statusOpen"
            @click="toggleStatus"
          >
            <i class="ti ti-activity-heartbeat"></i>
            <span v-if="statusNews" class="wn-dot st-dot"></span>
          </button>
          <div v-if="statusOpen" class="status-pop" :class="'st-' + statusLevel">
            <div class="sp-h">
              <i class="ti" :class="statusLevel === 'ok' ? 'ti-circle-check' : 'ti-alert-triangle'"></i>
              <span>{{ statusLevel === "ok" ? "All Claude systems operational" : status?.description || "Claude service status" }}</span>
            </div>
            <a v-for="inc in status?.incidents ?? []" :key="inc.name" class="sp-inc" :href="inc.url" target="_blank" rel="noreferrer">
              <span class="sp-inc-name">{{ inc.name }}</span>
              <span class="sp-inc-st">{{ prettyStatus(inc.status) }} · {{ inc.impact }}</span>
            </a>
            <div v-if="status?.components.length" class="s-chips">
              <span v-for="c in status.components" :key="c.name" class="s-badge" :style="{ color: statusColor(c.status), borderColor: statusColor(c.status) }">{{ c.name }} · {{ prettyStatus(c.status) }}</span>
            </div>
            <a class="sp-link" :href="status?.url ?? 'https://status.claude.com'" target="_blank" rel="noreferrer">
              status.claude.com <i class="ti ti-external-link"></i>
              <span v-if="status" class="sp-when">updated {{ new Date(status.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }}</span>
            </a>
          </div>
        </span>
        <button class="bell wn-btn" data-tip="WHAT'S NEW" aria-label="What's new" @click="whatsnewOpen = true">
          <i class="ti ti-sparkles"></i>
          <span v-if="hasUnseen" class="wn-dot"></span>
        </button>
        <button class="bell help-btn" data-tip="HELP · READING THE BOARD" aria-label="Help" @click="helpOpen = true">?</button>
        <button class="bell" data-tip="SETTINGS" aria-label="Settings" @click="settingsOpen = true">
          <i class="ti ti-settings"></i>
        </button>
        <span class="hdr-div" aria-hidden="true"></span>
        <span class="dot" :style="{ color: connected ? 'var(--green)' : 'var(--red)' }">
          <i class="ti ti-circle-filled"></i>{{ connected ? "live" : "reconnecting" }}
        </span>
        <Clock class="mono clock" />
      </div>
    </header>

    <div class="work">
    <div class="work-board" @click="onBoardClick">
    <FlightBoard
      v-if="flight"
      :lanes="lanes"
      :narrow="dockEnabled"
      :now="now"
      :debug="debug"
      @set-note="onSet"
      @remove-note="onRemove"
      @land="onLand"
      @unland="onUnland"
      @open="onOpen"
      @dbg-cycle="onDbgCycle"
      @dbg-step="onDbgStep"
      @dbg-shuffle="onDbgShuffle"
      @dbg-reset="onDbgReset"
      :engines="engines"
      @stop-engines="stopEngines"
    />

    <div v-if="!flight" class="board">
      <!-- LEFT RAIL: MIA — every quiet, non-landed session (lost contact / dormant / done-ish) -->
      <aside v-if="mia.length || hangar.length" class="mia-rail" :class="{ folded: miaFolded }">
        <button class="rail-h" :title="miaFolded ? 'Show MIA' : 'Fold MIA away'" @click="toggleMia">
          <i class="ti" :class="miaFolded ? 'ti-chevron-right' : 'ti-chevron-left'"></i><span class="rail-t">MIA — lost contact</span> <span class="n">{{ mia.length }}</span>
        </button>
        <div v-if="!miaFolded" class="rail-sub"><i class="ti ti-building-warehouse"></i> Hangar <span class="n">{{ hangar.length }}</span></div>
        <div v-if="!miaFolded" v-fade class="rail-stack hangar-stack">
          <Strip v-for="a in hangar" :key="a.id" :aircraft="a" :now="now" @set-note="onSet" @remove-note="onRemove" @land="onLand" @unland="onUnland" @open="onOpen" />
        </div>
        <div v-if="!miaFolded" class="rail-sub">MIA <span class="n">{{ mia.length }}</span></div>
        <div v-if="!miaFolded" v-fade class="rail-stack">
          <Strip v-for="a in mia" :key="a.id" :aircraft="a" :now="now" @set-note="onSet" @remove-note="onRemove" @land="onLand" @unland="onUnland" @open="onOpen" />
        </div>
      </aside>

      <div class="main">
        <div class="band-h"><i class="ti ti-plane-inflight"></i>In-flight <span class="n">{{ inflight.length }}</span></div>
        <div v-fade class="band inflight-band">
          <Strip v-for="a in inflight" :key="a.id" :aircraft="a" :now="now" @set-note="onSet" @remove-note="onRemove" @land="onLand" @unland="onUnland" @open="onOpen" />
          <div v-if="!inflight.length" class="empty">no active sessions</div>
        </div>

        <!-- flexible middle: holding / parked absorb the height and scroll internally -->
        <div class="lanes">
          <section class="lane holding-lane">
            <div class="lane-h"><i class="ti ti-circle-filled" style="color: var(--amber)"></i>Holding <span class="n">{{ holding.length }}</span></div>
            <div v-fade class="stack">
              <Strip v-for="a in holding" :key="a.id" :aircraft="a" :now="now" @set-note="onSet" @remove-note="onRemove" @land="onLand" @unland="onUnland" @open="onOpen" />
              <div v-if="!holding.length" class="empty">clear</div>
            </div>
          </section>

          <section class="lane">
            <div class="lane-h"><i class="ti ti-circle-filled" style="color: var(--parked)"></i>Parked <span class="n">{{ parked.length }}</span></div>
            <div v-fade class="stack">
              <Strip v-for="a in parked" :key="a.id" :aircraft="a" :now="now" @set-note="onSet" @remove-note="onRemove" @land="onLand" @unland="onUnland" @open="onOpen" />
              <div v-if="!parked.length" class="empty">clear</div>
            </div>
          </section>
        </div>

        <!-- LANDED: one row of the most recent landings (the server keeps the newest N) -->
        <div v-if="landed.length" class="landed-region">
          <div class="band-h landed-h">
            <i class="ti ti-plane-arrival"></i>Landed <span class="n">{{ landed.length }}</span>
          </div>
          <div v-fade class="band landed-band" @wheel="onLandedWheel">
            <Strip v-for="a in landed" :key="a.id" :aircraft="a" :now="now" @set-note="onSet" @remove-note="onRemove" @land="onLand" @unland="onUnland" @open="onOpen" />
          </div>
        </div>
      </div>
    </div>
    </div>
    <div v-if="leftRunning" class="left-running" role="alertdialog" aria-label="Dev server still running">
      <span class="beacon" aria-hidden="true"></span>
      <span><b>{{ leftRunning.title }}</b> landed · its dev server <span class="mono">{{ leftRunning.engines.flatMap((e) => e.ports).map((p) => ":" + p).join(" ") }}</span> is still running</span>
      <button class="lr-stop" @click="stopEngines(leftRunning.engines)"><i class="ti ti-player-stop"></i>Stop it</button>
      <button class="lr-keep" @click="leftRunning = null">Keep running</button>
    </div>
    <QuickSwitch v-if="quick" :aircraft="boardAircraft" @open="onQuickOpen" @close="quick = false" />
    <div v-if="dockEnabled" class="term-dock" :style="{ width: termW + 'px' }">
      <div class="term-grip" title="Drag to resize" @pointerdown.prevent="dragTerm"></div>
      <NewSession v-if="setupOpen" :accounts="accountIds" @close="setupOpen = false" />
      <TerminalPanel v-else-if="termId" :id="termId" :aircraft="termAircraft" @close="termId = null" />
      <div v-else class="dock-empty">
        <img :src="logoUrl" class="dock-logo" alt="" />
        <p>Click a strip with the Session Controller mark to open its terminal here, or start a new session.</p>
        <button class="dock-new" @click="setupOpen = true"><i class="ti ti-plus"></i> New session</button>
      </div>
    </div>
    </div>

    <Settings
      v-if="settingsOpen"
      :focus="settingsFocus"
      :flight="flight"
      :notify-supported="notifySupported"
      :notify-enabled="notifyEnabled"
      :sections="sectionPrefs"
      :version="version"
      @toggle-flight="toggleFlight"
      @toggle-notify="toggleNotify"
      @toggle-section="(kind, id) => setShown(kind, id, !isShown(kind, id))"
      @open-layout="openLayoutFromSettings"
      @close="(settingsOpen = false), (settingsFocus = null)"
    />
    <LayoutRestore v-if="layoutOpen" @close="layoutOpen = false" />
    <Help v-if="helpOpen" @close="closeHelp" @open-settings="openSettingsAt" />
    <Whatsnew v-if="whatsnewOpen" :since-build="seenBuild" @close="closeWhatsnew" />
    <div v-if="version" class="version-tag">{{ version }}</div>
    <Clouds v-if="cloudsMounted" :active="cloudsOn" @faded="cloudsMounted = false" />
    <Helicopter v-if="heliOn" />
  </div>
</template>

<style scoped>
.left-running { position: fixed; left: 50%; bottom: 64px; transform: translateX(-50%); z-index: 55; display: flex; align-items: center; gap: 12px; padding: 10px 12px 10px 14px; background: var(--panel); border: 0.5px solid var(--border); border-radius: 10px; box-shadow: 0 14px 40px rgba(0, 0, 0, 0.5); font-size: 12.5px; color: var(--text-dim); max-width: calc(100vw - 32px); animation: strip-in 0.2s ease; }
.left-running b { color: var(--text-hi); font-weight: 600; }
.left-running .beacon { width: 7px; height: 7px; border-radius: 50%; background: var(--green); flex: none; animation: lr-beacon 2.4s ease-in-out infinite; }
@keyframes lr-beacon { 0%, 100% { opacity: 0.4; } 50% { opacity: 1; } }
.lr-stop, .lr-keep { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: 7px; white-space: nowrap; }
.lr-stop { background: rgba(255, 255, 255, 0.07); color: var(--text-hi); }
.lr-stop:hover { background: rgba(255, 255, 255, 0.12); }
.lr-keep { color: var(--text-faint); }
.lr-keep:hover { color: var(--text-dim); }
.lr-stop:focus-visible, .lr-keep:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) { .left-running .beacon { animation: none; opacity: 1; } }

/* header and banners span the window; the board alone keeps its max width */
.wrap { height: 100dvh; padding: 14px 16px 16px; display: flex; flex-direction: column; overflow: hidden; }
.work { flex: 1; min-height: 0; width: 100%; max-width: 1600px; margin: 0 auto; display: flex; gap: 12px; }
/* the terminal docks beside the board: use the whole window, Holding gets narrower */
.docked .work { max-width: none; }
.docked .lanes { grid-template-columns: 1fr 1fr; }
.work-board { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.term-dock { flex: none; position: relative; display: flex; flex-direction: column; min-height: 0; padding-top: 12px; }
.term-dock > .tp, .term-dock > .ns-panel, .term-dock > .dock-empty { flex: 1; }
.dock-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; padding: 24px; border: 0.5px dashed var(--border); border-radius: 10px; background: rgba(255, 255, 255, 0.012); text-align: center; }
.dock-logo { width: 56px; height: 56px; opacity: 0.5; }
.dock-empty p { margin: 0; max-width: 300px; font-size: 12px; line-height: 1.5; color: var(--text-faint); }
.dock-new { display: inline-flex; align-items: center; gap: 6px; padding: 7px 14px; border-radius: 7px; border: 0.5px solid var(--green); background: none; color: var(--green); font-size: 12.5px; cursor: pointer; }
.dock-new:hover { background: rgba(63, 185, 80, 0.08); }
.term-grip { position: absolute; left: -8px; top: 12px; bottom: 0; width: 8px; cursor: col-resize; }

/* Claude service-status banner (only shown when something is not operational) */
.status-bar { flex: none; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; text-decoration: none; margin-bottom: 8px; padding: 6px 12px; border-radius: 8px; font-size: 12px; border: 0.5px solid; }
.status-bar.sev-minor { background: rgba(224, 169, 46, 0.09); border-color: rgba(224, 169, 46, 0.35); }
.status-bar.sev-major { background: rgba(248, 81, 73, 0.1); border-color: rgba(248, 81, 73, 0.4); }
.status-bar.sev-info { background: rgba(88, 166, 255, 0.09); border-color: rgba(88, 166, 255, 0.3); }
.status-bar > i { font-size: 14px; color: var(--amber); }
.status-bar.sev-major > i { color: var(--red); }
.status-bar.sev-info > i { color: var(--blue); }
.s-desc { font-weight: 600; color: var(--text-hi); }
.s-chips { display: flex; gap: 6px; flex-wrap: wrap; }
.s-badge { font-size: 11px; border: 0.5px solid; border-radius: 6px; padding: 0 6px; white-space: nowrap; }
.s-link { margin-left: auto; color: var(--text-dim); display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.s-link i { font-size: 12px; }
.s-action { all: unset; margin-left: auto; cursor: pointer; font-size: 11px; font-weight: 600; color: var(--blue); border: 0.5px solid color-mix(in srgb, var(--blue) 50%, transparent); border-radius: 6px; padding: 3px 10px; white-space: nowrap; }
.s-action:hover { background: color-mix(in srgb, var(--blue) 15%, transparent); }
.s-action:disabled { opacity: 0.6; cursor: default; }
.s-acts { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; }
.s-acts .s-action { margin-left: 0; }
.s-action.s-quiet { color: var(--text-dim); border-color: var(--border); }
.s-action.s-quiet:hover { color: var(--text-hi); background: rgba(255, 255, 255, 0.05); }
.s-x { all: unset; cursor: pointer; display: inline-flex; padding: 3px; border-radius: 5px; color: var(--text-faint); font-size: 13px; }
.s-x:hover { color: var(--text-dim); background: rgba(255, 255, 255, 0.07); }
.stat.cost { display: inline-flex; align-items: center; cursor: help; }
/* Airbus RMP: two equal amber 7-segment windows, each with a caption above (like ACTIVE / STBY) */
.rmp { display: inline-flex; align-items: baseline; gap: 6px; font-size: 15px; line-height: 1; }
.rmp-field {
  display: inline-flex; flex-direction: column; align-items: center; gap: 3px;
  --seg-on: #ffb020; --seg-off: rgba(255, 176, 32, 0.09); --seg-glow: rgba(255, 176, 32, 0.8);
}
.rmp-cap { font: 700 6.5px/1 ui-monospace, "SF Mono", monospace; letter-spacing: 0.2em; text-indent: 0.2em; color: rgba(214, 198, 168, 0.75); }
.rmp-window {
  display: inline-flex; align-items: center; gap: 3px; padding: 3px 7px; border-radius: 3px; background: #07090b;
  box-shadow: inset 0 1px 4px rgba(0, 0, 0, 0.85), 0 0 0 0.5px rgba(255, 176, 32, 0.14);
}
/* fixed currency mark trailing the digits, in the same amber glow */
.rmp-cur { font: 700 0.72em/1 ui-monospace, "SF Mono", monospace; color: var(--seg-on, #ffb020); filter: drop-shadow(0 0 1.1px var(--seg-glow, rgba(255, 176, 32, 0.85))); }
/* a total that's still being backfilled, or missing a model's price, is a lower bound —
   mark it rather than letting it read as exact */
.stat.cost-partial { opacity: 0.75; }
.cost-approx { align-self: flex-end; margin-left: 1px; opacity: 0.7; }
/* section placard between a section's two instruments (API / PLAN): the captions' style a size up,
   sitting up on the caption row. Zero-width and centred, it overflows evenly into the free caption
   space on both sides, so the two windows close in to just the flex gaps. `.rmp` aligns on
   baselines — each field's first line is its caption — so the label sits on the captions' baseline
   in any font. Line-height 0 keeps the bigger text from making the row taller than its captions. */
.rmp-sect { transform: translateY(-1px); width: 0; display: flex; justify-content: center; white-space: nowrap; font: 700 8.5px/0 ui-monospace, "SF Mono", monospace; letter-spacing: 0.2em; text-indent: 0.2em; color: rgba(214, 198, 168, 0.75); }
/* the search box's caption, set like the API / PLAN placards; a 6.5px line box (the captions')
   keeps the box itself on the displays' row */
.rmp-cap-sect { font-size: 8.5px; line-height: 6.5px; transform: translateY(-1.5px); }
.stat.plan { display: inline-flex; align-items: center; cursor: help; }
/* which login the PLAN/API sections after it belong to — same tag as on its strips */
.acct-tag { align-self: center; }
.stat.plan.no-plan .rmp { opacity: 0.35; filter: grayscale(1); }
/* INOP placard: the tape sticker maintenance slaps on an inoperative instrument. Hovering offers
   to hide the section (both faces share one grid cell, so the sticker keeps its size). */
.inop {
  all: unset; position: absolute; left: 50%; top: 55%; transform: translate(-50%, -50%) rotate(-5deg); cursor: pointer;
  display: grid; font: 800 9px/1 ui-monospace, "SF Mono", monospace; letter-spacing: 0.18em; text-indent: 0.18em; white-space: nowrap;
  color: #1a1404; background: #f2c230; padding: 4px 9px; border-radius: 2px; border: 0.5px solid rgba(0, 0, 0, 0.4);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.6); transition: background 0.12s ease;
}
.inop-face { grid-area: 1 / 1; text-align: center; }
.inop-hover, .inop:hover .inop-face { visibility: hidden; }
.inop:hover .inop-hover { visibility: visible; }
.inop:hover { background: #ffd54a; }

header { flex: none; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; padding-bottom: 10px; border-bottom: 1px solid var(--border-soft); }
.brand { display: flex; align-items: center; gap: 9px; }
.brand-logo { width: 26px; height: 26px; display: block; }
/* only rendered under the Vite dev server (pnpm ui / dev:live) — flags a non-installed board */
.dev-badge {
  font-family: ui-monospace, "SF Mono", Menlo, monospace;
  font-size: 10px; font-weight: 700; letter-spacing: 0.08em;
  color: var(--bg); background: var(--amber);
  padding: 2px 6px; border-radius: 5px; line-height: 1;
  box-shadow: 0 0 8px color-mix(in srgb, var(--amber) 55%, transparent);
}
/* airport-signage wordmark: wide tracking + a light/bold weight pairing (transit-brand look) */
.name { display: inline-flex; align-items: baseline; gap: 0.5em; font-family: "Helvetica Neue", Helvetica, Arial, sans-serif; text-transform: uppercase; font-size: 15px; line-height: 1; }
.name .w1 { font-weight: 300; letter-spacing: 0.34em; color: var(--text-dim); }
.name .w2 { font-weight: 700; letter-spacing: 0.34em; color: var(--text-hi); }
.stats { display: flex; align-items: center; gap: 14px; font-size: 12px; color: var(--text-dim); }
.stats b { font-weight: 500; }
.hdr-div { width: 1px; height: 15px; background: var(--border); flex: none; }
.stat { display: inline-flex; align-items: center; gap: 6px; }
.dot { display: inline-flex; align-items: center; gap: 5px; }
.dot i { font-size: 8px; }
.clock { color: var(--text-faint); }
.bell { all: unset; cursor: pointer; display: inline-flex; align-items: center; padding: 3px; border-radius: 6px; color: var(--text-faint); font-size: 14px; }
.bell:hover { background: rgba(255, 255, 255, 0.08); color: var(--text-dim); }
.bell.on { color: var(--amber); }
.status-wrap { position: relative; display: inline-flex; }
.status-btn { position: relative; }
.status-btn.st-ok { color: color-mix(in srgb, var(--green) 70%, var(--text-faint)); }
.status-btn.st-maint { color: var(--blue); }
.status-btn.st-minor { color: var(--amber); }
.status-btn.st-major { color: var(--red); }
.status-btn.st-major .st-dot { background: var(--red); box-shadow: 0 0 5px color-mix(in srgb, var(--red) 70%, transparent); }
.status-pop { position: absolute; top: calc(100% + 8px); right: -8px; z-index: 50; width: 340px; display: flex; flex-direction: column; gap: 10px; padding: 12px; background: var(--panel); border: 0.5px solid var(--border); border-radius: 10px; box-shadow: 0 14px 44px rgba(0, 0, 0, 0.5); font-size: 12px; }
.sp-h { display: flex; align-items: center; gap: 8px; font-weight: 600; color: var(--text-hi); }
.status-pop.st-ok .sp-h i { color: var(--green); }
.status-pop.st-maint .sp-h i { color: var(--blue); }
.status-pop.st-minor .sp-h i { color: var(--amber); }
.status-pop.st-major .sp-h i { color: var(--red); }
.sp-inc { display: flex; flex-direction: column; gap: 3px; padding: 8px 10px; border-radius: 7px; background: rgba(255, 255, 255, 0.03); text-decoration: none; }
.sp-inc:hover { background: rgba(255, 255, 255, 0.06); }
.sp-inc-name { color: var(--text); line-height: 1.4; }
.sp-inc-st { font-size: 11px; color: var(--text-faint); }
.sp-link { display: flex; align-items: center; gap: 5px; color: var(--blue); text-decoration: none; font-size: 11.5px; }
.sp-link:hover { text-decoration: underline; }
.sp-when { margin-left: auto; color: var(--text-faint); }
.wn-btn { position: relative; }
.wn-dot { position: absolute; top: 1px; right: 1px; width: 6px; height: 6px; border-radius: 50%; background: var(--amber); box-shadow: 0 0 5px color-mix(in srgb, var(--amber) 70%, transparent); }

/* MCDU scratchpad — the line pilots type entries into: phosphor green on a dark CRT. Captioned and
   sized like the RMP windows (22.2px = a 7-segment window) so it sits on the same row as the displays. */
.scratchpad {
  display: inline-flex; align-items: center; gap: 6px; width: 190px; height: 22.2px; box-sizing: border-box; padding: 0 8px; border-radius: 4px; cursor: text;
  font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace; font-size: 10.5px; letter-spacing: 0.16em; text-transform: uppercase;
  color: #5ef0a0; background: #04080c; border: 0.5px solid rgba(94, 240, 160, 0.28);
  box-shadow: inset 0 0 10px rgba(94, 240, 160, 0.05); transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.scratchpad:focus-within, .scratchpad.active { border-color: rgba(94, 240, 160, 0.6); box-shadow: inset 0 0 10px rgba(94, 240, 160, 0.1), 0 0 8px rgba(94, 240, 160, 0.15); }
.sp-prompt { opacity: 0.7; text-shadow: 0 0 6px rgba(94, 240, 160, 0.55); }
.sp-input { all: unset; flex: 1; min-width: 0; font: inherit; letter-spacing: inherit; text-transform: inherit; color: inherit; caret-color: #5ef0a0; text-shadow: 0 0 6px rgba(94, 240, 160, 0.55); }
.sp-input::placeholder { color: rgba(94, 240, 160, 0.35); text-shadow: none; }
.sp-key { font-size: 9px; line-height: 1; padding: 2px 4px; border: 0.5px solid rgba(94, 240, 160, 0.3); border-radius: 3px; opacity: 0.6; }
.sp-count { font-size: 9px; opacity: 0.75; white-space: nowrap; }
.sp-clear { all: unset; cursor: pointer; display: inline-flex; font-size: 11px; opacity: 0.6; }
.sp-clear:hover { opacity: 1; }

/* MCDU-style tooltip: phosphor-green monospace on a dark CRT screen — fits the ATC theme */
.bell[data-tip], .stat.cost[data-tip], .stat.plan[data-tip] { position: relative; }
.bell[data-tip]::after, .stat.cost[data-tip]::after, .stat.plan[data-tip]::after {
  content: attr(data-tip);
  position: absolute; top: calc(100% + 8px); left: 50%; transform: translateX(-50%) translateY(3px);
  font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace;
  font-size: 9.5px; letter-spacing: 0.16em; text-transform: uppercase; white-space: nowrap;
  color: #5ef0a0; background: #04080c; border: 0.5px solid rgba(94, 240, 160, 0.4); border-radius: 4px;
  padding: 4px 8px; text-shadow: 0 0 6px rgba(94, 240, 160, 0.55);
  box-shadow: 0 6px 16px rgba(0, 0, 0, 0.55), inset 0 0 10px rgba(94, 240, 160, 0.07);
  opacity: 0; pointer-events: none; z-index: 70; transition: opacity 0.12s ease, transform 0.12s ease;
}
.bell[data-tip]::before, .stat.cost[data-tip]::before, .stat.plan[data-tip]::before {
  content: ""; position: absolute; top: calc(100% + 2px); left: 50%; transform: translateX(-50%) translateY(3px);
  border: 4px solid transparent; border-bottom-color: rgba(94, 240, 160, 0.5);
  opacity: 0; pointer-events: none; z-index: 70; transition: opacity 0.12s ease, transform 0.12s ease;
}
.bell[data-tip]:hover::after, .bell[data-tip]:hover::before,
.stat.cost[data-tip]:hover::after, .stat.cost[data-tip]:hover::before,
.stat.plan[data-tip]:hover::after, .stat.plan[data-tip]:hover::before { opacity: 1; transform: translateX(-50%) translateY(0); }
/* the cost tip is a sentence (not a short label) → let it wrap; an EXPLICIT width (not
   max-width, which shrink-to-fits to the tiny anchor) tuned so it lands on two lines. Keeps
   the icons' uppercase + letter-spacing (inherited from the base rule). */
.stat.cost[data-tip]::after, .stat.plan[data-tip]::after { white-space: pre-line; width: 400px; line-height: 1.5; text-align: left; }
/* rightmost icon: anchor the tooltip to the right so it can't spill off-screen */
.bell[data-tip].tip-right::after { left: auto; right: 0; transform: translateX(0) translateY(3px); }
.bell[data-tip].tip-right:hover::after { transform: translateX(0) translateY(0); }
/* help "?" is text, not a glyph — the font lacks a plain question mark, and the circled
   variants render the mark too small to read at this size */
.help-btn { font-size: 15px; font-weight: 700; line-height: 1; width: 20px; justify-content: center; }

/* board: MIA rail on the left, everything else in the main column */
.board { flex: 1; min-height: 0; display: flex; gap: 12px; padding-top: 12px; }
.mia-rail { flex: none; width: 234px; display: flex; flex-direction: column; min-height: 0; border: 0.5px dashed var(--border); border-radius: 10px; padding: 8px; background: rgba(255,255,255,0.012); }
.mia-rail .rail-h { background: none; border: none; padding: 0; cursor: pointer; font-family: inherit; text-align: left; }
.mia-rail.folded { width: 34px; padding: 8px 4px; align-items: center; }
.mia-rail.folded .rail-h { flex-direction: column; gap: 8px; }
.mia-rail.folded .rail-t { writing-mode: vertical-rl; transform: rotate(180deg); }
.rail-h { flex: none; display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 500; color: var(--gray); margin-bottom: 8px; }
.rail-h .n { color: var(--text-faint); font-weight: 400; }
.rail-stack { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; }
/* strips in a scrolling flex column must NOT shrink, or 76 of them compress to slivers */
.rail-stack > *, .stack > * { flex: 0 0 auto; }

.main { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }

.band-h, .lane-h { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 500; color: var(--text); }
.band-h { color: var(--lane-inflight); margin: 0 0 8px; flex: none; }
.band-h.landed-h { color: var(--lane-landed); }
.band-h .n, .lane-h .n { color: var(--text-faint); font-weight: 400; }
.lane-h i { font-size: 9px; }

.band { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 8px; align-content: start; }
.inflight-band { flex: 0 0 auto; max-height: 34%; overflow-y: auto; }

/* the flexible middle — takes all the slack, each lane scrolls internally when crowded */
.lanes { flex: 1 1 0; min-height: 0; display: grid; grid-template-columns: 1.4fr 1fr; gap: 10px; align-items: stretch; margin-top: 12px; }
.lane { background: var(--panel); border-radius: 10px; padding: 8px; display: flex; flex-direction: column; min-height: 0; }
.lane .lane-h { margin-bottom: 8px; padding: 0 2px; flex: none; }
.stack { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; }
.empty { font-size: 11px; color: var(--text-faint); padding: 6px 2px; }

/* landed pinned at the bottom as ONE row of the most recent landings */
.landed-region { flex: none; display: flex; flex-direction: column; margin-top: 14px; }
.landed-region .landed-h { margin-bottom: 8px; flex: none; }
/* single row, scrolls sideways; align-items:stretch makes every card as tall as the tallest */
.landed-band { display: flex; flex-wrap: nowrap; align-items: stretch; grid-template-columns: none; gap: 8px; overflow-x: auto; overflow-y: hidden; padding-bottom: 12px; }
.landed-band > * { flex: 0 0 232px; min-width: 0; }

/* subtle build stamp, bottom-right — a quick "did my update land?" glance */
.version-tag {
  position: fixed; bottom: 5px; right: 9px; z-index: 1; pointer-events: none;
  font: 10px/1 ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 0.02em;
  color: var(--text-faint); opacity: 0.5; user-select: none;
}

@media (max-width: 900px) { .lanes { grid-template-columns: 1fr; } .mia-rail { width: 200px; } }
.rail-sub { display: flex; align-items: center; gap: 6px; font-size: 11px; color: var(--text-faint); text-transform: uppercase; letter-spacing: 0.06em; margin: 6px 2px 4px; }
.rail-sub .n { margin-left: auto; }
.hangar-stack { flex: 1 1 0; }
</style>
