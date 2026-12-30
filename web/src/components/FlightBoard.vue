<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onBeforeUpdate, onMounted, onUpdated, reactive, ref } from "vue";
import Strip from "./Strip.vue";
import { CLAUDE_MARK, type Engine, laneOf } from "../format";
import { laneColors } from "../theme";
import type { Aircraft, Lane, LanePartition } from "../types";

// Flight-layer (desktop only). One absolutely-positioned "sky" with REAL empty corridors
// between lanes. Each lane is a SCROLL container (vertical for Holding/Parked/MIA, horizontal
// for In-flight/Landed) so it holds any number of strips; the lane NAME opens a condensed grid
// of everything in it. A lane change shrinks the strip into a small target-coloured travel
// token and routes it ALONG the corridor rails into the destination lane.
//
// Because a resting strip lives inside a CLIPPED scroll container, it can't ride the open
// corridors as itself — so for the trip we LIFT it onto the stage (the `travel-layer`), taxi
// it there as the real element, then drop it back into its lane's list on arrival. The lane
// auto-scrolls to reveal the landing slot; if the pointer is over that lane (you're reading
// it) we suppress the scroll and let the strip fly in at the near edge instead.

// The taxiing token shows the Claude spark (each strip is a Claude session), tinted by the
// destination lane via currentColor.

const props = defineProps<{ lanes: LanePartition; now: number; debug?: boolean; narrow?: boolean; engines?: Engine[] }>();
const emit = defineEmits<{
  setNote: [id: string, note: string, tag?: string | null];
  removeNote: [id: string];
  land: [id: string];
  unland: [id: string];
  open: [id: string];
  dbgCycle: [id: string];
  dbgStep: [];
  dbgShuffle: [];
  dbgReset: [];
  stopEngines: [engines: Engine[]];
}>();

// your theme's lane colours (reactive): bands, labels and the taxi animation follow them
const LANE_COLOR: Record<string, string> = laneColors;
const LANE_KEYS = ["inflight", "holding", "parked", "landed", "mia", "hangar"] as const;
const RAIL_LANES: Lane[] = ["hangar", "mia"];

// lanes are partitioned + sorted once by App and shared as a prop (no re-derivation here)
const inflight = computed(() => props.lanes.inflight);
const holding = computed(() => props.lanes.holding);
const parked = computed(() => props.lanes.parked);
const landed = computed(() => props.lanes.landed);
const mia = computed(() => props.lanes.mia);
const hangar = computed(() => props.lanes.hangar);
const listMap = { inflight, holding, parked, landed, mia, hangar };
const listFor = (k: Lane) => listMap[k as keyof typeof listMap];
const allAircraft = computed(() => [...inflight.value, ...holding.value, ...parked.value, ...landed.value, ...mia.value, ...hangar.value]);

const stage = ref<HTMLElement | null>(null);
const skyW = ref(1400);
const skyH = ref(760);
let ro: ResizeObserver | null = null;
onMounted(() => {
  ro = new ResizeObserver(() => {
    const el = stage.value;
    if (el) { skyW.value = el.clientWidth; skyH.value = el.clientHeight; }
  });
  if (stage.value) ro.observe(stage.value);
  void nextTick(refreshFades);
});
onBeforeUnmount(() => ro?.disconnect());

const travelMs = ref(800);

// geometry (fixed, desktop)
const GAP = 8; // gap between strips within a lane
const TOP = 8; // top padding of the board content
const LABEL_W = 14; // width of the vertical lane-label gutter on the left of each lane
const LGAP = 4; // gap between a vertical label and its lane content
const LANE_PAD = 6; // breathing room between the taxiways and the lane content
const COR = 52; // corridor thickness — the real empty travel space between lanes
const RAIL_W = 240; // MIA column
const RAIL_FOLDED_W = LABEL_W + 10; // folded MIA: just its label
// the MIA rail folds away to its label; remembered per browser
const miaFolded = ref(localStorage.getItem("fc-mia-folded") === "1");
// the rail's width while it folds or unfolds; null when it's at rest
const railWAnim = ref<number | null>(null);
let railRaf = 0;
function toggleMia(): void {
  const from = railW.value;
  miaFolded.value = !miaFolded.value;
  localStorage.setItem("fc-mia-folded", miaFolded.value ? "1" : "0");
  const to = miaFolded.value ? RAIL_FOLDED_W : RAIL_W;
  cancelAnimationFrame(railRaf);
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return void (railWAnim.value = null);
  railWAnim.value = from; // hold the old width until the first frame, so nothing jumps ahead
  const t0 = performance.now();
  const D = 300;
  const step = (now: number) => {
    const t = Math.min(1, (now - t0) / D);
    const e = t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
    railWAnim.value = t < 1 ? from + (to - from) * e : null;
    if (t < 1) railRaf = requestAnimationFrame(step);
  };
  railRaf = requestAnimationFrame(step);
}
const railW = computed(() => railWAnim.value ?? (miaFolded.value ? RAIL_FOLDED_W : RAIL_W));
// rail strips keep their full width while the rail folds: the lane uncovers them, nothing squeezes
const RAIL_STRIP_W = RAIL_W - LANE_PAD - (LABEL_W + LGAP);
const CARD_W = 220;
const CARD_H = 92; // title + age, two lines of message, facts + actions
const ROW_H = 96; // (row content = ROW_H - GAP)
const RAIL_H = 92;
const RAIL_SEP = 18; // between the hangar list and MIA below it
const ENGINES_H = 26;
const PUCK_W = 44; // travel token — fits inside a corridor in either orientation
const PUCK_H = 34;

interface Rect { x: number; y: number; w: number; h: number }
interface Pt { x: number; y: number }
type Axis = "x" | "y";

const L = computed(() => {
  const W = skyW.value;
  const H = skyH.value;
  const contentX = railW.value + COR;
  const contentW = Math.max(360, W - contentX);
  const laneL = contentX + LANE_PAD;
  const cardX = laneL + LABEL_W + LGAP;
  const bandRight = contentX + contentW - LANE_PAD;
  const corH1y = TOP + (CARD_H + GAP) + LANE_PAD; // In-flight is a single (horizontally scrolling) row
  const midTop = corH1y + COR + LANE_PAD;
  // landed strips whose dev servers still run: a line under the Landed lane says so
  const landedY = H - CARD_H - 6 - (props.engines?.length ? ENGINES_H : 0);
  const corH2y = landedY - LANE_PAD - COR;
  // with the terminal docked beside the board, Holding gives up some width to Parked
  const corV2x = contentX + contentW * (props.narrow ? 0.52 : 0.6) - COR / 2;
  const appX = corV2x + COR;
  const appCardX = appX + LANE_PAD + LABEL_W + LGAP;
  const miaCardX = LABEL_W + LGAP;
  // the rail splits evenly: the hangar on top, MIA below
  const railH = H - TOP - 6;
  const hangarH = Math.floor((railH - RAIL_SEP) / 2);
  const miaY = TOP + hangarH + RAIL_SEP;
  return { railH, hangarH, miaY, W, H, contentX, contentW, laneL, cardX, bandRight, corH1y, midTop, corH2y, corV2x, appX, appCardX, miaCardX, landedY };
});

// each lane's scroll container box (stage coords) + its scroll axis
const bands = computed<Record<string, Rect & { axis: Axis }>>(() => {
  const l = L.value;
  const midH = l.corH2y - LANE_PAD - l.midTop;
  return {
    inflight: { x: l.cardX, y: TOP, w: l.bandRight - l.cardX, h: CARD_H, axis: "x" },
    holding: { x: l.cardX, y: l.midTop, w: l.corV2x - LANE_PAD - l.cardX, h: midH, axis: "y" },
    parked: { x: l.appCardX, y: l.midTop, w: l.bandRight - l.appCardX, h: midH, axis: "y" },
    landed: { x: l.cardX, y: l.landedY, w: l.bandRight - l.cardX, h: CARD_H, axis: "x" },
    hangar: { x: l.miaCardX, y: TOP, w: Math.max(0, railW.value - LANE_PAD - l.miaCardX), h: l.hangarH, axis: "y" },
    mia: { x: l.miaCardX, y: l.miaY, w: Math.max(0, railW.value - LANE_PAD - l.miaCardX), h: l.H - 6 - l.miaY, axis: "y" },
  };
});

