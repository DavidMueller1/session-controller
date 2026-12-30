import { ref, shallowRef } from "vue";
import { createDemo, demoCost, demoPlan, isDemo, isDemoTour } from "./demo";
import { isFlashing, projectName } from "./format";
import type { Aircraft, AnthropicStatus, CostSummary, HooksHealth, ItermOffer, PlanUsage, WsMessage } from "./types";

/** how long a strip must stay in holding before we notify. 0 = fire immediately.
 *  (A larger value would suppress the session you're actively replying to.) */
const HOLD_NOTIFY_DELAY = 0;

/**
 * Live board state over the backend WebSocket, with auto-reconnect. The server is the
 * source of truth (including notes); we just render what it pushes.
 */
export function useBoard(opts: { notify?: boolean } = {}) {
  // the compact menu-bar panel shares this composable but must NOT raise notifications —
  // the full dashboard is the notification surface, and two would double-ping.
  const notifyAllowed = opts.notify !== false;
  const aircraft = shallowRef<Aircraft[]>([]);
  const status = ref<AnthropicStatus | null>(null);
  const health = ref<HooksHealth | null>(null);
  const cost = ref<CostSummary | null>(null);
  const plan = ref<PlanUsage | null>(null);
  // the same, per Claude account (cost/plan above are the default account's)
  const costs = ref<Record<string, CostSummary>>({});
  const plans = ref<Record<string, PlanUsage | null>>({});
  // Claude moved its desktop session files — the server fell back to a full (slower) scan
  const desktopLayoutChanged = ref(false);
  const itermOffer = ref<ItermOffer | null>(null);
  const connected = ref(false);
  const now = ref(Date.now());
  // build version (for the bottom stamp) + whether the tracked branch is ahead (banner)
  const version = ref("");
  const currentBuild = ref<number | null>(null); // monotonic build number (drives "What's new")
  const update = ref<{ available: boolean; latest: { pretty: string } | null }>({ available: false, latest: null });

  const notifySupported = typeof Notification !== "undefined";
  const notifyEnabled = ref(false);

  let ws: WebSocket | null = null;
  let retry = 0;

  const demo = isDemo ? createDemo() : null;
  const demoRefresh = () => { if (demo) aircraft.value = reconcile(demo.list()); };

  // Reconcile an incoming board against the current one BY ID: reuse the existing object for
  // any strip whose data is unchanged, so its reference is stable and Vue skips re-rendering
  // that Strip. Without this, every update replaced all objects and re-rendered every strip.
  // (The array itself is always new, so reorders/adds/removes still patch.)
  function reconcile(incoming: Aircraft[]): Aircraft[] {
    const prev = new Map(aircraft.value.map((a) => [a.id, a] as const));
    return incoming.map((a) => {
      const old = prev.get(a.id);
      return old && JSON.stringify(old) === JSON.stringify(a) ? old : a;
    });
  }

  // Auto-reload when the server comes back on a NEW build (e.g. after "Update now" restarts
  // it): the running page's JS/CSS are then stale, so reconnecting onto a different build/sha
  // means we reload to pick up the new assets. A plain restart on the SAME code just
  // reconnects — no reload. Skipped in the Vite dev server, where HMR owns reloading.
  let loadedBuildKey: string | null = null;
  function maybeReloadOnNewBuild(cur?: { build: number | null; sha: string }) {
    if (!cur || import.meta.env.DEV) return;
    const key = `${cur.build ?? "?"}·${cur.sha}`;
    if (loadedBuildKey === null) loadedBuildKey = key; // baseline = the build this page loaded with
    else if (key !== loadedBuildKey) location.reload();
  }

  // --- holding notifications ---------------------------------------------------------
  const pending = new Map<string, ReturnType<typeof setTimeout>>();
  const notified = new Set<string>();
  let primed = false; // false => next update baselines (existing holding won't ping)

  function fire(a: Aircraft) {
    if (!notifySupported || Notification.permission !== "granted") return;
    const n = new Notification(`Needs you — ${a.title || a.id}`, {
      body: [projectName(a.project), a.lastEventSummary].filter(Boolean).join(" · "),
      tag: a.id, // same session replaces rather than stacks
      icon: "/notify-icon.png",
    });
    n.onclick = () => {
      window.focus();
      open(a.id);
      n.close();
    };
  }

  function reconcileNotifications(list: Aircraft[]) {
    if (!notifyAllowed || !notifyEnabled.value) return;
    // first update after enabling: baseline everything currently holding as
    // already-handled so we don't ping for sessions that were waiting before you opted in.
    if (!primed) {
      notified.clear();
      for (const a of list) if (isFlashing(a)) notified.add(a.id);
      primed = true;
      return;
    }
    const holding = new Set(list.filter(isFlashing).map((a) => a.id));
    // a session that left holding (you replied / parked it) clears its timer + memory,
    // so the next time it comes back to you it can notify again.
    for (const [id, t] of pending) if (!holding.has(id)) (clearTimeout(t), pending.delete(id));
    for (const id of [...notified]) if (!holding.has(id)) notified.delete(id);
    // newly holding → notify once it has settled for HOLD_NOTIFY_DELAY
    for (const id of holding) {
      if (pending.has(id) || notified.has(id)) continue;
      pending.set(
        id,
        setTimeout(() => {
          pending.delete(id);
          const cur = aircraft.value.find((x) => x.id === id);
          if (cur && isFlashing(cur)) {
            fire(cur);
            notified.add(id);
          }
        }, HOLD_NOTIFY_DELAY),
      );
    }
  }

  async function toggleNotify() {
    if (!notifySupported || !notifyAllowed) return;
    if (notifyEnabled.value) {
      notifyEnabled.value = false;
      pending.forEach(clearTimeout);
      pending.clear();
      notified.clear();
      primed = false;
      localStorage.setItem("fc-notify", "0");
      return;
    }
    let perm = Notification.permission;
    if (perm === "default") perm = await Notification.requestPermission();
    if (perm !== "granted") return;
    primed = false; // next update baselines current holding, then notifies on new entries
    notifyEnabled.value = true;
    localStorage.setItem("fc-notify", "1");
    reconcileNotifications(aircraft.value); // baseline immediately against what's on screen
  }

  // -----------------------------------------------------------------------------------

  function wsUrl(): string {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    return `${proto}://${location.host}/ws`;
  }

  function connect() {
    ws = new WebSocket(wsUrl());
    ws.onopen = () => {
      connected.value = true;
      retry = 0;
    };
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data) as WsMessage;
      if (msg.type === "snapshot" || msg.type === "update") {
        aircraft.value = reconcile(msg.aircraft);
        reconcileNotifications(msg.aircraft);
      } else if (msg.type === "status") {
        status.value = msg.status;
      } else if (msg.type === "health") {
        health.value = msg.health;
      } else if (msg.type === "cost") {
        cost.value = msg.cost;
        costs.value = msg.accounts ?? { default: msg.cost };
      } else if (msg.type === "plan") {
        plan.value = msg.plan;
        plans.value = msg.accounts ?? { default: msg.plan };
      } else if (msg.type === "layout") {
        desktopLayoutChanged.value = msg.desktopLayoutChanged;
      } else if (msg.type === "iterm") {
        itermOffer.value = msg.offer;
      } else if (msg.type === "version") {
        version.value = msg.current?.pretty ?? "";
        currentBuild.value = msg.current?.build ?? null;
        update.value = { available: msg.updateAvailable, latest: msg.latest };
        maybeReloadOnNewBuild(msg.current);
      }
    };
    ws.onclose = () => {
      connected.value = false;
      retry = Math.min(retry + 1, 6);
      setTimeout(connect, 500 * retry);
    };
    ws.onerror = () => ws?.close();
  }

  function start() {
    if (demo) {
      connected.value = true;
      cost.value = demoCost;
      plan.value = demoPlan;
      costs.value = { default: demoCost };
      plans.value = { default: demoPlan };
      demoRefresh();
      if (isDemoTour) setInterval(() => (demo.tourStep(), demoRefresh()), 3500);
      setInterval(() => (now.value = Date.now()), 5000);
      return;
    }
    if (notifyAllowed && notifySupported && Notification.permission === "granted" && localStorage.getItem("fc-notify") === "1") {
      notifyEnabled.value = true; // first snapshot baselines via the `primed` guard
    }
    connect();
    // Drives strip AGE text only (the header clock is its own 1s component). Ages are coarse
    // ("3m", "2h"), so a 5s cadence is plenty — and it cuts board-wide re-renders 5×.
    setInterval(() => (now.value = Date.now()), 5000);
  }

  async function setNote(id: string, note: string, tag: string | null = null) {
    if (demo) return (demo.setNote(id, note), demoRefresh());
    await fetch(`/api/aircraft/${encodeURIComponent(id)}/note`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ note, tag }),
    });
  }

  async function removeNote(id: string) {
    if (demo) return (demo.removeNote(id), demoRefresh());
    await fetch(`/api/aircraft/${encodeURIComponent(id)}/note`, { method: "DELETE" });
  }

  async function land(id: string) {
    if (demo) return (demo.land(id), demoRefresh());
    await fetch(`/api/aircraft/${encodeURIComponent(id)}/landed`, { method: "POST" });
  }

  async function unland(id: string) {
    if (demo) return (demo.unland(id), demoRefresh());
    await fetch(`/api/aircraft/${encodeURIComponent(id)}/landed`, { method: "DELETE" });
  }

  /** ask the menu-bar app (via its badge poll) to apply the available update now */
  const updating = ref(false);
  async function applyUpdate() {
    updating.value = true;
    try {
      await fetch("/api/update", { method: "POST" });
    } catch {
      /* ignore — button resets below */
    }
    // the app relaunches / the server restarts on success and the banner clears itself;
    // reset after a grace period so the button isn't stuck if nothing happened.
    setTimeout(() => (updating.value = false), 20_000);
  }

  /** transient one-liner for a click that could not be routed anywhere (auto-clears) */
  const openHint = ref<string | null>(null);
  let hintTimer: ReturnType<typeof setTimeout> | null = null;

  function hint(msg: string | null) {
    if (hintTimer) clearTimeout(hintTimer);
    openHint.value = msg;
    if (msg) hintTimer = setTimeout(() => (openHint.value = null), 3500);
  }

  async function open(id: string) {
    if (demo) return;
    try {
      const res = await fetch(`/api/aircraft/${encodeURIComponent(id)}/open`, { method: "POST" });
      const body = (await res.json()) as { ok?: boolean; action?: string };
      // the session is gone and we never recorded its host — better no jump than a
      // surprise window (see src/open.ts)
      if (body.ok === false) hint(body.action === "unknown-host" ? "Unknown host — this session's terminal is gone" : "Could not focus this session");
      else hint(null);
    } catch {
      hint("Could not focus this session");
    }
  }

  return { aircraft, status, health, cost, plan, costs, plans, desktopLayoutChanged, itermOffer, connected, now, version, currentBuild, update, updating, applyUpdate, start, setNote, removeNote, land, unland, open, openHint, notifySupported, notifyEnabled, toggleNotify };
}
