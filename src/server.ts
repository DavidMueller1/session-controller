import fs from "node:fs";
import path from "node:path";
import staticPlugin from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import { ACCOUNTS, DEFAULT_ACCOUNT, accountById } from "./accounts.js";
import { setupAppSessions, ownOrigin } from "./appSessions.js";
import { CONFIG } from "./config.js";
import { DevRunner } from "./devRunner.js";
import { DevServerScanner, stopServerProcess } from "./devServers.js";
import { Engine } from "./engine.js";
import { parseEnv, readEnvFile } from "./envfile.js";
import { type HookSettings, assembleHealth, readHookSettings } from "./hooksHealth.js";
import { type ItermLayout, claudeIds, itermStartedAt, restoreIterm, scanIterm } from "./itermLayout.js";
import { detectSessionHost, openAircraft, reopenTerminalSession } from "./open.js";
import { startStatusPolling } from "./status.js";
import { scanCosts } from "./costScan.js";
import { Store } from "./store.js";
import type { ActivityState, AnthropicStatus, CostSummary, DevServerInfo, DiscoveredSession, HooksHealth, ParkTag } from "./types.js";

/** park tag colours: picked to read on the dark board, apart from the lane colours */
const TAG_COLORS = ["#58a6ff", "#bc8cff", "#f778ba", "#39c5cf", "#d29922", "#ff7b72", "#8ddb8c", "#9ba7b4"];
import { type UpdateStatus, checkForUpdate, getVersion } from "./version.js";
import { readChangelog } from "./changelog.js";
import { type PlanUsage, fetchPlanUsage } from "./planUsage.js";

/** the ws socket type, sourced from @fastify/websocket to avoid importing ws directly */
type WebSocket = import("@fastify/websocket").WebSocket;

function counts(list: DiscoveredSession[]): Record<string, number> {
  return list.reduce<Record<string, number>>((acc, s) => {
    acc[s.state] = (acc[s.state] ?? 0) + 1;
    return acc;
  }, {});
}

/** setting choices: hours until Dormant, and how many landed strips stay on the board */
const DORMANT_HOURS = [8, 24, 48, 72, 120, 168];
const LANDED_KEEP = [10, 20, 50, 100];
const BRANCH_REOPEN_WINDOW_MS = 2 * 60_000;
const LAYOUT_SCAN_MS = 45_000;
const LAYOUT_OFFER_MS = 24 * 3_600_000;