// strip rects in container-LOCAL coords (x=0 for vertical lanes, y=0 for horizontal ones)
const rects = computed<Record<string, Rect>>(() => {
  const r: Record<string, Rect> = {};
  const b = bands.value;
  inflight.value.forEach((a, i) => { r[a.id] = { x: i * (CARD_W + GAP), y: 0, w: CARD_W, h: CARD_H }; });
  holding.value.forEach((a, i) => { r[a.id] = { x: 0, y: i * ROW_H, w: b.holding.w, h: ROW_H - GAP }; });
  parked.value.forEach((a, i) => { r[a.id] = { x: 0, y: i * ROW_H, w: b.parked.w, h: ROW_H - GAP }; });
  landed.value.forEach((a, i) => { r[a.id] = { x: i * (CARD_W + GAP), y: 0, w: CARD_W, h: CARD_H }; });
  mia.value.forEach((a, i) => { r[a.id] = { x: 0, y: i * (RAIL_H + GAP), w: RAIL_STRIP_W, h: RAIL_H }; });
  hangar.value.forEach((a, i) => { r[a.id] = { x: 0, y: i * (RAIL_H + GAP), w: RAIL_STRIP_W, h: RAIL_H }; });
  return r;
});

// scroll-content extent per lane (grows along the scroll axis with the strip count)
const laneContent = computed<Record<string, Rect>>(() => {
  const b = bands.value;
  const ext = (lane: Lane, along: number) => (b[lane].axis === "y" ? { x: 0, y: 0, w: b[lane].w, h: along } : { x: 0, y: 0, w: along, h: b[lane].h });
  return {
    inflight: ext("inflight", inflight.value.length * (CARD_W + GAP)),
    holding: ext("holding", holding.value.length * ROW_H),
    parked: ext("parked", parked.value.length * ROW_H),
    landed: ext("landed", landed.value.length * (CARD_W + GAP)),
    mia: ext("mia", mia.value.length * (RAIL_H + GAP)),
    hangar: ext("hangar", hangar.value.length * (RAIL_H + GAP)),
  };
});

// live scroll containers, wired via function refs in the template
const laneEls = reactive<Record<string, HTMLElement | null>>({ inflight: null, holding: null, parked: null, landed: null, mia: null, hangar: null });
const setLaneEl = (lane: Lane) => (el: unknown) => { laneEls[lane] = el instanceof HTMLElement ? el : null; };
const laneScroll = (lane: Lane): Pt => { const el = laneEls[lane]; return { x: el?.scrollLeft ?? 0, y: el?.scrollTop ?? 0 }; };

// map a lane's LOCAL rect to on-screen STAGE coords (accounting for that lane's scroll)
function stageRect(lane: Lane, r: Rect, scroll?: Pt): Rect {
  const b = bands.value[lane];
  const s = scroll ?? laneScroll(lane);
  return { x: b.x + r.x - s.x, y: b.y + r.y - s.y, w: r.w, h: r.h };
}

// ---- travel layer: strips lifted onto the stage while taxiing between lanes ----
const traveling = reactive(new Set<string>());
const travelDest = reactive<Record<string, Rect>>({}); // resting stage rect while lifted
const laneItems = computed<Record<string, Aircraft[]>>(() => {
  const pick = (arr: Aircraft[]) => arr.filter((a) => rects.value[a.id] && !traveling.has(a.id));
  return { inflight: pick(inflight.value), holding: pick(holding.value), parked: pick(parked.value), landed: pick(landed.value), mia: pick(mia.value), hangar: pick(hangar.value) };
});
const travelItems = computed(() => allAircraft.value.filter((a) => traveling.has(a.id)));

// pointer-over-lane: while you're reading a lane we don't yank its scroll (see animateChanges)
const hoverLane = ref<Lane | null>(null);

// Edge fade: fade the lane's content to transparent on any edge that has more to scroll to —
// a soft hint that the lane continues. Applied imperatively (a CSS mask) so a scroll doesn't
// trigger a Vue re-render. Refreshed on scroll and whenever content/size changes.
const FADE_PX = 26;
function updateFade(lane: Lane): void {
  const el = laneEls[lane];
  if (!el) return;
  const horizontal = bands.value[lane].axis === "x";
  const pos = horizontal ? el.scrollLeft : el.scrollTop;
  const max = horizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
  const s = pos > 1 ? FADE_PX : 0;
  const e = pos < max - 1 ? FADE_PX : 0;
  const mask = s || e ? `linear-gradient(${horizontal ? "to right" : "to bottom"}, transparent 0, #000 ${s}px, #000 calc(100% - ${e}px), transparent 100%)` : "";
  el.style.webkitMaskImage = mask;
  el.style.maskImage = mask;
}
function refreshFades(): void { for (const k of LANE_KEYS) updateFade(k); }

// Horizontal lanes (In-flight/Landed): translate a plain vertical wheel into horizontal scroll
// so you don't have to hold Shift. Vertical lanes keep native wheel behaviour.
function onLaneWheel(lane: Lane, e: WheelEvent): void {
  if (bands.value[lane].axis !== "x") return;
  const el = laneEls[lane];
  if (!el || el.scrollWidth <= el.clientWidth) return;
  const raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  if (!raw) return;
  const mult = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1;
  el.scrollLeft += raw * mult;
  e.preventDefault();
}

// A move YOU triggered (land / unland / note) shouldn't make the destination lane auto-scroll
// to chase the strip — you were looking at it where it was. We flag such ids so animateChanges
// suppresses the reveal-scroll for them (autonomous state-change arrivals still reveal).
const userMoved = new Set<string>();
const noteUserMove = (id: string) => { userMoved.add(id); setTimeout(() => userMoved.delete(id), 2500); };
const onLand = (id: string) => { noteUserMove(id); emit("land", id); };
const onUnland = (id: string) => { noteUserMove(id); emit("unland", id); };
const onSetNote = (id: string, n: string, t?: string | null) => { noteUserMove(id); emit("setNote", id, n, t); };
const onRemoveNote = (id: string) => { noteUserMove(id); emit("removeNote", id); };

// ---- overview grid: clicking a lane's NAME opens a condensed grid of everything in it ----
const openGrid = ref<Lane | null>(null);
const gridItems = computed<Aircraft[]>(() => (openGrid.value ? listFor(openGrid.value).value : []));

const rectStyle = (r?: Rect) => (r ? { transform: `translate(${r.x}px, ${r.y}px)`, width: r.w + "px", height: r.h + "px" } : { display: "none" });
const laneBoxStyle = (lane: Lane) => {
  const b = bands.value[lane];
  const scrollX = (b.axis === "x" ? "auto" : "hidden") as "auto" | "hidden";
  const scrollY = (b.axis === "y" ? "auto" : "hidden") as "auto" | "hidden";
  return { transform: `translate(${b.x}px, ${b.y}px)`, width: b.w + "px", height: b.h + "px", overflowX: scrollX, overflowY: scrollY };
};
const laneContentStyle = (lane: Lane) => { const c = laneContent.value[lane]; return { width: c.w + "px", height: c.h + "px" }; };

const zones = computed(() => {
  const l = L.value;
  const midH = l.corH2y - LANE_PAD - l.midTop;
  return [
    { lane: "hangar" as Lane, k: "Hangar", x: 0, y: TOP, h: l.hangarH, c: LANE_COLOR.hangar },
    { lane: "mia" as Lane, k: "MIA", x: 0, y: l.miaY, h: l.H - 6 - l.miaY, c: "var(--lane-mia)" },
    { lane: "inflight" as Lane, k: "In-flight", x: l.laneL, y: TOP, h: l.corH1y - LANE_PAD - TOP, c: "var(--lane-inflight)" },
    { lane: "holding" as Lane, k: "Holding", x: l.laneL, y: l.midTop, h: midH, c: "var(--amber)" },
    { lane: "parked" as Lane, k: "Parked", x: l.appX + LANE_PAD, y: l.midTop, h: midH, c: "var(--parked)" },
    { lane: "landed" as Lane, k: "Landed", x: l.laneL, y: l.landedY, h: CARD_H, c: LANE_COLOR.landed },
  ];
});

// corridor rail centerlines
const rail = computed(() => {
  const l = L.value;
  return { xRailV: railW.value + COR / 2, xMidV: l.corV2x + COR / 2, yTop: l.corH1y + COR / 2, yBot: l.corH2y + COR / 2 };
});

const corridors = computed(() => {
  const l = L.value;
  const R = 14;
  return [
    { x: railW.value, y: 0, w: COR, h: l.H, radius: `${R}px` },
    { x: l.contentX, y: l.corH1y, w: l.contentW, h: COR, radius: `0 ${R}px ${R}px 0` },
    { x: l.corV2x, y: l.corH1y, w: COR, h: l.corH2y + COR - l.corH1y, radius: "0" },
    { x: l.contentX, y: l.corH2y, w: l.contentW, h: COR, radius: `0 ${R}px ${R}px 0` },
  ];
});

const taxiPath = computed(() => {
  const l = L.value;
  const g = rail.value;
  const xR = g.xRailV;
  const xM = g.xMidV;
  const yT = g.yTop;
  const yB = g.yBot;
  const right = l.contentX + l.contentW;
  const H = l.H;
  const r = Math.min(24, COR * 0.45);
  const STOP = 16;
  const CB = 11;
  const arc = (jx: number, jy: number, dx: number, dy: number) =>
    `M ${jx} ${jy + dy * r} A ${r} ${r} 0 0 ${dx === dy ? 1 : 0} ${jx + dx * r} ${jy}`;
  return [
    `M ${xR} ${STOP} L ${xR} ${H - STOP}`,
    `M ${xR + r} ${yT} L ${right - STOP} ${yT}`,
    `M ${xM} ${yT + r} L ${xM} ${yB - r}`,
    `M ${xR + r} ${yB} L ${right - STOP} ${yB}`,
    arc(xR, yT, 1, 1), arc(xR, yT, 1, -1),
    arc(xM, yT, -1, 1), arc(xM, yT, 1, 1),
    arc(xR, yB, 1, 1), arc(xR, yB, 1, -1),
    arc(xM, yB, -1, -1), arc(xM, yB, 1, -1),
    `M ${xR - CB} ${STOP} L ${xR + CB} ${STOP}`,
    `M ${xR - CB} ${H - STOP} L ${xR + CB} ${H - STOP}`,
    `M ${right - STOP} ${yT - CB} L ${right - STOP} ${yT + CB}`,
    `M ${right - STOP} ${yB - CB} L ${right - STOP} ${yB + CB}`,
  ].join(" ");
});

// ---- corridor router: dock each lane to its rail, shortest path over the rail graph ----
function dock(lane: Lane, r: Rect): { p: Pt; railName: string } {
  const g = rail.value;
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  if (lane === "inflight") return { p: { x: cx, y: g.yTop }, railName: "hTop" };
  if (lane === "landed") return { p: { x: cx, y: g.yBot }, railName: "hBot" };
  if (lane === "parked") return { p: { x: g.xMidV, y: cy }, railName: "vMid" };
  return { p: { x: g.xRailV, y: cy }, railName: "vRail" }; // holding + mia dock to the V-rail
}

function routeCenters(sLane: Lane, s: Rect, dLane: Lane, d: Rect): Pt[] {
  return routeFrom(dock(sLane, s), dLane, d);
}

// the taxiway a point out on the board is on (or nearest to), and the spot on it
function snapDock(p: Pt): { p: Pt; railName: string } {
  const g = rail.value;
  const opts = [
    { railName: "vRail", d: Math.abs(p.x - g.xRailV), p: { x: g.xRailV, y: p.y } },
    { railName: "vMid", d: p.y >= g.yTop && p.y <= g.yBot ? Math.abs(p.x - g.xMidV) : Infinity, p: { x: g.xMidV, y: p.y } },
    { railName: "hTop", d: p.x >= g.xRailV ? Math.abs(p.y - g.yTop) : Infinity, p: { x: p.x, y: g.yTop } },
    { railName: "hBot", d: p.x >= g.xRailV ? Math.abs(p.y - g.yBot) : Infinity, p: { x: p.x, y: g.yBot } },
  ];
  const best = opts.reduce((a, b) => (b.d < a.d ? b : a));
  return { p: best.p, railName: best.railName };
}

function routeFrom(S: { p: Pt; railName: string }, dLane: Lane, d: Rect): Pt[] {
  const g = rail.value;
  const D = dock(dLane, d);
  const nodes: Record<string, Pt> = {
    S: S.p, D: D.p,
    TL: { x: g.xRailV, y: g.yTop }, BL: { x: g.xRailV, y: g.yBot },
    TM: { x: g.xMidV, y: g.yTop }, BM: { x: g.xMidV, y: g.yBot },
  };
  const railCorners: Record<string, string[]> = { vRail: ["TL", "BL"], vMid: ["TM", "BM"], hTop: ["TL", "TM"], hBot: ["BL", "BM"] };
  const adj: Record<string, string[]> = {};
  const edge = (a: string, b: string) => { (adj[a] ||= []).push(b); (adj[b] ||= []).push(a); };
  edge("TL", "TM"); edge("BL", "BM"); edge("TL", "BL"); edge("TM", "BM");
  for (const c of railCorners[S.railName]) edge("S", c);
  for (const c of railCorners[D.railName]) edge("D", c);
  if (S.railName === D.railName) edge("S", "D");
  const dist = (a: string, b: string) => Math.abs(nodes[a].x - nodes[b].x) + Math.abs(nodes[a].y - nodes[b].y);
  const Q = new Set(Object.keys(nodes));
  const best: Record<string, number> = {};
  const prev: Record<string, string> = {};
  for (const k of Q) best[k] = Infinity;
  best.S = 0;
  while (Q.size) {
    let u: string | null = null;
    let b = Infinity;
    for (const k of Q) if (best[k] < b) { b = best[k]; u = k; }
    if (u === null) break;
    Q.delete(u);
    if (u === "D") break;
    for (const v of adj[u] ?? []) if (Q.has(v)) { const nd = best[u] + dist(u, v); if (nd < best[v]) { best[v] = nd; prev[v] = u; } }
  }
  const via: Pt[] = [];
  let cur: string | undefined = "D";
  if (prev.D === undefined) return [S.p, D.p];
  while (cur) { via.unshift(nodes[cur]); if (cur === "S") break; cur = prev[cur]; }
  return via;
}

const stopping = ref(false);
function stopAll(): void {
  if (!props.engines?.length) return;
  stopping.value = true;
  emit("stopEngines", props.engines);
  setTimeout(() => (stopping.value = false), 4000);
}

// ---- animation --------------------------------------------------------------------
let prevRects: Record<string, Rect> = {};
let prevLane: Record<string, Lane> = {};
let prevW = 0;
let prevH = 0;
let prevFolded = miaFolded.value;
let railWasAnim = false; // the pass right after the rail settles still snaps
let lastAnimSig = "";

// the along-axis stride between consecutive slots in a lane
function laneStep(lane: Lane): number {
  if (lane === "inflight" || lane === "landed") return CARD_W + GAP;
  if (lane === "mia" || lane === "hangar") return RAIL_H + GAP;
  return ROW_H; // holding, parked
}

// Snapshot each lane's scroll BEFORE every re-render. When a strip then leaves a lane, its
// content shrinks and the strips after it reflow toward the origin — left unchecked the browser
// leaves scroll where it was (or clamps it), so the viewport appears to jump. We use this
// snapshot in animateChanges to re-anchor the source lane so the remaining strips stay put.
let scrollSnap: Record<string, Pt> = {};
onBeforeUpdate(() => {
  const snap: Record<string, Pt> = {};
  for (const k of LANE_KEYS) { const el = laneEls[k]; snap[k] = { x: el?.scrollLeft ?? 0, y: el?.scrollTop ?? 0 }; }
  scrollSnap = snap;
});

function travelDuration(dist: number): number {
  const REF = 700;
  const d = travelMs.value * (dist / REF);
  return Math.max(140, Math.min(d, travelMs.value * 3));
}

function morphMs(): number {
  return Math.max(220, Math.min(520, travelMs.value * 0.2));
}

// The route as the taxiways draw it: straight legs joined by arcs (the rails' corner radius).
// Sampled densely; each sample also carries a "cost" length that counts arcs as longer, so the
// puck slows into a turn and picks up again on the straight.
const TURN_R = 24;
const TURN_COST = 1.6;
function sampleRoute(pts: Pt[]): { p: Pt[]; L: number[]; W: number[]; firstLegW: number } {
  const out: Pt[] = [pts[0]];
  const L = [0];
  const W = [0];
  let firstLegW = -1;
  const push = (q: Pt, cost: number) => {
    const prev = out[out.length - 1];
    const d = Math.hypot(q.x - prev.x, q.y - prev.y);
    if (d < 0.01) return;
    out.push(q);
    L.push(L[L.length - 1] + d);
    W.push(W[W.length - 1] + d * cost);
  };
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const c = pts[i + 1];
    if (!c) { push(b, 1); break; }
    const inLen = Math.hypot(b.x - a.x, b.y - a.y);
    const outLen = Math.hypot(c.x - b.x, c.y - b.y);
    const ux = (b.x - a.x) / (inLen || 1), uy = (b.y - a.y) / (inLen || 1);
    const vx = (c.x - b.x) / (outLen || 1), vy = (c.y - b.y) / (outLen || 1);
    const straight = Math.abs(ux * vy - uy * vx) < 1e-3;
    const r = straight ? 0 : Math.min(TURN_R, inLen / 2, outLen / 2);
    // straight up to the arc, then a quadratic arc through the corner
    push({ x: b.x - ux * r, y: b.y - uy * r }, 1);
    if (firstLegW < 0) firstLegW = W[W.length - 1];
    if (r > 0) {
      const p0 = { x: b.x - ux * r, y: b.y - uy * r };
      const p2 = { x: b.x + vx * r, y: b.y + vy * r };
      for (let k = 1; k <= 10; k++) {
        const t = k / 10;
        const m = 1 - t;
        push({ x: m * m * p0.x + 2 * m * t * b.x + t * t * p2.x, y: m * m * p0.y + 2 * m * t * b.y + t * t * p2.y }, TURN_COST);
      }
    }
  }
  return { p: out, L, W, firstLegW: firstLegW < 0 ? W[W.length - 1] : firstLegW };
}