async function main(): Promise<void> {
  const engine = new Engine();
  const store = new Store(CONFIG.dbPath);
  // the quiet time before a strip goes Dormant — a setting, applied before the first scan
  const savedDormant = Number(store.getSetting("dormantHours"));
  if (DORMANT_HOURS.includes(savedDormant)) CONFIG.dormantMs = savedDormant * 3_600_000;
  // how many landed strips stay on the board (the only ones that ever leave it)
  const savedKeep = Number(store.getSetting("landedKeep"));
  let landedKeep = LANDED_KEEP.includes(savedKeep) ? savedKeep : 20;
  // Old boards dropped every strip quiet for 5 days; land those once so they stay gone.
  if (!store.getSetting("landedQuietMigrated")) {
    const n = store.landQuietSince(Date.now() - CONFIG.readWindowMs);
    store.setSetting("landedQuietMigrated", "1");
    if (n) process.stdout.write(`[board] landed ${n} session(s) quiet for 5+ days\n`);
  }
  const app = Fastify({ logger: false });
  await app.register(websocket);

  let notes = store.getNotes();
  let parkTags = readParkTags();
  const tagById = (id: string | null | undefined) => (id ? (parkTags.find((t) => t.id === id) ?? null) : null);
  let landed = store.getLanded();
  let hangar = store.getHangar();
  // Noted sessions stay on the board at any age — tell the engine not to skip them.
  const syncKeepIds = () => engine.setKeepIds(new Set(Object.keys(notes)));
  syncKeepIds();
  // per-repo config (keyed by shared git dir) — dev URL template + start command
  let projectConfig = store.getProjectConfigs();
  // dev servers detected running in each strip's folder (id → info), refreshed on a timer
  let devByAircraft = new Map<string, DevServerInfo>();
  // per-strip worktree root + repo key, resolved on the dev-scan tick (for managed servers)
  let rootByAircraft = new Map<string, string>();
  let repoKeyByAircraft = new Map<string, string>();

  // manages tower-started dev servers (keyed by worktree root); re-adopt any still alive
  const devRunner = new DevRunner(store, path.dirname(CONFIG.dbPath));
  devRunner.adopt();

  // per-repo config falls back to global defaults, stored under this reserved key (never a
  // real repo, since real keys are absolute .git paths). A field resolves repo → global.
  const GLOBAL_KEY = "__global__";
  const eff = (repoKey: string, field: "command" | "install" | "urlTemplate" | "env"): string => {
    const own = projectConfig[repoKey]?.[field] ?? "";
    if (own.trim()) return own;
    return projectConfig[GLOBAL_KEY]?.[field] ?? "";
  };

  // ---- cost ledger -------------------------------------------------------------
  // Live sessions write their running cost into the ledger on every engine update; the
  // backfill fills in everything older than the engine's staleness window (once at start,
  // then on a slow repeat). The board shows today and the running month from the ledger,
  // so both are right even for sessions that have long since dropped off the board.
  // one summary per account (its own projects dir); `costSummary` is the default account's
  let costScanned = false;
  let costByAccount: Record<string, CostSummary> = {};
  let costSummary: CostSummary = { today: 0, month: 0, unpricedSessions: 0, scanned: false };
  let costById = store.costById();

  /** today as YYYY-MM-DD in local time — the key the per-day cost ledger is written under */
  const localToday = (): string => {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  const refreshCost = () => {
    const day = localToday();
    costByAccount = Object.fromEntries(ACCOUNTS.map((a) => [a.id, { ...store.costSummary(day, a.projectsDir + path.sep), scanned: costScanned }]));
    costSummary = costByAccount[DEFAULT_ACCOUNT];
    costById = store.costById();
  };

  const costMsg = () => ({ type: "cost", ts: Date.now(), cost: costSummary, accounts: costByAccount });

  /** write the live sessions' running totals into the ledger */
  const recordLiveCost = (list: DiscoveredSession[]) => {
    const rows = list
      // the ledger is keyed by transcript path, so a strip without one has nothing to record
      .filter((a) => a.source === "cli" && !!a.path && !!a.costTokens)
      .map((a) => ({
        id: a.id,
        path: a.path,
        costUsd: a.costUsd ?? 0,
        tokens: a.costTokens!,
        model: a.model,
        unpriced: !!a.costUnpriced,
        lastActivityAt: a.lastActivityAt,
        byDay: a.costByDay ?? {},
        // The engine reads transcripts incrementally and never stats them here, so we
        // don't know the current size. The store keeps whatever the last backfill recorded.
        fileSize: null,
      }));
    store.recordCost(rows);
  };

  const decorate = (list: DiscoveredSession[]): DiscoveredSession[] =>
    list.map((a) => {
      // note/landed live under this flight's own id once reassign() has run; until then
      // (and defensively) fall back to a superseded predecessor's. Don't carry `landed`
      // onto an actively working continuation — it auto-clears when work resumes anyway.
      const carriedNote = a.supersedes?.map((id) => notes[id]).find(Boolean);
      const carriedLanded = a.state !== "working" && !!a.supersedes?.some((id) => landed.has(id));
      const isLanded = landed.has(a.id) || carriedLanded;
      // Approach = a merged PR, unless landed. A working session wins the lane on the
      // client (working → In-flight), so a merged-but-active session shows In-flight.
      const approach = !isLanded && a.pr?.state === "MERGED";
      const root = rootByAircraft.get(a.id) ?? null;
      const managed = root ? devRunner.managedFor(root) : null;
      // attach the detected dev server, resolving its per-repo URL template + managed flag
      const ds = devByAircraft.get(a.id);
      const devServer = ds ? { ...ds, urlTemplate: eff(ds.repoKey, "urlTemplate") || null, managed: !!managed } : null;
      const repoKey = repoKeyByAircraft.get(a.id);
      const devCommand = repoKey ? eff(repoKey, "command") || null : null;
      const devManaged = managed ? { pid: managed.pid, startedAt: managed.startedAt } : null;
      // a recent crash (within 10 min), only while not currently running
      const exit = root ? devRunner.exitFor(root) : null;
      const devExit = !managed && exit && Date.now() - exit.at < 10 * 60_000 ? exit : null;
      // install affordance for any repo strip; carries running + last-exit state
      const devInstall = root ? (devRunner.installStateFor(root) ?? { running: false, code: null, at: 0 }) : null;
      // Cost of this flight = its own spend plus every predecessor it superseded (a
      // compaction chain is one piece of work to the user, and the money was all spent on
      // it). Live figures win over the ledger; the ledger covers offline strips.
      const ownCost = costById.get(a.id);
      const chain = [a.costUsd != null ? { costUsd: a.costUsd, tokens: a.costTokens!, unpriced: !!a.costUnpriced } : ownCost, ...(a.supersedes ?? []).map((id) => costById.get(id))].filter(
        (c): c is NonNullable<typeof ownCost> => !!c,
      );
      const costUsd = chain.length ? chain.reduce((n, c) => n + c.costUsd, 0) : null;
      const costTokens = chain.length
        ? chain.reduce(
            (t, c) => ({
              input: t.input + c.tokens.input,
              output: t.output + c.tokens.output,
              cacheRead: t.cacheRead + c.tokens.cacheRead,
              cacheWrite: t.cacheWrite + c.tokens.cacheWrite,
            }),
            { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          )
        : null;
      const costUnpriced = chain.some((c) => c.unpriced);
      const n = notes[a.id] ?? carriedNote ?? null;
      return { ...a, note: n?.note || null, noteTag: tagById(n?.tag), hangar: isLanded ? null : hangar.get(a.id) ?? null, landed: isLanded, landedAt: isLanded ? landedAtOf(a) || null : null, approach, devServer, devCommand, devManaged, devExit, devInstall, costUsd, costTokens, costUnpriced };
    });

  // Persistence: a tracked session with no live file right now is still shown from the
  // store, floored to MIA (idle) so nothing you tracked disappears across restarts /
  // vanished files.
  const floorOffline = (s: ActivityState): ActivityState =>
    s === "working" || s === "needs-input" || s === "unknown" ? "idle" : s;
  // a persisted row isn't re-derived by the engine, so age it into Dormant here
  const offlineState = (s: DiscoveredSession): ActivityState =>
    Date.now() - (s.lastActivityAt ?? 0) > CONFIG.dormantMs ? "dormant" : floorOffline(s.state);
  function offlineSessions(): DiscoveredSession[] {
    const liveList = engine.aircraft();
    const live = new Set(liveList.map((a) => a.id));
    // a superseded predecessor is folded into its live continuation — never a strip of its
    // own, even for the brief window before its persisted row is retired.
    const superseded = new Set(liveList.flatMap((a) => a.supersedes ?? []));
    return store
      .getSessions()
      .filter((s) => !live.has(s.id) && !superseded.has(s.id))
      .map((s) => ({ ...s, state: offlineState(s), offline: true }));
  }
  const baseList = (): DiscoveredSession[] => {
    const known = [...engine.aircraft(), ...offlineSessions()];
    return [...known, ...appSessions.pending(new Set(known.map((a) => a.id)))];
  };
  // Only landed strips leave the board: the newest `landedKeep` landings stay (a noted one
  // always does). Everything else stays until you land it.
  const landedAtOf = (a: DiscoveredSession): number =>
    landed.get(a.id) ?? Math.max(0, ...(a.supersedes ?? []).map((id) => landed.get(id) ?? 0));
  const fullList = (): DiscoveredSession[] => {
    const list = decorate(baseList()).map(appSessions.decorate);
    const kept = new Set(
      list
        .filter((a) => a.landed && !a.note && !a.noteTag)
        .sort((x, y) => landedAtOf(y) - landedAtOf(x))
        .slice(0, landedKeep)
        .map((a) => a.id),
    );
    return list.filter((a) => !a.landed || !!a.note || !!a.noteTag || kept.has(a.id));
  };

  const clients = new Set<WebSocket>();
  const broadcast = (msg: unknown) => {
    const data = JSON.stringify(msg);
    for (const c of clients) {
      if (c.readyState === 1) c.send(data);
    }
  };
  const pushUpdate = () => broadcast({ type: "update", ts: Date.now(), aircraft: fullList() });
  const appSessions = setupAppSessions(app, {
    engine,
    store,
    list: () => fullList(),
    push: pushUpdate,
    land: (id) => {
      store.setLanded(id);
      landed = store.getLanded();
    },
  });

  // Backfill the lifetime ledger in the background — the first run over a long history
  // reads a lot of AV-scanned files, so it must never block the board coming up. After
  // that, unchanged transcripts are skipped on size and the repeat is nearly free.
  const runCostScan = () => {
    scanCosts(store)
      .then((r) => {
        costScanned = true;
        refreshCost();
        broadcast(costMsg());
        if (r.priced) process.stdout.write(`[cost] priced ${r.priced} transcript(s), skipped ${r.skipped}\n`);
      })
      .catch(() => {
        /* a failed scan just leaves the ledger as it was; live sessions keep updating it */
      });
  };
  refreshCost();
  runCostScan();
  const costScanTimer = setInterval(runCostScan, CONFIG.costScanMs);

  // Claude/Anthropic service status → top banner
  let anthropicStatus: AnthropicStatus | null = null;
  const stopStatus = startStatusPolling((s) => {
    anthropicStatus = s;
    broadcast({ type: "status", ts: Date.now(), status: s });
  });

  // Hooks-health → second top banner. Settings integrity is read on a slow timer (a
  // Claude update can rewrite settings.json and silently uninstall our hooks); the live
  // write-freshness / fallback counts are recomputed on every board update.
  let hookSettings: HookSettings = readHookSettings();
  let hooksHealth: HooksHealth = assembleHealth(hookSettings, engine.aircraft(), engine.hookStats());
  let hooksHealthSig = "";
  const refreshHealth = (): void => {
    hooksHealth = assembleHealth(hookSettings, engine.aircraft(), engine.hookStats());
    const sig = `${hooksHealth.status}|${hooksHealth.detail}`;
    if (sig === hooksHealthSig) return;
    hooksHealthSig = sig;
    broadcast({ type: "health", ts: Date.now(), health: hooksHealth });
  };
  const healthTimer = setInterval(() => {
    hookSettings = readHookSettings(); // catch settings.json being rewritten
    refreshHealth();
  }, 30_000);

  // Dev-server detection: scan the user's listening ports on a timer, attribute each to
  // the strip whose folder owns it, and push an update only when the mapping changes.
  const devScanner = new DevServerScanner();
  let devSig = "";
  let devScanning = false;
  const refreshDevServers = async (): Promise<void> => {
    if (devScanning) return; // a scan can outlast the 3s tick — don't pile them up
    devScanning = true;
    try {
      // only the strips on the board — not the hidden older landings, nor their folders' git
      const list = fullList();
      // Nothing to detect if no strip has a folder — skip the system-wide `lsof` entirely.
      if (!list.some((a) => a.project)) {
        devRunner.reconcile();
        if (devByAircraft.size || rootByAircraft.size || repoKeyByAircraft.size) {
          devByAircraft = new Map();
          rootByAircraft = new Map();
          repoKeyByAircraft = new Map();
          devSig = "";
          pushUpdate();
        }
        return;
      }
      const map = await devScanner.scan(list);
      // resolve each strip's worktree root + repo key (both cached) so decorate can attach
      // managed-server state and the configured command
      const rootMap = new Map<string, string>();
      const repoMap = new Map<string, string>();
      await Promise.all(
        list.map(async (a) => {
          if (!a.project) return;
          const [root, repo] = await Promise.all([devScanner.resolveRoot(a.project), devScanner.resolveRepo(a.project)]);
          if (root) rootMap.set(a.id, root);
          if (repo) repoMap.set(a.id, repo.key);
        }),
      );
      devRunner.reconcile(); // drop managed servers that exited on their own
      devByAircraft = map;
      rootByAircraft = rootMap;
      repoKeyByAircraft = repoMap;
      // push only when the observable dev state changed (detected ports OR managed pids)
      const detSig = [...map.entries()].map(([id, d]) => `${id}:${d.port}:${d.candidates.map((c) => c.port).join(",")}`).sort();
      const mgSig = [...rootMap.entries()]
        .map(([id, r]) => {
          const inst = devRunner.installStateFor(r);
          return `${id}:${devRunner.managedFor(r)?.pid ?? ""}:${devRunner.exitFor(r)?.at ?? ""}:${inst?.running ? 1 : 0}:${inst?.at ?? ""}`;
        })
        .sort();
      const sig = `${detSig.join("|")}||${mgSig.join("|")}`;
      if (sig !== devSig) {
        devSig = sig;
        pushUpdate();
      }
    } catch {
      /* lsof/git hiccup — keep the last known mapping */
    } finally {
      devScanning = false;
    }
  };
  void refreshDevServers();
  const devTimer = setInterval(() => void refreshDevServers(), CONFIG.devScanMs);

  // landed auto-clears when a session works again — it "starts back up" on its own.
  // The hangar lets go of a strip once its time is up or its session works again (a turn that
  // started after it went in, so one still finishing when you put it away doesn't count).
  function wakeHangar(list: DiscoveredSession[] | null): boolean {
    const now = Date.now();
    const working = new Map((list ?? []).filter((a) => a.state === "working").map((a) => [a.id, a.stateSince ?? a.lastActivityAt ?? now]));
    let changed = false;
    for (const [id, h] of hangar) {
      const since = working.get(id);
      if ((h.until != null && now >= h.until) || (since != null && since > h.at)) {
        store.unsetHangar(id);
        changed = true;
      }
    }
    if (changed) hangar = store.getHangar();
    return changed;
  }
  setInterval(() => {
    if (wakeHangar(null)) pushUpdate();
  }, 30_000).unref();

  function autoUnlandOnWork(list: DiscoveredSession[]): void {
    let changed = false;
    for (const a of list) {
      if (a.state === "working" && landed.has(a.id)) {
        store.unsetLanded(a.id);
        changed = true;
      }
    }
    if (changed) landed = store.getLanded();
  }

  // Auto-land (opt-in): a strip lands once its PR is merged and it isn't working, or once its
  // session is closed (a terminal exited, a desktop session archived). Each trigger lands it only
  // once, so after an unland (by hand, or by working again) it stays put until a new trigger
  // comes along — a resumed session that's closed again is a new one.
  type AutoLand = "off" | "merged" | "closed";
  const AUTO_LAND: AutoLand[] = ["off", "merged", "closed"];
  const storedAutoLand = store.getSetting("autoLand");
  let autoLand: AutoLand = storedAutoLand === "1" ? "merged" : AUTO_LAND.find((m) => m === storedAutoLand) ?? "off";
  let autoLanded = store.getAutoLanded();
  function autoLandTrigger(a: DiscoveredSession): string | null {
    if (autoLand === "merged") return a.pr?.state === "MERGED" && a.state !== "working" ? `pr#${a.pr.number}` : null;
    // a session in our own terminal is a conversation: its process closing doesn't finish it
    if (autoLand === "closed") return a.state === "suspected-done" && !appSessions.owns(a.id) ? `closed@${a.lastActivityAt ?? 0}` : null;
    return null;
  }
  function autoLandSessions(list: DiscoveredSession[]): boolean {
    if (autoLand === "off") return false;
    let changed = false;
    for (const a of list) {
      const trigger = autoLandTrigger(a);
      if (!trigger || autoLanded.get(a.id) === trigger) continue;
      store.setAutoLanded(a.id, trigger);
      autoLanded.set(a.id, trigger);
      if (!landed.has(a.id)) {
        store.setLanded(a.id);
        changed = true;
      }
    }
    if (changed) landed = store.getLanded();
    return changed;
  }

  // Reopen what /branch leaves behind (opt-in): the fork takes over its terminal, so open a tab next
  // to it that resumes the original. Once per fork, only right after the branch, and only in a
  // terminal we can script a new tab in (iTerm2, Terminal.app).
  let reopenBranchParent = store.getSetting("reopenBranchParent") === "1";
  const forksDone = new Set<string>();
  async function reopenBranchParents(list: DiscoveredSession[]): Promise<void> {
    if (!reopenBranchParent) return;
    for (const a of list) {
      const fork = a.forkedFrom;
      if (!fork || forksDone.has(a.id)) continue;
      if (Date.now() - fork.at > BRANCH_REOPEN_WINDOW_MS || store.getSetting(`forkReopened:${a.id}`)) {
        forksDone.add(a.id);
        continue;
      }
      if (engine.registryEntry(fork.parentId)) continue; // the original still runs (or the registry lags a tick)
      const pid = engine.registryEntry(a.id)?.pid;
      const host = (pid ? await detectSessionHost(pid) : null) ?? store.getHost(a.id) ?? store.getHost(fork.parentId);
      const kind = host?.kind === "iterm" ? "iterm" : host?.kind === "terminal" ? "terminal" : null;
      if (!kind || !a.project) continue;
      forksDone.add(a.id);
      store.setSetting(`forkReopened:${a.id}`, "1");
      const configDir = a.account && a.account !== DEFAULT_ACCOUNT ? (accountById(a.account)?.dir ?? null) : null;
      await reopenTerminalSession(kind, a.project, fork.parentId, configDir, true);
    }
  }

  // iTerm layout (on by default): snapshot the windows, tabs and panes while iTerm runs, so after
  // iTerm or the Mac restarted they can be reopened the same way. The newest snapshot of the
  // previous iTerm run is kept apart, so the empty shells iTerm brings back on its own can't
  // overwrite it before you restore.
  let rememberLayout = store.getSetting("rememberLayout") !== "0";
  let itermStart: number | null = null;
  const readLayout = (key: string): ItermLayout | null => {
    try {
      return JSON.parse(store.getSetting(key) ?? "null") as ItermLayout | null;
    } catch {
      return null;
    }
  };
  const sameIterm = (l: ItermLayout, start: number | null) => start != null && Math.abs(l.itermStartedAt - start) < 5_000;
  const configDirOf = (account: string | null) => (account && account !== DEFAULT_ACCOUNT ? (accountById(account)?.dir ?? null) : null);
  /** the snapshot of an earlier iTerm run that still has Claude sessions to bring back */
  function layoutOffer(): ItermLayout | null {
    if (!rememberLayout) return null;
    const latest = readLayout("itermLayout");
    const cand = latest && !sameIterm(latest, itermStart) ? latest : readLayout("itermLayoutPrev");
    if (!cand || Date.now() - cand.at > LAYOUT_OFFER_MS) return null;
    if (Number(store.getSetting("itermLayoutDismissed") ?? 0) >= cand.at) return null;
    return restorableIds(cand).length ? cand : null;
  }
  /** Claude sessions in a snapshot worth bringing back: not landed, not running again */
  const restorableIds = (l: ItermLayout) => claudeIds(l).filter((id) => !landed.has(id) && !engine.registryEntry(id));
  const itermMsg = () => {
    const offer = layoutOffer();
    const tabs = offer?.windows.flatMap((w) => w.tabs) ?? [];
    return {
      type: "iterm",
      ts: Date.now(),
      enabled: rememberLayout,
      savedAt: readLayout("itermLayout")?.at ?? null,
      offer: offer ? { at: offer.at, windows: offer.windows.length, tabs: tabs.length, claude: restorableIds(offer).length } : null,
    };
  };
  let itermSig = "";
  function pushIterm(): void {
    const m = itermMsg();
    const sig = JSON.stringify({ ...m, ts: 0 });
    if (sig === itermSig) return;
    itermSig = sig;
    broadcast(m);
  }
  let layoutBusy = false;
  async function scanLayout(): Promise<void> {
    if (!rememberLayout || layoutBusy) return;
    layoutBusy = true;
    try {
      itermStart = await itermStartedAt();
      if (itermStart == null) return;
      const snap = await scanIterm((pid, command) => {
        // no registry entry (e.g. a session that doesn't persist): fall back to what it was resumed with
        const id = engine.sessionIdByPid(pid) ?? /(?:--resume|-r)\s+([0-9a-f-]{36})/.exec(command)?.[1];
        if (!id) return null;
        // where the process started, not the transcript's latest cwd: --resume finds the session from there
        const account = engine.aircraft().find((x) => x.id === id)?.account ?? null;
        return { sessionId: id, cwd: engine.registryEntry(id)?.cwd ?? null, account };
      }, itermStart);
      const latest = readLayout("itermLayout");
      if (!snap?.windows.length || JSON.stringify(snap.windows) === JSON.stringify(latest?.windows)) return;
      if (latest && !sameIterm(latest, itermStart) && claudeIds(latest).length) store.setSetting("itermLayoutPrev", JSON.stringify(latest));
      store.setSetting("itermLayout", JSON.stringify(snap));
    } finally {
      layoutBusy = false;
      pushIterm();
    }
  }
  setTimeout(() => void scanLayout(), 8_000);
  const layoutTimer = setInterval(() => void scanLayout(), LAYOUT_SCAN_MS);

  // Remember each live terminal session's host (iTerm/Terminal/…) while it's running, so a
  // click after its tab is closed can reopen + `claude --resume` it. Detection walks the pid's
  // process tree, so it only works while alive — we do it once per session (guarded), lazily.
  const hostProbed = new Set<string>();
  async function persistLiveHosts(list: DiscoveredSession[]): Promise<void> {
    for (const a of list) {
      if (hostProbed.has(a.id)) continue;
      const surfaces = a.surfaces ?? [a.source];
      if (!surfaces.includes("cli")) continue; // desktop-only: no terminal tab to script
      if (store.getHost(a.id)) {
        hostProbed.add(a.id);
        continue;
      }
      const pid = engine.registryEntry(a.id)?.pid;
      if (!pid) continue; // not live yet — leave unprobed so we retry once it is
      if (appSessions.pty.ownsPid(pid)) continue; // runs in our own terminal
      hostProbed.add(a.id);
      const host = await detectSessionHost(pid);
      if (host) store.setHost(a.id, host.kind, host.bin ?? null);
    }
  }

  // engine → persist sessions + push decorated update
  engine.on("update", (list: DiscoveredSession[]) => {
    store.syncSessions(list);
    void persistLiveHosts(list);
    void appSessions.track(list);
    void reopenBranchParents(list);
    // fold each compacted predecessor's note/landed onto its live continuation and retire
    // its persisted row (so it can't come back as an offline strip). Idempotent per tick.
    let reassigned = false;
    for (const a of list) for (const from of a.supersedes ?? []) if (store.reassign(from, a.id)) reassigned = true;
    if (reassigned) {
      notes = store.getNotes();
      landed = store.getLanded();
      autoLanded = store.getAutoLanded();
      syncKeepIds();
    }
    autoUnlandOnWork(list);
    autoLandSessions(list);
    wakeHangar(list);
    recordLiveCost(list);
    const prevCost = JSON.stringify(costByAccount);
    refreshCost();
    broadcast({ type: "update", ts: Date.now(), aircraft: fullList() });
    if (JSON.stringify(costByAccount) !== prevCost) broadcast(costMsg());
    refreshHealth();
    const summary = Object.entries(counts(list))
      .map(([k, v]) => `${k} ${v}`)
      .join(" · ");
    process.stdout.write(`[${new Date().toLocaleTimeString()}] ${list.length} live · ${summary} → ${clients.size} client(s)\n`);
  });

  // REST
  app.get("/api/health", async () => ({
    ok: true,
    aircraft: fullList().length,
    clients: clients.size,
    uptimeSec: Math.round(process.uptime()),
  }));

  // computed once at boot — the version only changes when an update restarts the server
  const version = getVersion();
  // Check-only update detection (never applies — the app applies at startup / on demand).
  // We poll the tracked branch and surface an "update available" banner in the UI.
  const BRANCH = process.env.TC_BRANCH ?? "main";
  let updateStatus: UpdateStatus = { available: false, latest: null };
  const versionMsg = () => ({
    type: "version" as const,
    ts: Date.now(),
    current: { build: version.build, sha: version.sha, pretty: version.pretty },
    updateAvailable: updateStatus.available,
    latest: updateStatus.latest,
  });
  const refreshUpdate = async () => {
    const prev = updateStatus;
    updateStatus = await checkForUpdate(BRANCH);
    if (updateStatus.available !== prev.available || updateStatus.latest?.sha !== prev.latest?.sha) broadcast(versionMsg());
  };
  setTimeout(() => void refreshUpdate(), 20_000);
  const updateTimer = setInterval(() => void refreshUpdate(), 20 * 60_000);
  app.get("/api/version", async () => ({ ...version, updateAvailable: updateStatus.available, latest: updateStatus.latest }));

  // Plan usage (the subscription's weekly limit), asked from Claude Code every 5 min. A failed
  // ask keeps the last good value rather than blanking the header.
  // One ask per account, each with its own config dir.
  const planByAccount: Record<string, PlanUsage | null> = Object.fromEntries(ACCOUNTS.map((a) => [a.id, null]));
  let planInFlight = false;
  const planMsg = () => ({ type: "plan", ts: Date.now(), plan: planByAccount[DEFAULT_ACCOUNT], accounts: planByAccount });
  const refreshPlan = async () => {
    if (planInFlight) return;
    planInFlight = true;
    try {
      let changed = false;
      for (const a of ACCOUNTS) {
        const next = await fetchPlanUsage(a.id === DEFAULT_ACCOUNT ? undefined : a.dir);
        if (!next) continue;
        planByAccount[a.id] = next;
        changed = true;
      }
      if (changed) broadcast(planMsg());
    } finally {
      planInFlight = false;
    }
  };
  setTimeout(() => void refreshPlan(), 5_000);
  const planTimer = setInterval(() => void refreshPlan(), 5 * 60_000);
  // On-demand check (Settings → App "Check now"): fetch the branch now and report the result
  // so the web can show real feedback, rather than the 20-min background poll.
  app.post("/api/check", async () => {
    await refreshUpdate();
    return { available: updateStatus.available, latest: updateStatus.latest };
  });
  app.get("/api/changelog", async () => ({ currentBuild: version.build, entries: readChangelog() }));

  app.get("/api/aircraft", async () => fullList());

  app.get("/api/cost", async () => costSummary);

  app.get("/api/status", async () => anthropicStatus);

  app.get("/api/hooks-health", async () => hooksHealth);

  // compact count for the macOS menu-bar app: strips in Holding that are NOT parked
  // (needs-input/error, not landed/approach, no note) — i.e. the ones flashing for you.
  // The "Update now" banner button POSTs here; the menu-bar app picks the flag up on its
  // next /api/badge poll and runs its normal update→relaunch path (the web can't relaunch
  // the native app itself). No-op in dev:live, where no menu-bar app is polling.
  let updateRequested = false;
  app.post("/api/update", async () => {
    updateRequested = true;
    return { ok: true };
  });

  // Native-app control channel: the web app queues commands here that only the menu-bar app
  // can perform (toggle the overlay, restart/quit the app, check for updates). The app drains
  // them on its /api/badge poll. It also reports its own state back (overlay on/off) so the
  // web toggle reflects reality. No-op in dev (no menu-bar app polling).
  const VALID_CMDS = new Set(["overlay-toggle", "overlay-show", "overlay-hide", "restart", "quit"]);
  let pendingCommands: string[] = [];
  const appState = { overlayShown: false };
  app.post<{ Body: { cmd?: string } }>("/api/app/command", async (req, reply) => {
    const cmd = req.body?.cmd;
    if (!cmd || !VALID_CMDS.has(cmd)) return reply.code(400).send({ error: "unknown command" });
    pendingCommands.push(cmd);
    return { ok: true };
  });
  app.get("/api/app/state", async () => appState);
  app.post<{ Body: { overlayShown?: boolean } }>("/api/app/state", async (req) => {
    if (typeof req.body?.overlayShown === "boolean") appState.overlayShown = req.body.overlayShown;
    return { ok: true };
  });

  app.get("/api/badge", async () => {
    const holding = fullList().filter(
      (a) => (a.state === "needs-input" || a.state === "error") && !a.landed && !a.approach && !a.note && !a.noteTag,
    ).length;
    // read-and-clear so the app triggers each exactly once
    const wantsUpdate = updateRequested;
    updateRequested = false;
    const commands = pendingCommands;
    pendingCommands = [];
    return { holding, updateRequested: wantsUpdate, commands, ts: Date.now() };
  });

  app.get<{ Params: { id: string } }>("/api/aircraft/:id", async (req, reply) => {
    const hit = fullList().find((a) => a.id === req.params.id);
    if (!hit) return reply.code(404).send({ error: "not found" });
    return hit;
  });

  app.get("/api/summary", async () => {
    const list = fullList();
    return { total: list.length, byState: counts(list), ts: Date.now() };
  });

  // notes (user data) — add turns a "needs you" strip into "parked"
  app.put<{ Params: { id: string }; Body: { note?: string; tag?: string | null } }>("/api/aircraft/:id/note", async (req, reply) => {
    const note = (req.body?.note ?? "").trim();
    const tag = tagById(req.body?.tag)?.id ?? null;
    if (!note && !tag) return reply.code(400).send({ error: "note or tag required" });
    store.setNote(req.params.id, note, tag);
    notes = store.getNotes();
    syncKeepIds();
    pushUpdate();
    return { ok: true, id: req.params.id, note };
  });

  // the board's colours (Settings → Colours): only the ones you changed, as #rrggbb
  app.get("/api/theme", async () => {
    try {
      return { theme: JSON.parse(store.getSetting("theme") ?? "{}") };
    } catch {
      return { theme: {} };
    }
  });
  app.put<{ Body: { theme?: Record<string, unknown> } }>("/api/theme", async (req, reply) => {
    const t = req.body?.theme;
    if (!t || typeof t !== "object") return reply.code(400).send({ error: "theme required" });
    const clean = Object.fromEntries(Object.entries(t).filter(([k, v]) => /^[a-zA-Z]{1,20}$/.test(k) && typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v)).slice(0, 40));
    store.setSetting("theme", JSON.stringify(clean));
    return { theme: clean };
  });

  // park tags: the reasons offered under the note field, managed in Settings
  function readParkTags(): ParkTag[] {
    try {
      const raw = store.getSetting("parkTags");
      if (raw) return JSON.parse(raw) as ParkTag[];
    } catch {
      /* fall back to the default */
    }
    return [{ id: "review", name: "Review", color: TAG_COLORS[0] }];
  }
  const saveParkTags = (list: ParkTag[]) => {
    const gone = parkTags.filter((t) => !list.some((x) => x.id === t.id));
    parkTags = list;
    store.setSetting("parkTags", JSON.stringify(list));
    for (const t of gone) store.dropNoteTag(t.id);
    if (gone.length) notes = store.getNotes();
    syncKeepIds();
    pushUpdate();
  };
  const tagSlug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "tag";
  const cleanTagName = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, 24) : "");
  app.get("/api/park-tags", async () => ({ tags: parkTags, colors: TAG_COLORS }));
  app.post<{ Body: { name?: string } }>("/api/park-tags", async (req, reply) => {
    const name = cleanTagName(req.body?.name);
    if (!name) return reply.code(400).send({ error: "name required" });
    const same = parkTags.find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (same) return { tag: same, tags: parkTags };
    let id = tagSlug(name);
    while (parkTags.some((t) => t.id === id)) id += "-";
    const color = TAG_COLORS.find((c) => !parkTags.some((t) => t.color === c)) ?? TAG_COLORS[parkTags.length % TAG_COLORS.length];
    const tag = { id, name, color };
    saveParkTags([...parkTags, tag]);
    return { tag, tags: parkTags };
  });
  app.put<{ Body: { tags?: { id?: string; name?: string; color?: string }[] } }>("/api/park-tags", async (req, reply) => {
    if (!Array.isArray(req.body?.tags)) return reply.code(400).send({ error: "tags required" });
    const out: ParkTag[] = [];
    for (const t of req.body.tags.slice(0, 40)) {
      const name = cleanTagName(t?.name);
      if (!name || out.some((x) => x.name.toLowerCase() === name.toLowerCase())) continue;
      const known = typeof t?.id === "string" && parkTags.some((x) => x.id === t.id) && !out.some((x) => x.id === t.id);
      let id = known ? (t.id as string) : tagSlug(name);
      if (!known) while (out.some((x) => x.id === id) || parkTags.some((x) => x.id === id)) id += "-";
      const color = TAG_COLORS.includes(t?.color ?? "") ? t!.color! : TAG_COLORS[out.length % TAG_COLORS.length];
      out.push({ id, name, color });
    }
    saveParkTags(out);
    return { tags: parkTags, colors: TAG_COLORS };
  });

  app.delete<{ Params: { id: string } }>("/api/aircraft/:id/note", async (req) => {
    store.deleteNote(req.params.id);
    notes = store.getNotes();
    syncKeepIds();
    pushUpdate();
    return { ok: true, id: req.params.id };
  });

  // the hangar: set a strip aside for later, optionally until a time; a session running here
  // has its process ended (opening it resumes it)
  app.post<{ Params: { id: string }; Body: { until?: number | null } }>("/api/aircraft/:id/hangar", async (req, reply) => {
    const until = typeof req.body?.until === "number" && req.body.until > Date.now() ? req.body.until : null;
    const a = fullList().find((x) => x.id === req.params.id);
    if (a?.state === "working") return reply.code(409).send({ ok: false, error: "Claude is working in this session" });
    store.setHangar(req.params.id, until);
    hangar = store.getHangar();
    appSessions.release(req.params.id);
    pushUpdate();
    return { ok: true, id: req.params.id, until };
  });

  app.delete<{ Params: { id: string } }>("/api/aircraft/:id/hangar", async (req) => {
    store.unsetHangar(req.params.id);
    hangar = store.getHangar();
    pushUpdate();
    return { ok: true, id: req.params.id };
  });

  // landing (a human decision) — mark done / send back into the pattern (go-around)
  app.post<{ Params: { id: string } }>("/api/aircraft/:id/landed", async (req) => {
    store.setLanded(req.params.id);
    landed = store.getLanded();
    pushUpdate();
    return { ok: true, id: req.params.id, landed: true };
  });

  app.delete<{ Params: { id: string } }>("/api/aircraft/:id/landed", async (req) => {
    store.unsetLanded(req.params.id);
    landed = store.getLanded();
    pushUpdate();
    return { ok: true, id: req.params.id, landed: false };
  });

  // run Claude sessions inside Session Controller: reserves the board's right side for their terminal
  let embeddedSessions = store.getSetting("embeddedSessions") !== "0";
  const settingsMsg = () => ({ autoLand, dormantHours: CONFIG.dormantMs / 3_600_000, landedKeep, reopenBranchParent, rememberLayout, embeddedSessions });
  app.get("/api/settings", async () => settingsMsg());
  app.put<{ Body: { autoLand?: AutoLand; dormantHours?: number; landedKeep?: number; reopenBranchParent?: boolean; rememberLayout?: boolean; embeddedSessions?: boolean } }>("/api/settings", async (req) => {
    if (typeof req.body?.embeddedSessions === "boolean") {
      embeddedSessions = req.body.embeddedSessions;
      store.setSetting("embeddedSessions", embeddedSessions ? "1" : "0");
    }
    if (typeof req.body?.reopenBranchParent === "boolean") {
      reopenBranchParent = req.body.reopenBranchParent;
      store.setSetting("reopenBranchParent", reopenBranchParent ? "1" : "0");
    }
    if (typeof req.body?.rememberLayout === "boolean") {
      rememberLayout = req.body.rememberLayout;
      store.setSetting("rememberLayout", rememberLayout ? "1" : "0");
      if (rememberLayout) void scanLayout();
      else pushIterm();
    }
    const mode = AUTO_LAND.find((m) => m === req.body?.autoLand);
    if (mode) {
      autoLand = mode;
      store.setSetting("autoLand", mode);
      if (autoLandSessions(engine.aircraft())) pushUpdate();
    }
    const h = req.body?.dormantHours;
    if (typeof h === "number" && DORMANT_HOURS.includes(h)) {
      store.setSetting("dormantHours", String(h));
      CONFIG.dormantMs = h * 3_600_000;
      engine.rederive();
    }
    const k = req.body?.landedKeep;
    if (typeof k === "number" && LANDED_KEEP.includes(k)) {
      landedKeep = k;
      store.setSetting("landedKeep", String(k));
      pushUpdate();
    }
    return settingsMsg();
  });

  // repos the tower has strips for, with their per-repo config — drives the Settings modal
  app.get("/api/repos", async () => {
    const projects = [...new Set(fullList().map((a) => a.project).filter((p): p is string => !!p))];
    const repos = new Map<string, { key: string; name: string; urlTemplate: string; command: string; install: string; env: string }>();
    await Promise.all(
      projects.map(async (p) => {
        const r = await devScanner.resolveRepo(p);
        if (r && !repos.has(r.key))
          repos.set(r.key, {
            key: r.key,
            name: r.name,
            urlTemplate: projectConfig[r.key]?.urlTemplate ?? "",
            command: projectConfig[r.key]?.command ?? "",
            install: projectConfig[r.key]?.install ?? "",
            env: projectConfig[r.key]?.env ?? "",
          });
      }),
    );
    const g = projectConfig[GLOBAL_KEY];
    return {
      global: { urlTemplate: g?.urlTemplate ?? "", command: g?.command ?? "", install: g?.install ?? "", env: g?.env ?? "" },
      repos: [...repos.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  });

  // set (or clear) a repo's dev URL template, start/install commands + env vars; refreshes live
  app.put<{ Body: { key?: string; name?: string; urlTemplate?: string; command?: string; install?: string; env?: string } }>(
    "/api/repos",
    async (req, reply) => {
      const key = (req.body?.key ?? "").trim();
      if (!key) return reply.code(400).send({ error: "key required" });
      const tmpl = (req.body?.urlTemplate ?? "").trim();
      const command = (req.body?.command ?? "").trim();
      const install = (req.body?.install ?? "").trim();
      const env = (req.body?.env ?? "").trim();
      if (tmpl || command || install || env) store.setProjectConfig(key, req.body?.name ?? null, tmpl, command, install, env);
      else store.deleteProjectConfig(key);
      projectConfig = store.getProjectConfigs();
      void refreshDevServers(); // command availability may have changed
      pushUpdate();
      return { ok: true, key, urlTemplate: tmpl, command, install };
    },
  );

  // resolve a strip → its worktree root (where a managed server runs) + repo key
  const rootForAircraft = async (id: string): Promise<{ root: string; repoKey: string } | null> => {
    const a = baseList().find((x) => x.id === id);
    if (!a?.project) return null;
    const [root, repo] = await Promise.all([devScanner.resolveRoot(a.project), devScanner.resolveRepo(a.project)]);
    return root ? { root, repoKey: repo?.key ?? "" } : null;
  };

  // extra env for a spawned command: configured vars (repo → global), with the worktree's
  // own .env layered ON TOP so a real .env always wins over the tower-configured values.
  const extraEnvFor = (root: string, repoKey: string): Record<string, string> => ({
    ...parseEnv(eff(repoKey, "env")),
    ...readEnvFile(path.join(root, ".env")),
  });

  // start the repo's configured dev server for this strip's worktree
  app.post<{ Params: { id: string } }>("/api/aircraft/:id/dev/start", async (req, reply) => {
    const info = await rootForAircraft(req.params.id);
    if (!info) return reply.code(404).send({ error: "not found or not a git repo" });
    const command = eff(info.repoKey, "command");
    if (!command.trim()) return reply.code(400).send({ error: "no dev command configured — set one in Settings" });
    const res = await devRunner.start(info.root, command, extraEnvFor(info.root, info.repoKey));
    if ("error" in res) return reply.code(500).send(res);
    // A bad command (missing deps, wrong Node, typo) exits within a moment — its child
    // 'exit' clears it from the runner. Catch that here and return the log tail so the UI
    // can show WHY, instead of the start silently vanishing.
    await new Promise((r) => setTimeout(r, 1200));
    if (!devRunner.managedFor(info.root)) {
      const log = await devRunner.backlog(info.root, 8192);
      return reply.code(422).send({ error: "dev server exited on startup", log });
    }
    void refreshDevServers();
    return { ok: true, pid: res.pid };
  });

  // install dependencies for this strip's worktree (pnpm install, via the nvm-aware shell)
  app.post<{ Params: { id: string } }>("/api/aircraft/:id/dev/install", async (req, reply) => {
    const info = await rootForAircraft(req.params.id);
    if (!info) return reply.code(404).send({ error: "not found or not a git repo" });
    const command = eff(info.repoKey, "install").trim() || "pnpm install";
    const res = await devRunner.install(info.root, command, extraEnvFor(info.root, info.repoKey));
    if ("error" in res) return reply.code(500).send(res);
    void refreshDevServers();
    return { ok: true };
  });

  // stop the tower-managed dev server for this strip's worktree
  app.post<{ Params: { id: string } }>("/api/aircraft/:id/dev/stop", async (req, reply) => {
    const info = await rootForAircraft(req.params.id);
    if (!info) return reply.code(404).send({ error: "not found" });
    const res = await devRunner.stop(info.root);
    void refreshDevServers();
    pushUpdate();
    return { ok: res.ok };
  });

  // stop a dev server this strip didn't start (a terminal, Claude's Bash tool): only one that
  // the scan found in this strip's folder, so the endpoint can't kill arbitrary processes
  app.post<{ Params: { id: string }; Body: { pid?: number } }>("/api/aircraft/:id/dev/kill", async (req, reply) => {
    if (!ownOrigin(req, false)) return reply.code(403).send({ ok: false, error: "forbidden" });
    const pid = Number(req.body?.pid);
    const ds = devByAircraft.get(req.params.id);
    if (!ds || !Number.isInteger(pid) || !ds.candidates.some((c) => c.pid === pid)) return reply.code(404).send({ ok: false, error: "No such dev server on this strip" });
    const res = await stopServerProcess(pid);
    await refreshDevServers();
    pushUpdate();
    if (!res.ok) return reply.code(500).send(res);
    return res;
  });

  // recent log output (tail) for the panel's initial load. ?kind=install for install logs.
  app.get<{ Params: { id: string }; Querystring: { kind?: string } }>("/api/aircraft/:id/dev/logs", async (req, reply) => {
    const info = await rootForAircraft(req.params.id);
    if (!info) return reply.code(404).send({ error: "not found" });
    const kind = req.query.kind === "install" ? "install" : "server";
    return { log: await devRunner.backlog(info.root, 64 * 1024, kind) };
  });

  // live log stream (SSE) — appended lines only; the panel loads backlog via the GET above
  app.get<{ Params: { id: string }; Querystring: { kind?: string } }>("/api/aircraft/:id/dev/logs/stream", async (req, reply) => {
    const info = await rootForAircraft(req.params.id);
    if (!info) return reply.code(404).send({ error: "not found" });
    const kind = req.query.kind === "install" ? "install" : "server";
    const from = await devRunner.logSize(info.root, kind);
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    raw.write("retry: 2000\n\n");
    const stop = devRunner.stream(
      info.root,
      from,
      (text) => {
        for (const line of text.split("\n")) if (line.length) raw.write(`data: ${line.replace(/\r$/, "")}\n\n`);
      },
      kind,
    );
    const keepalive = setInterval(() => raw.write(": ping\n\n"), 20_000);
    req.raw.on("close", () => {
      clearInterval(keepalive);
      stop();
      try {
        raw.end();
      } catch {
        /* already closed */
      }
    });
  });

  // open/focus the session's host (terminal tab, IDE project window, or the Claude app)
  app.post<{ Params: { id: string } }>("/api/aircraft/:id/open", async (req, reply) => {
    const a = engine.aircraft().find((x) => x.id === req.params.id);
    if (!a) return reply.code(404).send({ error: "not found" });
    const reg = engine.registryEntry(a.id);
    const surfaces = a.surfaces ?? [a.source];
    try {
      const { host, ...result } = await openAircraft({
        entrypoint: reg?.entrypoint,
        pid: reg?.pid,
        cwd: a.project ?? reg?.cwd ?? null,
        desktopOnly: surfaces.includes("desktop") && !surfaces.includes("cli"),
        knownHost: store.getHost(a.id),
        // reopen closed terminal tabs by resuming the transcript (cli sessions only)
        resumeId: surfaces.includes("cli") ? a.id : null,
        configDir: a.account && a.account !== DEFAULT_ACCOUNT ? (accountById(a.account)?.dir ?? null) : null,
        desktopSessionId: a.desktopSessionId ?? reg?.hostSessionId ?? null,
      });
      // remember a freshly detected host, so a click on this strip still lands in the
      // right app once the session (and its registry entry) is gone
      if (host) store.setHost(a.id, host.kind, host.bin ?? null);
      return result;
    } catch (err) {
      return reply.code(500).send({ ok: false, error: String(err) });
    }
  });

  // The layout to restore: the offered snapshot of an earlier iTerm run, else the latest one.
  // Each pane carries its strip's title and whether that session already runs again.
  app.get("/api/iterm-layout", async () => {
    const offer = layoutOffer();
    const layout = offer ?? readLayout("itermLayout");
    if (!layout) return { layout: null };
    const byId = new Map(fullList().map((a) => [a.id, a]));
    const windows = layout.windows.map((w) => ({
      bounds: w.bounds,
      tabs: w.tabs.map((panes) =>
        panes.map((p) =>
          p.kind === "claude"
            ? { ...p, title: byId.get(p.sessionId)?.title ?? null, landed: !!byId.get(p.sessionId)?.landed, live: !!engine.registryEntry(p.sessionId) }
            : { ...p, live: false },
        ),
      ),
    }));
    return { layout: { at: layout.at, previousRun: !!offer, windows } };
  });

  // Reopen a snapshot. `skip` lists panes as "window.tab.pane"; sessions that run again are always
  // skipped, so a restore never starts a second process on one transcript.
  app.post<{ Body: { at?: number; skip?: string[] } }>("/api/iterm-layout/restore", async (req, reply) => {
    const layout = [layoutOffer(), readLayout("itermLayout")].find((l) => l && l.at === req.body?.at);
    if (!layout) return reply.code(404).send({ ok: false, error: "layout not found" });
    const skip = new Set(req.body?.skip ?? []);
    const windows = layout.windows
      .map((w, wi) => ({
        bounds: w.bounds,
        tabs: w.tabs
          .map((panes, ti) => panes.filter((p, pi) => !skip.has(`${wi}.${ti}.${pi}`) && !(p.kind === "claude" && engine.registryEntry(p.sessionId))))
          .filter((panes) => panes.length),
      }))
      .filter((w) => w.tabs.length);
    if (!windows.length) return { ok: true, opened: 0 };
    const ok = await restoreIterm(windows, configDirOf);
    if (ok) store.setSetting("itermLayoutDismissed", String(layout.at));
    pushIterm();
    return { ok, opened: windows.flatMap((w) => w.tabs).length };
  });

  app.post<{ Body: { at?: number } }>("/api/iterm-layout/dismiss", async (req) => {
    if (typeof req.body?.at === "number") store.setSetting("itermLayoutDismissed", String(req.body.at));
    pushIterm();
    return { ok: true };
  });

  // Claude moved its desktop session files: the engine already fell back to the full walk,
  // the board says so (a slower scan, and a sign this app needs an update)
  const layoutMsg = () => ({ type: "layout", ts: Date.now(), desktopLayoutChanged: engine.desktopLayoutChanged() });
  engine.on("layout", () => broadcast(layoutMsg()));

  // WebSocket: snapshot on connect, then live updates
  app.get("/ws", { websocket: true }, (socket: WebSocket) => {
    clients.add(socket);
    socket.send(JSON.stringify({ type: "snapshot", ts: Date.now(), aircraft: fullList() }));
    socket.send(JSON.stringify({ type: "status", ts: Date.now(), status: anthropicStatus }));
    socket.send(JSON.stringify({ type: "health", ts: Date.now(), health: hooksHealth }));
    socket.send(JSON.stringify(costMsg()));
    socket.send(JSON.stringify(planMsg()));
    socket.send(JSON.stringify(layoutMsg()));
    socket.send(JSON.stringify(itermMsg()));
    socket.send(JSON.stringify(versionMsg()));
    socket.on("close", () => clients.delete(socket));
    socket.on("error", () => clients.delete(socket));
  });

  // serve the built Vue app (if present) with SPA fallback
  const webDist = path.join(process.cwd(), "web", "dist");
  if (fs.existsSync(webDist)) {
    await app.register(staticPlugin, { root: webDist });
    app.setNotFoundHandler((req, reply) => {
      if (req.raw.url?.startsWith("/api")) return reply.code(404).send({ error: "not found" });
      return reply.sendFile("index.html");
    });
  }

  await engine.start();
  await app.listen({ port: CONFIG.apiPort, host: CONFIG.apiHost });
  const ui = fs.existsSync(webDist) ? `  UI    http://${CONFIG.apiHost}:${CONFIG.apiPort}/\n` : "  UI    run `pnpm --dir web dev` for the Vue board\n";
  process.stdout.write(
    `\n  ✈  Feature Controller on http://${CONFIG.apiHost}:${CONFIG.apiPort}\n` +
      ui +
      `  REST  /api/health  /api/aircraft  /api/aircraft/:id  /api/summary  /api/cost\n` +
      `  WS    /ws  (snapshot + live updates)\n\n`,
  );

  const shutdown = async () => {
    stopStatus();
    clearInterval(healthTimer);
    clearInterval(devTimer);
    clearInterval(updateTimer);
    clearInterval(planTimer);
    clearInterval(layoutTimer);
    clearInterval(costScanTimer);
    await engine.stop();
    await app.close();
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("server failed:", err);
  process.exit(1);
});