function planTaxi(sLane: Lane, from: Rect, dLane: Lane, to: Rect) {
  const via = routeCenters(sLane, from, dLane, to);
  return planPath([{ x: from.x + from.w / 2, y: from.y + from.h / 2 }, ...via, { x: to.x + to.w / 2, y: to.y + to.h / 2 }], 0);
}

// A trip along `pts`: speeds up (from `v0`, when it was already rolling), cruises and slows to a
// stop, all in route "cost" distance (turns count longer, so the puck eases through them).
function planPath(pts: Pt[], v0: number) {
  const route = sampleRoute(pts);
  const S = route.W[route.W.length - 1];
  const TaNom = Math.max(120, travelMs.value * 0.22);
  // a long way across the board speeds up instead of dragging on: the trip is capped
  const maxT = travelMs.value * 1.6;
  const V = Math.max(700 / travelMs.value, S / Math.max(1, maxT - TaNom), v0);
  const a = V / TaNom;
  let Vp = V;
  let ad = a; // deceleration
  let Ta = (V - v0) / a;
  let da = (V * V - v0 * v0) / (2 * a);
  let Td = V / a;
  let dd = (V * V) / (2 * a);
  let Tc = 0;
  let dc = 0;
  if (S <= 0) { Ta = Td = da = dd = 0; Vp = 0; }
  else if (S >= da + dd) { dc = S - da - dd; Tc = dc / V; }
  else {
    Vp = Math.sqrt(a * S + (v0 * v0) / 2);
    if (Vp <= v0) {
      // already too fast to speed up: just brake to a stop over what's left
      Vp = v0; Ta = 0; da = 0; ad = (v0 * v0) / (2 * S); Td = v0 / ad; dd = S;
    } else { Ta = (Vp - v0) / a; da = (Vp * Vp - v0 * v0) / (2 * a); Td = Vp / a; dd = S - da; }
  }
  const T = Ta + Tc + Td;
  const sOf = (t: number): number => {
    if (t <= Ta) return v0 * t + 0.5 * a * t * t;
    if (t <= Ta + Tc) return da + Vp * (t - Ta);
    const td = Math.min(t, T) - (Ta + Tc);
    return da + dc + Vp * td - 0.5 * ad * td * td;
  };
  const vOf = (t: number): number => {
    if (t <= Ta) return v0 + a * t;
    if (t <= Ta + Tc) return Vp;
    return Math.max(0, Vp - ad * (Math.min(t, T) - Ta - Tc));
  };
  // position at cost-distance s along the sampled route
  const pointAt = (s: number): Pt => {
    const W = route.W;
    let lo = 0;
    let hi = W.length - 1;
    if (s >= W[hi]) return route.p[hi];
    if (s <= 0) return route.p[0];
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (W[mid] <= s) lo = mid; else hi = mid; }
    const f = W[hi] > W[lo] ? (s - W[lo]) / (W[hi] - W[lo]) : 0;
    return { x: route.p[lo].x + (route.p[hi].x - route.p[lo].x) * f, y: route.p[lo].y + (route.p[hi].y - route.p[lo].y) * f };
  };
  // when the puck has covered `lq` (binary search; sOf only grows)
  const timeForArc = (lq: number): number => {
    let lo = 0;
    let hi = T;
    for (let i = 0; i < 30; i++) { const mid = (lo + hi) / 2; if (sOf(mid) < lq) lo = mid; else hi = mid; }
    return hi;
  };
  return { S, T, a, sOf, vOf, pointAt, firstLegDist: route.firstLegW, timeForArc };
}
type Plan = ReturnType<typeof planPath>;

// the spine fill: the strip's coloured edge sweeps across it, then it shrinks into a puck of that colour
function spineMs(): number {
  return morphMs() * 1.3;
}
const SWEEP = 0.45; // share of the spine fill spent sweeping (or retracting) the colour

function exitClearTime(sLane: Lane, from: Rect, dLane: Lane, to: Rect): number {
  const plan = planTaxi(sLane, from, dLane, to);
  return spineMs() + plan.timeForArc(plan.firstLegDist) + 40;
}

// fade the strip's lane colour (spine, age, selection) from where it was to where it is now
function fadeLaneColor(el: HTMLElement, fromColor: string | undefined, duration: number, offsets: [number, number] = [0, 1]): void {
  const strip = el.matches(".strip") ? el : el.querySelector<HTMLElement>(".strip");
  const toColor = strip?.style.getPropertyValue("--lane-c");
  if (!strip || !fromColor || !toColor || fromColor === toColor) return;
  strip.animate(
    [
      { "--lane-c": fromColor, offset: 0 },
      { "--lane-c": fromColor, offset: offsets[0] },
      { "--lane-c": toColor, offset: offsets[1] },
      { "--lane-c": toColor, offset: 1 },
    ] as Keyframe[],
    { duration, easing: "linear" },
  );
}

function glide(el: HTMLElement, from: Rect, to: Rect, delay = 0, fromColor?: string): void {
  const dist = Math.hypot(to.x + to.w / 2 - (from.x + from.w / 2), to.y + to.h / 2 - (from.y + from.h / 2));
  if (fromColor) fadeLaneColor(el, fromColor, travelDuration(dist));
  el.animate(
    [
      { transform: `translate(${from.x}px, ${from.y}px)`, width: `${from.w}px`, height: `${from.h}px` },
      { transform: `translate(${to.x}px, ${to.y}px)`, width: `${to.w}px`, height: `${to.h}px` },
    ],
    { duration: travelDuration(dist), delay, easing: "cubic-bezier(.4,.05,.2,1)", fill: delay > 0 ? "backwards" : "none" },
  );
}

// Where a folded rail lane "is": the middle of its label in the gutter, and the point on the
// taxiway right next to it.
function railLabelPoint(lane: Lane): Pt {
  const z = zones.value.find((x) => x.lane === lane);
  return { x: LABEL_W / 2, y: z ? z.y + z.h / 2 : TOP };
}
const puckAt = (p: Pt): Rect => ({ x: p.x - PUCK_W / 2, y: p.y - PUCK_H / 2, w: PUCK_W, h: PUCK_H });
function hopMs(): number {
  return Math.max(280, Math.min(520, travelMs.value * 0.45));
}
// A hop between the taxiway and a folded lane's label: a small arc, squashing horizontally as it
// dives in (or stretching back out as it pops up), like a jump into water.
function hopFrames(a: Pt, b: Pt, into: boolean, o0: number, o1: number): Keyframe[] {
  const out: Keyframe[] = [];
  const K = 10;
  for (let k = 0; k <= K; k++) {
    const t = k / K;
    const x = a.x + (b.x - a.x) * t;
    const y = a.y + (b.y - a.y) * t - Math.sin(Math.PI * t) * 22;
    const g = into ? t : 1 - t; // 0 = on the taxiway, 1 = in the label
    const sx = 1 - 0.85 * g * g;
    const sy = 1 + 0.25 * g * g;
    out.push({ offset: o0 + (o1 - o0) * t, transform: `translate(${x - PUCK_W / 2}px, ${y - PUCK_H / 2}px) scale(${sx}, ${sy})`, width: `${PUCK_W}px`, height: `${PUCK_H}px`, easing: "linear" });
  }
  return out;
}
// the label the strip dove into (or popped out of) ripples once
function splash(lane: Lane, delay: number): void {
  const label = stage.value?.querySelector<HTMLElement>(`.gutter-part[data-lane="${lane}"] .mia-label > span`);
  label?.animate(
    [
      { transform: "rotate(180deg) scale(1)", filter: "brightness(1)" },
      { transform: "rotate(180deg) scale(1.3)", filter: "brightness(1.8)", offset: 0.35 },
      { transform: "rotate(180deg) scale(1)", filter: "brightness(1)" },
    ],
    { duration: 420, delay, easing: "ease-out" },
  );
}

// Taxi a strip along the corridors in STAGE coords. `el` is the lifted travel-layer element;
// it shrinks to a puck, rides the rails, expands at `to`, then `onDone` drops it back into
// its lane's list. Into or out of a folded rail lane it hops off the taxiway into that lane's
// label (or out of it) instead of growing back into a strip nobody can see.
// Trips under way, by strip: when it set off, how long its departure took, and where it is at
// any moment of its taxi (position, speed, and the way ahead), so a new target mid-trip can
// reroute it from there instead of making it jump to the first target.
interface Trip {
  t0: number;
  head: number;
  sLane: Lane;
  from: Rect;
  rolling: (t: number) => { p: Pt; v: number; a: number; ahead: (d: number) => Pt } | null;
  stale: boolean;
}
const trips = new Map<string, Trip>();
const unit = (a: Pt, b: Pt): Pt => { const d = Math.hypot(b.x - a.x, b.y - a.y) || 1; return { x: (b.x - a.x) / d, y: (b.y - a.y) / d }; };

function puckTravel(id: string, el: HTMLElement, sLane: Lane, from: Rect, dLane: Lane, to: Rect, onDone: () => void): void {
  // already on its way somewhere else: take over from where it is right now
  const prev = trips.get(id);
  let roll: ReturnType<Trip["rolling"]> = null;
  let curColor: string | null = null;
  if (prev) {
    const t = performance.now() - prev.t0;
    roll = prev.rolling(t);
    if (!roll && t < prev.head) { sLane = prev.sLane; from = prev.from; } // still leaving its old lane
    curColor = getComputedStyle(el).getPropertyValue("--puck").trim() || null;
    prev.stale = true;
    el.getAnimations({ subtree: true }).forEach((x) => x.cancel());
    trips.delete(id);
  }
  if (roll) return void rerouteTravel(id, el, roll, curColor ?? LANE_COLOR[sLane], dLane, to, onDone);

  const emerge = miaFolded.value && RAIL_LANES.includes(sLane);
  const dive = miaFolded.value && RAIL_LANES.includes(dLane);
  const srcLabel = emerge ? railLabelPoint(sLane) : null;
  const dstLabel = dive ? railLabelPoint(dLane) : null;
  const srcRail = srcLabel ? { x: rail.value.xRailV, y: srcLabel.y } : null;
  const dstRail = dstLabel ? { x: rail.value.xRailV, y: dstLabel.y } : null;
  const plan = planTaxi(sLane, srcRail ? puckAt(srcRail) : from, dLane, dstRail ? puckAt(dstRail) : to);
  const fromColor = LANE_COLOR[sLane];
  if (!emerge && !dive && (plan.S <= 0.5 || plan.T <= 1)) { glide(el, from, to, 0, fromColor); onDone(); return; }
  const toColor = el.querySelector<HTMLElement>(".strip")?.style.getPropertyValue("--lane-c") || LANE_COLOR[dLane] || LANE_COLOR.mia;
  el.style.setProperty("--puck", toColor);
  el.classList.add("traveling");

  const head = emerge ? hopMs() : spineMs();
  const tail = dive ? hopMs() : spineMs();
  const dur = head + plan.T + tail;
  const m1 = head / dur;
  const m2 = (head + plan.T) / dur;
  // the strip fades out and the puck leaves in the old lane's colour; both arrive in the new one's
  fadeLaneColor(el, fromColor, dur, [m1, m2]);
  el.animate(
    [
      { "--puck": fromColor, offset: 0 },
      { "--puck": fromColor, offset: m1 },
      { "--puck": toColor, offset: m2 },
      { "--puck": toColor, offset: 1 },
    ] as Keyframe[],
    { duration: dur, easing: "linear" },
  );

  const kf: Keyframe[] = srcLabel && srcRail
    ? hopFrames(srcLabel, srcRail, false, 0, m1).slice(0, -1)
    : [
        { transform: `translate(${from.x}px, ${from.y}px)`, width: `${from.w}px`, height: `${from.h}px`, offset: 0 },
        { transform: `translate(${from.x}px, ${from.y}px)`, width: `${from.w}px`, height: `${from.h}px`, offset: (head * SWEEP) / dur, easing: "ease-in" },
      ];
  const N = Math.max(16, Math.min(90, Math.round(plan.T / 14)));
  for (let k = 0; k <= N; k++) {
    const t = plan.T * (k / N);
    const s = Math.max(0, Math.min(plan.S, plan.sOf(t)));
    const p = plan.pointAt(s);
    kf.push({ transform: `translate(${p.x - PUCK_W / 2}px, ${p.y - PUCK_H / 2}px)`, width: `${PUCK_W}px`, height: `${PUCK_H}px`, offset: m1 + (m2 - m1) * (k / N), easing: k === N ? "ease-out" : "linear" });
  }
  if (dstLabel && dstRail) kf.push(...hopFrames(dstRail, dstLabel, true, m2, 1).slice(1));
  else
    kf.push(
      { transform: `translate(${to.x}px, ${to.y}px)`, width: `${to.w}px`, height: `${to.h}px`, offset: m2 + (1 - m2) * (1 - SWEEP) },
      { transform: `translate(${to.x}px, ${to.y}px)`, width: `${to.w}px`, height: `${to.h}px`, offset: 1 },
    );

  // the cover (in the lane colour) sweeps over the strip from its spine and becomes the puck; on
  // arrival it pulls back into the spine. Into a folded lane the puck fades as it dives under.
  const cover = el.querySelector<HTMLElement>(".cover");
  const puck = el.querySelector<HTMLElement>(".puck");
  const sweepIn = (head * SWEEP) / dur;
  const sweepOut = m2 + (1 - m2) * (1 - SWEEP);
  cover?.animate(
    [
      { width: emerge ? "100%" : "4px", opacity: 1, offset: 0, easing: "ease-in-out" },
      { width: "100%", opacity: 1, offset: emerge ? 0.0001 : sweepIn },
      { width: "100%", opacity: 1, offset: dive ? 1 : sweepOut, easing: "ease-in-out" },
      ...(dive ? [] : [{ width: "4px", opacity: 1, offset: 1 }]),
    ],
    { duration: dur, fill: "forwards" },
  );
  puck?.animate(
    [
      { opacity: emerge ? 1 : 0, offset: 0 },
      { opacity: emerge ? 1 : 0, offset: emerge ? 0.0001 : m1 * 0.7 },
      { opacity: 1, offset: m1 },
      { opacity: 1, offset: m2 },
      dive ? { opacity: 1, offset: m2 + (1 - m2) * 0.7 } : { opacity: 0, offset: m2 + (1 - m2) * 0.3 },
      { opacity: 0, offset: 1 },
    ],
    { duration: dur, fill: "forwards" },
  );
  if (emerge) splash(sLane, 0);
  if (dive) splash(dLane, dur - tail * 0.2);
  const anim = el.animate(kf, { duration: dur, fill: "forwards" });
  finishTrip(id, el, anim, onDone, {
    t0: performance.now(),
    head,
    sLane,
    from,
    rolling: (t) => (t < head || t > head + plan.T ? null : rollingOn(plan, t - head)),
    stale: false,
  });
}

// where a puck is `t` into a plan's taxi, how fast it goes, and the way ahead of it
function rollingOn(plan: Plan, t: number) {
  const s = plan.sOf(t);
  return { p: plan.pointAt(s), v: plan.vOf(t), a: plan.a, ahead: (d: number) => plan.pointAt(Math.min(plan.S, s + d)) };
}

function finishTrip(id: string, el: HTMLElement, anim: Animation, onDone: () => void, trip: Trip): void {
  trips.set(id, trip);
  const fin = () => {
    if (trip.stale) return; // rerouted: the new trip finishes it
    trips.delete(id);
    el.classList.remove("traveling");
    for (const n of el.querySelectorAll<HTMLElement>(".puck, .cover")) n.getAnimations().forEach((x) => x.cancel());
    onDone();
  };
  anim.onfinish = fin;
  anim.oncancel = fin;
}

// A new target while the puck is rolling: if it lies ahead, carry on at speed and turn off where
// the new route leaves the old one; if it's behind, brake to a stop on the way it was going and
// head back. Then arrive like any trip (spine retracts, or a dive into a folded lane's label).
function rerouteTravel(id: string, el: HTMLElement, roll: NonNullable<ReturnType<Trip["rolling"]>>, fromColor: string, dLane: Lane, to: Rect, onDone: () => void): void {
  const dive = miaFolded.value && RAIL_LANES.includes(dLane);
  const dstLabel = dive ? railLabelPoint(dLane) : null;
  const dstRail = dstLabel ? { x: rail.value.xRailV, y: dstLabel.y } : null;
  const dest = dstRail ? puckAt(dstRail) : to;
  const routeAt = (p: Pt) => [p, ...routeFrom(snapDock(p), dLane, dest), { x: dest.x + dest.w / 2, y: dest.y + dest.h / 2 }];
  const heading = unit(roll.p, roll.ahead(3));
  let pts = routeAt(roll.p);
  const next = pts.find((q) => Math.hypot(q.x - roll.p.x, q.y - roll.p.y) > 2) ?? pts[pts.length - 1];
  const turn = unit(roll.p, next);
  const back = roll.v > 0.02 && heading.x * turn.x + heading.y * turn.y < -0.3;
  // braking: keep going the way it was until it stops
  const tb = back ? roll.v / roll.a : 0;
  const brakeAt = (t: number) => roll.ahead(roll.v * t - 0.5 * roll.a * t * t);
  if (back) pts = routeAt(brakeAt(tb));
  const plan = planPath(pts, back ? 0 : roll.v);

  const toColor = el.querySelector<HTMLElement>(".strip")?.style.getPropertyValue("--lane-c") || LANE_COLOR[dLane] || LANE_COLOR.mia;
  el.style.setProperty("--puck", toColor);
  el.classList.add("traveling");
  const tail = dive ? hopMs() : spineMs();
  const dur = tb + plan.T + tail;
  const m1 = tb / dur;
  const m2 = (tb + plan.T) / dur;
  fadeLaneColor(el, fromColor, dur, [0, m2]);
  el.animate(
    [{ "--puck": fromColor, offset: 0 }, { "--puck": toColor, offset: m2 }, { "--puck": toColor, offset: 1 }] as Keyframe[],
    { duration: dur, easing: "linear" },
  );
  const at = (q: Pt, offset: number, easing = "linear"): Keyframe => ({ transform: `translate(${q.x - PUCK_W / 2}px, ${q.y - PUCK_H / 2}px)`, width: `${PUCK_W}px`, height: `${PUCK_H}px`, offset, easing });
  const kf: Keyframe[] = [];
  if (back) for (let k = 0; k <= 10; k++) kf.push(at(brakeAt((tb * k) / 10), (m1 * k) / 10));
  const N = Math.max(16, Math.min(90, Math.round(plan.T / 14)));
  for (let k = back ? 1 : 0; k <= N; k++) kf.push(at(plan.pointAt(plan.sOf((plan.T * k) / N)), m1 + ((m2 - m1) * k) / N, k === N ? "ease-out" : "linear"));
  if (dstLabel && dstRail) kf.push(...hopFrames(dstRail, dstLabel, true, m2, 1).slice(1));
  else
    kf.push(
      { transform: `translate(${to.x}px, ${to.y}px)`, width: `${to.w}px`, height: `${to.h}px`, offset: m2 + (1 - m2) * (1 - SWEEP) },
      { transform: `translate(${to.x}px, ${to.y}px)`, width: `${to.w}px`, height: `${to.h}px`, offset: 1 },
    );
  const cover = el.querySelector<HTMLElement>(".cover");
  const puck = el.querySelector<HTMLElement>(".puck");
  const sweepOut = m2 + (1 - m2) * (1 - SWEEP);
  cover?.animate(
    [{ width: "100%", opacity: 1, offset: 0 }, { width: "100%", opacity: 1, offset: dive ? 1 : sweepOut, easing: "ease-in-out" }, ...(dive ? [] : [{ width: "4px", opacity: 1, offset: 1 }])],
    { duration: dur, fill: "forwards" },
  );
  puck?.animate(
    [{ opacity: 1, offset: 0 }, { opacity: 1, offset: m2 }, dive ? { opacity: 1, offset: m2 + (1 - m2) * 0.7 } : { opacity: 0, offset: m2 + (1 - m2) * 0.3 }, { opacity: 0, offset: 1 }],
    { duration: dur, fill: "forwards" },
  );
  if (dive) splash(dLane, dur - tail * 0.2);
  const anim = el.animate(kf, { duration: dur, fill: "forwards" });
  finishTrip(id, el, anim, onDone, {
    t0: performance.now(),
    head: tb,
    sLane: dLane,
    from: to,
    rolling: (t) => {
      if (t < tb) {
        const v = roll.v - roll.a * t;
        const d0 = roll.v * t - 0.5 * roll.a * t * t;
        return { p: brakeAt(t), v, a: roll.a, ahead: (d: number) => roll.ahead(d0 + d) };
      }
      return t > tb + plan.T ? null : rollingOn(plan, t - tb);
    },
    stale: false,
  });
}

function fadeIn(el: HTMLElement): void {
  el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300, easing: "ease-out" });
}

// minimal scroll (in a lane's axis) that brings a local slot fully into the visible band
function revealScroll(lane: Lane, to: Rect): Pt {
  const el = laneEls[lane];
  const b = bands.value[lane];
  const c = laneContent.value[lane];
  const cur = laneScroll(lane);
  if (!el) return cur;
  if (b.axis === "y") {
    const client = el.clientHeight;
    let y = cur.y;
    if (to.y < cur.y) y = to.y;
    else if (to.y + to.h > cur.y + client) y = to.y + to.h - client;
    return { x: 0, y: Math.max(0, Math.min(y, Math.max(0, c.h - client))) };
  }
  const client = el.clientWidth;
  let x = cur.x;
  if (to.x < cur.x) x = to.x;
  else if (to.x + to.w > cur.x + client) x = to.x + to.w - client;
  return { x: Math.max(0, Math.min(x, Math.max(0, c.w - client))), y: 0 };
}

function scrollLaneTo(lane: Lane, s: Pt): void {
  laneEls[lane]?.scrollTo({ left: s.x, top: s.y, behavior: "smooth" });
}

// keep a stage rect inside a lane's band (used for the hover case: land at the near edge)
function clampToBand(r: Rect, lane: Lane): Rect {
  const b = bands.value[lane];
  return {
    x: Math.max(b.x, Math.min(r.x, b.x + b.w - r.w)),
    y: Math.max(b.y, Math.min(r.y, b.y + b.h - r.h)),
    w: r.w,
    h: r.h,
  };
}

// is a local slot currently within the lane's visible band (no scroll needed)?
function slotVisible(lane: Lane, to: Rect): boolean {
  const el = laneEls[lane];
  if (!el) return true;
  const b = bands.value[lane];
  const s = laneScroll(lane);
  return b.axis === "y" ? to.y >= s.y && to.y + to.h <= s.y + el.clientHeight : to.x >= s.x && to.x + to.w <= s.x + el.clientWidth;
}

async function animateChanges(): Promise<void> {
  const root = stage.value;
  if (!root) return;
  const cur = rects.value;
  // The 1s clock tick re-renders us; skip the whole pass unless a strip's lane/slot changed.
  // (Scroll position deliberately isn't in the signature — scrolling must not trigger a pass.)
  const sig =
    `${skyW.value}x${skyH.value}|${miaFolded.value}|` +
    LANE_KEYS.map((k) => `${k}:` + listFor(k).value.map((a) => `${a.id}@${cur[a.id]?.x},${cur[a.id]?.y},${cur[a.id]?.w},${cur[a.id]?.h}`).join(",")).join(";");
  if (sig === lastAnimSig) return;
  lastAnimSig = sig;

  // folding the rail resizes its strips (to nothing and back): snap, like a window resize, so the
  // remembered rects are the real ones before a strip next taxis out of it
  const resized = prevW !== skyW.value || prevH !== skyH.value || prevFolded !== miaFolded.value || railWAnim.value !== null || railWasAnim;
  railWasAnim = railWAnim.value !== null;
  prevW = skyW.value;
  prevH = skyH.value;
  prevFolded = miaFolded.value;

  const all = allAircraft.value;

  // lane changes (movers) — collected first so we can time source-lane gap-closes
  const moves: { id: string; from: Rect; to: Rect; pLane: Lane; lane: Lane }[] = [];
  for (const a of all) {
    const to = cur[a.id];
    const from = prevRects[a.id];
    const pLane = prevLane[a.id];
    const lane = laneOf(a);
    if (to && from && pLane && pLane !== lane) moves.push({ id: a.id, from, to, pLane, lane });
  }
  const arrived = new Set<Lane>();
  const closeDelays = new Map<Lane, number>();
  for (const m of moves) {
    arrived.add(m.lane);
    closeDelays.set(m.pLane, Math.max(closeDelays.get(m.pLane) ?? 0, exitClearTime(m.pLane, stageRect(m.pLane, m.from), m.lane, stageRect(m.lane, m.to))));
  }

  // Re-anchor each SOURCE lane so removing a strip doesn't make the viewport jump. Strips after
  // the departed one reflow toward the origin by one stride; we shift the lane's scroll back by
  // one stride per strip that left from before the viewport (clamped to the new extent) so the
  // remaining strips stay visually put. Runs in onUpdated (post-patch, pre-paint) → never seen.
  // A re-anchored lane's reflow must SNAP (not glide): gliding while the scroll jumps back would
  // make those strips hop a stride and slide back. With both instant, the view is perfectly still.
  const reanchored = new Set<Lane>();
  const bySrc = new Map<Lane, typeof moves>();
  for (const m of moves) { const g = bySrc.get(m.pLane) ?? []; g.push(m); bySrc.set(m.pLane, g); }
  for (const [lane, ms] of bySrc) {
    const el = laneEls[lane];
    if (!el) continue;
    const axis = bands.value[lane].axis;
    const step = laneStep(lane);
    const sPre = axis === "y" ? scrollSnap[lane]?.y ?? 0 : scrollSnap[lane]?.x ?? 0;
    let removedBefore = 0;
    for (const m of ms) { if ((axis === "y" ? m.from.y : m.from.x) < sPre) removedBefore++; }
    if (removedBefore === 0) continue; // nothing left of the viewport → normal glide is fine
    const c = laneContent.value[lane];
    const max = axis === "y" ? Math.max(0, c.h - el.clientHeight) : Math.max(0, c.w - el.clientWidth);
    const target = Math.max(0, Math.min(sPre - removedBefore * step, max));
    if (axis === "y") el.scrollTop = target; else el.scrollLeft = target;
    reanchored.add(lane);
  }

  // within-lane reflow + fresh enters (on the resting container elements)
  for (const a of all) {
    const to = cur[a.id];
    if (!to) continue;
    const from = prevRects[a.id];
    const lane = laneOf(a);
    const pLane = prevLane[a.id];
    if (from && pLane && pLane !== lane) continue; // mover → handled below
    const el = root.querySelector<HTMLElement>(`.lane-scroll [data-fid="${a.id}"]`);
    if (!el) continue;
    if (!from) {
      if (!resized) fadeIn(el);
    } else if (resized || reanchored.has(lane)) {
      continue; // re-anchored → snap to the new slot so the compensated scroll stays still
    } else if (from.x !== to.x || from.y !== to.y || from.w !== to.w || from.h !== to.h) {
      const closing = closeDelays.has(lane) && !arrived.has(lane);
      glide(el, from, to, closing ? (closeDelays.get(lane) ?? 0) : 0);
    }
  }

  // movers: lift onto the stage, auto-scroll the destination to reveal the slot (unless the
  // pointer is over that lane), taxi as the real element, then drop back into the list.
  if (moves.length) {
    for (const m of moves) {
      // suppress the reveal-scroll when you're reading the destination lane, or when YOU
      // triggered this move (land/unland/note) — don't yank the view to chase the strip.
      const suppress = hoverLane.value === m.lane || userMoved.has(m.id);
      userMoved.delete(m.id);
      if (suppress) {
        // land at the real slot if it's already visible, else fly in at the near edge and
        // let the list absorb it — the scroll position stays put.
        travelDest[m.id] = slotVisible(m.lane, m.to) ? stageRect(m.lane, m.to) : clampToBand(stageRect(m.lane, m.to), m.lane);
      } else {
        const finalScroll = revealScroll(m.lane, m.to);
        travelDest[m.id] = stageRect(m.lane, m.to, finalScroll);
        scrollLaneTo(m.lane, finalScroll);
      }
      traveling.add(m.id);
    }
    await nextTick();
    for (const m of moves) {
      const el = root.querySelector<HTMLElement>(`.travel-layer [data-fid="${m.id}"]`);
      const done = () => { traveling.delete(m.id); delete travelDest[m.id]; };
      if (!el) { done(); continue; }
      puckTravel(m.id, el, m.pLane, stageRect(m.pLane, m.from), m.lane, travelDest[m.id], done);
    }
  }

  prevRects = { ...cur };
  prevLane = Object.fromEntries(all.map((a) => [a.id, laneOf(a)])) as Record<string, Lane>;
  refreshFades(); // content/size may have changed which edges overflow
}
onUpdated(() => { void animateChanges(); });

// ---- debug actions ----------------------------------------------------------------
function onSlotClick(id: string, e: Event): void {
  if (!props.debug) return;
  e.stopPropagation();
  e.preventDefault();
  emit("dbgCycle", id);
}
</script>

<template>
  <div class="sky">
    <div ref="stage" class="stage">
    <div v-for="(c, i) in corridors" :key="'c' + i" class="corridor" :style="{ transform: `translate(${c.x}px, ${c.y}px)`, width: c.w + 'px', height: c.h + 'px', borderRadius: c.radius }"></div>
    <svg class="taxi-svg" :viewBox="`0 0 ${skyW} ${skyH}`" preserveAspectRatio="none"><path :d="taxiPath" /></svg>

    <!-- the rail's gutter is one hover target: a click anywhere folds the rail, a label opens its grid -->
    <div
      class="mia-gutter"
      role="button"
      :style="{ transform: `translate(0px, ${TOP}px)`, width: LABEL_W + 'px', height: L.railH + 'px' }"
      :aria-label="miaFolded ? 'Show the rail' : 'Fold the rail away'"
      :title="miaFolded ? 'Show Hangar and MIA' : 'Fold Hangar and MIA away'"
      @click="toggleMia"
    >
      <div
        v-for="z in zones.filter((x) => RAIL_LANES.includes(x.lane))"
        :key="z.k"
        class="gutter-part"
        :data-lane="z.lane"
        :style="{ height: z.h + 'px', color: z.c }"
      >
        <i class="ti" :class="miaFolded ? 'ti-chevron-right' : 'ti-chevron-left'"></i>
        <button class="lane-label mia-label" :title="`Open ${z.k} grid`" @click.stop="listFor(z.lane).value.length && (openGrid = z.lane)">
          <span>{{ z.k }}<span class="lane-count">{{ listFor(z.lane).value.length }}</span></span>
        </button>
        <i class="ti" :class="miaFolded ? 'ti-chevron-right' : 'ti-chevron-left'"></i>
      </div>
    </div>
    <template v-for="z in zones" :key="z.k">
      <button
        v-if="!RAIL_LANES.includes(z.lane)"
        class="lane-label"
        :style="{ transform: `translate(${z.x}px, ${z.y}px)`, width: LABEL_W + 'px', height: z.h + 'px', color: z.c }"
        :title="`Open ${z.k} grid`"
        @click="openGrid = z.lane"
      ><span>{{ z.k }}<span class="lane-count">{{ listFor(z.lane).value.length }}</span></span></button>
    </template>

    <div
      v-if="engines?.length"
      class="engines"
      role="status"
      :style="{ transform: `translate(${L.cardX}px, ${L.landedY + CARD_H + 6}px)`, width: L.bandRight - L.cardX + 'px' }"
    >
      <span class="beacon" aria-hidden="true"></span>
      <span class="eng-text">{{ engines.length === 1 ? "Dev server still running" : `${engines.length} dev servers still running` }}</span>
      <span class="eng-list mono">
        <span v-for="e in engines" :key="e.pid" :title="`${e.label} · ${e.title}`">{{ e.ports.map((p) => ":" + p).join(" ") }}</span>
      </span>
      <button class="eng-stop" :disabled="stopping" @click="stopAll"><i class="ti" :class="stopping ? 'ti-loader-2 spin' : 'ti-player-stop'"></i>{{ engines.length > 1 ? "Stop all" : "Stop" }}</button>
    </div>

    <!-- resting strips: each lane is a clipped scroll container; strips inside use local coords -->
    <div
      v-for="lane in LANE_KEYS"
      :key="lane"
      v-show="!RAIL_LANES.includes(lane) || !miaFolded || railWAnim !== null"
      class="lane-scroll"
      :ref="setLaneEl(lane)"
      :style="laneBoxStyle(lane)"
      @wheel="onLaneWheel(lane, $event)"
      @scroll="updateFade(lane)"
      @mouseenter="hoverLane = lane"
      @mouseleave="hoverLane === lane && (hoverLane = null)"
    >
      <div class="lane-content" :style="laneContentStyle(lane)">
        <div
          v-for="a in laneItems[lane]"
          :key="a.id"
          class="slot"
          :class="{ 'debug-hit': debug }"
          :data-fid="a.id"
          :style="rectStyle(rects[a.id])"
          @click.capture="onSlotClick(a.id, $event)"
        >
          <Strip
            :aircraft="a"
            :now="now"
            @set-note="onSetNote"
            @remove-note="onRemoveNote"
            @land="onLand"
            @unland="onUnland"
            @open="(id) => emit('open', id)"
          />
          <div class="cover"></div>
          <div class="puck" v-html="CLAUDE_MARK"></div>
        </div>
      </div>
    </div>

    <!-- travel layer: strips lifted onto the open stage while taxiing between lanes -->
    <div class="travel-layer">
      <div v-for="a in travelItems" :key="a.id" class="slot" :data-fid="a.id" :style="rectStyle(travelDest[a.id])" @click.capture="onSlotClick(a.id, $event)">
        <Strip
          :aircraft="a"
          :now="now"
          @set-note="onSetNote"
          @remove-note="onRemoveNote"
          @land="onLand"
          @unland="onUnland"
          @open="(id) => emit('open', id)"
        />
        <div class="cover"></div>
          <div class="puck" v-html="CLAUDE_MARK"></div>
      </div>
    </div>
    </div>

    <div v-if="openGrid && gridItems.length" class="drawer-overlay" @click.self="openGrid = null">
      <div class="drawer-panel">
        <div class="drawer-panel-h">
          <span><i class="ti ti-layers-subtract"></i> {{ zones.find((z) => z.lane === openGrid)?.k ?? openGrid }} — {{ gridItems.length }}</span>
          <button class="icon" aria-label="close" @click="openGrid = null"><i class="ti ti-x"></i></button>
        </div>
        <div class="drawer-panel-grid">
          <Strip
            v-for="a in gridItems"
            :key="a.id"
            :aircraft="a"
            :now="now"
            @set-note="onSetNote"
            @remove-note="onRemoveNote"
            @land="onLand"
            @unland="onUnland"
            @open="(id) => emit('open', id)"
          />
        </div>
      </div>
    </div>

    <div v-if="debug" class="dbg-bar">
      <button @click="emit('dbgStep')"><i class="ti ti-arrow-move-right"></i> Step</button>
      <button @click="emit('dbgShuffle')"><i class="ti ti-arrows-shuffle"></i> Shuffle</button>
      <button @click="emit('dbgReset')"><i class="ti ti-rotate"></i> Reset</button>
      <label class="dbg-speed">speed <input type="range" min="200" max="3000" step="100" v-model.number="travelMs" /> <span class="mono">{{ travelMs }}ms</span></label>
      <span class="dbg-tip">click a strip → next lane</span>
    </div>
  </div>
</template>

<style scoped>
.sky { position: relative; flex: 1; min-height: 0; overflow: hidden; margin-top: 8px; }
.stage { position: absolute; inset: 16px; }
.corridor { position: absolute; top: 0; left: 0; background: var(--taxiway, #090c11); pointer-events: none; }
.taxi-svg { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 1; }
.taxi-svg path { fill: none; stroke: var(--taxi-line, #d9a441); stroke-width: 1.5; stroke-linecap: round; opacity: 0.3; }
/* lane names double as the "open grid" control */
.mia-gutter { position: absolute; top: 0; left: 0; z-index: 3; display: flex; flex-direction: column; justify-content: space-between; cursor: pointer; border-radius: 5px; box-sizing: border-box; transition: background-color 0.15s ease; }
.mia-gutter:hover { background: rgba(255, 255, 255, 0.05); }
.gutter-part { flex: none; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; }
.gutter-part > .ti { font-size: 11px; opacity: 0.6; transition: opacity 0.15s ease; }
.mia-gutter:hover .gutter-part > .ti { opacity: 1; }
/* the label inside the gutter flows in its column instead of covering the whole height */
.lane-label.mia-label { position: static; transform: none; width: 100%; padding: 4px 0; }
.lane-label.mia-label .lane-count { position: static; }
.engines { position: absolute; top: 0; left: 0; height: 20px; display: flex; align-items: center; gap: 8px; font-size: 11px; color: var(--text-dim); z-index: 3; min-width: 0; }
.beacon { width: 6px; height: 6px; border-radius: 50%; background: var(--green); flex: none; animation: beacon 2.4s ease-in-out infinite; }
@keyframes beacon { 0%, 100% { opacity: 0.4; } 50% { opacity: 1; } }
.eng-text { white-space: nowrap; }
.eng-list { display: inline-flex; gap: 8px; color: var(--text-faint); overflow: hidden; white-space: nowrap; min-width: 0; }
.eng-stop { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; padding: 1px 7px; border-radius: 6px; color: var(--text-dim); white-space: nowrap; flex: none; }
.eng-stop:hover { background: rgba(255, 255, 255, 0.06); color: var(--text-hi); }
.eng-stop:disabled { opacity: 0.6; cursor: default; }
.eng-stop:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
.eng-stop .spin { display: inline-block; animation: eng-spin 0.9s linear infinite; }
@keyframes eng-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .beacon { animation: none; opacity: 1; } }
.lane-label { all: unset; position: absolute; top: 0; left: 0; display: flex; align-items: center; justify-content: center; z-index: 3; cursor: pointer; box-sizing: border-box; }
.lane-label span { writing-mode: vertical-rl; transform: rotate(180deg); font-size: 10px; font-weight: 600; letter-spacing: 1.5px; text-transform: uppercase; color: currentColor; white-space: nowrap; opacity: 0.85; transition: opacity 0.15s ease; }
.lane-label:hover span { opacity: 1; text-decoration: underline; }
/* The count trails the name but is taken out of flow (absolute, just past the text's inline
   end), so the centred name never moves when the count gains a digit — it only grows outward. */
.lane-label span { position: relative; }
.lane-label .lane-count { position: absolute; inset-inline-start: 100%; inset-block-start: 0; writing-mode: inherit; transform: none; font-variant-numeric: tabular-nums; letter-spacing: 0.5px; opacity: 1; text-decoration: none; }
.lane-label .lane-count::before { content: "·"; margin-inline: 5px; }
/* each lane is a clipping scroll container. Scrollbars are HIDDEN (not just thin): a classic
   space-taking bar — which non-overlay platforms always render — eats into the fixed card
   height/width and clips the strips. Scroll still works by wheel/trackpad; the lane name opens
   the full grid as the "see everything" backup. */
.lane-scroll { position: absolute; top: 0; left: 0; z-index: 2; overscroll-behavior: contain; scrollbar-width: none; -ms-overflow-style: none; }
.lane-scroll::-webkit-scrollbar { width: 0; height: 0; display: none; }
.lane-content { position: relative; }
.slot { position: absolute; top: 0; left: 0; overflow: hidden; z-index: 2; }
.slot.debug-hit { cursor: pointer; }
/* a strip is remounted whenever it moves between the travel layer and a lane: no mount animation
   here (the board fades in genuinely new strips itself), or it blinks on every lane change */
.slot :deep(.strip) { height: 100%; transition: opacity 0.18s ease; }
.slot :deep(.strip:not(.flash)) { animation: none; }
/* travel layer sits above the resting lanes so a taxiing strip crosses over them + the corridors */
.travel-layer { position: absolute; inset: 0; z-index: 5; pointer-events: none; }
.travel-layer .slot { overflow: visible; }
/* the puck is the strip's spine colour swept across it, with the mark on top */
.cover { position: absolute; left: 0; top: 0; bottom: 0; width: 4px; background: var(--puck, var(--lane-mia)); opacity: 0; pointer-events: none; }
.puck { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: var(--bg, #0b0f14); font-size: 15px; opacity: 0; pointer-events: none; }
.slot.traveling { z-index: 5; overflow: hidden; border-radius: 8px; }

/* lane overview grid (opened from a lane name) */
.drawer-overlay { position: absolute; inset: 0; z-index: 40; background: rgba(6, 9, 13, 0.66); display: flex; align-items: center; justify-content: center; padding: 28px; }
.drawer-panel { width: min(1100px, 92%); max-height: 84%; display: flex; flex-direction: column; background: var(--panel); border: 0.5px solid var(--border); border-radius: 12px; box-shadow: 0 18px 60px rgba(0, 0, 0, 0.5); overflow: hidden; }
.drawer-panel-h { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 12px 14px; border-bottom: 0.5px solid var(--border-soft); font-size: 13px; font-weight: 500; color: var(--text); text-transform: capitalize; }
.drawer-panel-h .icon { all: unset; cursor: pointer; display: inline-flex; padding: 4px; border-radius: 6px; color: var(--text-faint); font-size: 15px; }
.drawer-panel-h .icon:hover { background: rgba(255, 255, 255, 0.08); color: var(--text-dim); }
.drawer-panel-grid { flex: 1; min-height: 0; overflow-y: auto; display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); grid-auto-rows: 132px; gap: 8px; padding: 12px 14px; align-content: start; }

.dbg-bar { position: absolute; top: 0; right: 0; z-index: 6; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: flex-end; background: var(--panel); border: 0.5px solid var(--border); border-radius: 8px; padding: 6px 10px; font-size: 12px; }
.dbg-bar button { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; color: var(--text-dim); border: 0.5px dashed var(--border); border-radius: 6px; padding: 2px 8px; }
.dbg-bar button:hover { color: var(--text-hi); border-color: var(--gray); }
.dbg-speed { display: inline-flex; align-items: center; gap: 6px; color: var(--text-dim); }
.dbg-speed input { width: 90px; }
.dbg-tip { color: var(--text-faint); }
</style>
