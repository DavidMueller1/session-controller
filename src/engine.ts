import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { ACCOUNTS, accountOfPath } from "./accounts.js";
import { CONFIG } from "./config.js";
import { correlate } from "./correlate.js";
import { resolve } from "./deriveState.js";
import { type CliCursor, parseCliIncremental } from "./parseCli.js";
import { isDesktopSessionFile, parseDesktopSession } from "./parseDesktop.js";
import { fetchPr } from "./pr.js";
import { type HookState, isHookStateFile, parseHookStateFile } from "./hookState.js";
import { type RegistryEntry, isRegistryFile, parseRegistryFile } from "./registry.js";
import type { DiscoveredSession, PrInfo, SessionFacts } from "./types.js";

function isCliTranscript(p: string): boolean {
  // `audit.jsonl` is a Cowork/scheduled-task audit log dropped in every desktop session
  // root, not a Claude Code transcript — it uses snake_case `session_id`, so parseCli can't
  // read its id and falls back to the "audit" filename stem, spawning a bogus duplicate strip
  // beside the session's real transcript. Skip it.
  return p.endsWith(".jsonl") && path.basename(p) !== "audit.jsonl";
}

/** best-effort aircraft id from a transcript/desktop path: the filename stem. For a main
 *  CLI transcript this IS the sessionId; noted sessions are top-level, so this suffices to
 *  honor the "keep noted sessions at any age" exception in the staleness gate. */
function idForPath(p: string): string {
  return path.basename(p).replace(/\.(jsonl|json)$/, "");
}

/**
 * Is a process still running? Used to detect a hard-killed session: Claude Code names its
 * registry file `<pid>.json` and removes it on a clean exit, but a SIGKILL / force-close
 * leaves the file orphaned with a dead pid. `kill(pid, 0)` sends no signal — it just
 * probes: no error or EPERM => alive, ESRCH => gone. Never wrongly reports a live session
 * as dead (a running process always has a live pid), so retiring on `false` is safe.
 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * What's on the board, as a string. Includes everything a consumer renders, so the
 * engine only emits `update` when something observably changed — not on every tick.
 */
function signature(list: DiscoveredSession[]): string {
  return list
    .map((a) => `${a.id}:${a.state}:${a.stateSource ?? ""}:${a.lastActivityAt ?? 0}:${a.title ?? ""}:${a.lastEventSummary}:${a.pr?.state ?? ""}:${a.pr?.number ?? ""}:${a.pr?.isDraft ? 1 : 0}:${a.pr?.reviewDecision ?? ""}`)
    .sort()
    .join("|");
}

/**
 * Watches the CLI + desktop session sources, keeps a cache of parsed facts, and emits
 * `update(aircraft)` whenever the deduped, state-derived board changes. Time-based
 * transitions (working→holding) surface via a cheap fast tick that re-derives state
 * from cached facts with no disk I/O.
 */
export class Engine extends EventEmitter {
  private facts = new Map<string, SessionFacts>();
  /** last (size, mtimeMs) we PARSED per file. Lets us skip re-reading an unchanged file:
   *  a `stat` is cheap, but a `read` triggers synchronous AV content-scanning of the whole
   *  file — and on a home dir that isn't AV-excluded that scan dominates CPU. Without this,
   *  `reconcile` re-reads every transcript (hundreds of MB) each minute even when idle.
   *  Only set after a successful parse, so a failed read is retried. */
  private fileMeta = new Map<string, { size: number; mtimeMs: number }>();
  /** ids to keep on the board regardless of age — sessions the user noted. Fed by the
   *  server from its notes store; the staleness gate won't skip these. */
  private keepIds = new Set<string>();
  /** per-transcript incremental-parse cursor, so a `change` reads only appended bytes
   *  instead of re-reading the whole (often tens-of-MB) file — the dominant scan cost */
  private cliCursors = new Map<string, CliCursor>();
  /** live session registry, keyed by file path (a few running sessions) */
  private registry = new Map<string, RegistryEntry>();
  /** live per-session state from our Claude Code hooks, keyed by sessionId */
  private hookState = new Map<string, HookState>();
  /** per-aircraft: current state + when it was entered (drives the displayed timer) */
  private stateSince = new Map<string, { state: string; since: number }>();
  /** last real user rename seen per session — kept so the title survives the session
   *  exiting (Claude Code removes the registry entry on exit, which would otherwise
   *  revert the title to the raw transcript-derived name) */
  private lastCallsign = new Map<string, string>();
  /** PR status per aircraft id (via gh), refreshed on a slow poll */
  private prById = new Map<string, PrInfo | null>();
  private current: DiscoveredSession[] = [];
  private lastSig = "";
  private intervals: NodeJS.Timeout[] = [];

  aircraft(): DiscoveredSession[] {
    return this.current;
  }

  /** live registry entry (pid / entrypoint / cwd) for an aircraft id, if it's running */
  registryEntry(id: string): RegistryEntry | undefined {
    return this.registryBySession().get(id);
  }

  /** the session a live CLI process runs, from its registry entry */
  sessionIdByPid(pid: number): string | undefined {
    for (const e of this.registry.values()) if (e.pid === pid) return e.sessionId;
    return undefined;
  }

  /** freshness of our hook-state writes — proof the hooks are actually firing */
  hookStats(now = Date.now()): { fresh: number; lastAt: number | null } {
    let fresh = 0;
    let lastAt: number | null = null;
    for (const h of this.hookState.values()) {
      if (now - h.ts < CONFIG.hookStaleMs) fresh++;
      if (lastAt === null || h.ts > lastAt) lastAt = h.ts;
    }
    return { fresh, lastAt };
  }

  private async parseFile(p: string): Promise<SessionFacts | null> {
    if (isCliTranscript(p)) {
      const res = await parseCliIncremental(p, this.cliCursors.get(p) ?? null);
      if (!res) return null;
      this.cliCursors.set(p, res.cursor);
      return res.facts;
    }
    if (isDesktopSessionFile(p)) return parseDesktopSession(p);
    return null;
  }

  private async upsert(p: string): Promise<void> {
    if (isRegistryFile(p)) {
      const entry = await parseRegistryFile(p);
      if (entry) this.registry.set(p, entry);
      return;
    }
    if (isHookStateFile(p)) {
      const h = await parseHookStateFile(p);
      if (h) this.hookState.set(h.sessionId, h);
      return;
    }
    // Transcript / desktop session. Stat once — cheap, unlike a read, which triggers a
    // synchronous AV content-scan of the whole file.
    let st: Awaited<ReturnType<typeof fs.stat>>;
    try {
      st = await fs.stat(p);
    } catch {
      return; // vanished/unreadable — syncRoots handles pruning
    }
    // Read window: a transcript quiet for readWindowMs isn't read (a big startup + AV-scan
    // saving) — the server shows it from its persisted row. A note keeps it read at any age.
    if (Date.now() - st.mtimeMs > CONFIG.readWindowMs && !this.keepIds.has(idForPath(p))) {
      this.forget(p);
      return;
    }
    // Skip the read when unchanged since our last parse (the hot path).
    const prev = this.fileMeta.get(p);
    if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return;
    const f = await this.parseFile(p);
    if (f) {
      this.facts.set(p, f);
      this.fileMeta.set(p, { size: st.size, mtimeMs: st.mtimeMs });
    }
  }

  /** ids to keep on the board regardless of age (sessions the user noted). Fed by the
   *  server from its notes store; discovery won't skip these even when stale. */
  setKeepIds(ids: Set<string>): void {
    this.keepIds = ids;
  }

  private forget(p: string): void {
    this.facts.delete(p);
    this.registry.delete(p);
    this.fileMeta.delete(p);
    this.cliCursors.delete(p);
    if (isHookStateFile(p)) this.hookState.delete(path.basename(p, ".json"));
  }

  /** sessionId → registry entry (rebuilt cheaply; only a handful of live sessions) */
  // `process.kill(pid, 0)` is a syscall; the same pids get probed several times per recompute
  // (registry dedup + the pidDead check per aircraft). Memoize within a pass — cleared at the
  // top of each recompute so liveness is still re-checked every tick.
  private pidAliveCache = new Map<number, boolean>();
  private pidAlive(pid: number): boolean {
    let v = this.pidAliveCache.get(pid);
    if (v === undefined) {
      v = isPidAlive(pid);
      this.pidAliveCache.set(pid, v);
    }
    return v;
  }

  private registryBySession(): Map<string, RegistryEntry> {
    const m = new Map<string, RegistryEntry>();
    for (const e of this.registry.values()) {
      const cur = m.get(e.sessionId);
      if (!cur) {
        m.set(e.sessionId, e);
        continue;
      }
      // A relaunch of the same session id leaves a stale <pid>.json whose process is dead.
      // Prefer the entry whose process is still alive, then the newest — otherwise a dead
      // pid can win, and the pidDead safety net wrongly forces a live session to MIA.
      const eAlive = e.pid != null && this.pidAlive(e.pid);
      const curAlive = cur.pid != null && this.pidAlive(cur.pid);
      if (eAlive !== curAlive ? eAlive : e.mtimeMs > cur.mtimeMs) m.set(e.sessionId, e);
    }
    return m;
  }

  private recompute(force = false): void {
    const now = Date.now();
    this.pidAliveCache.clear();
    const reg = this.registryBySession();
    const seen = new Set<string>();
    const list = correlate([...this.facts.values()].map((f) => resolve(f, now))).map((a0) => {
      const entry = reg.get(a0.id);
      // A registry entry whose process is gone = a hard-killed / force-closed session
      // (SessionEnd never fired). We must not trust its live signals below.
      const pidDead = !!entry && entry.pid != null && !this.pidAlive(entry.pid);
      // Use the registry callsign only when it's a real rename. Newer desktop builds
      // auto-derive names (nameSource:"derived", e.g. "feat-traffic-controller-af") —
      // ignore those and keep the correlated ai-title / desktop title, which is far more
      // meaningful. A user rename (nameSource "user", or older builds where it's absent)
      // still wins.
      const liveCallsign = entry?.name && entry.nameSource !== "derived" ? entry.name : undefined;
      if (liveCallsign) this.lastCallsign.set(a0.id, liveCallsign);
      // Fall back to the last callsign we saw so an exited session (whose registry entry
      // Claude Code has since removed) keeps its user-given name instead of reverting.
      const callsign = liveCallsign ?? this.lastCallsign.get(a0.id);
      let a = callsign ? { ...a0, title: callsign } : a0;

      // Track which signal actually decided `state`, in ascending priority. Starts as
      // the transcript-timing inference (the ~8s-grace fallback), then upgrades as a
      // more authoritative source overrides it below.
      let stateSource: "hook" | "registry" | "inferred" = "inferred";

      // Has the user acted since a "waiting on you" signal fired? A `needs-input` hook or
      // `idle` status keeps pinning Holding for the several seconds between your answer and
      // Claude's next tool call. But the transcript already knows: once it has an event
      // NEWER than that signal that reads as active work (a tool result / new turn →
      // deriveCli returns "working"), stop trusting the stale waiting-signal and let the
      // transcript flip the strip back to In-flight immediately.
      const txnWorking = a0.state === "working";
      const movedOnPast = (signalTs: number | undefined): boolean =>
        txnWorking && a0.lastActivityAt != null && signalTs != null && a0.lastActivityAt > signalTs + 250;

      // Mirror of movedOnPast: has the transcript moved to a WAITING state (turn ended,
      // asked a question, or you hit ESC) AFTER a "working" signal fired? Then that signal
      // is stale — an ESC interrupt fires no Stop hook, so the last hook stays "working"
      // while the transcript already recorded the interrupt. Trust the newer transcript.
      const txnWaiting = a0.state === "needs-input";
      const movedToWaitingPast = (signalTs: number | undefined): boolean =>
        txnWaiting && a0.lastActivityAt != null && signalTs != null && a0.lastActivityAt > signalTs + 250;

      // When Claude changed `status` (idle time on an interrupt) — more precise than mtime.
      const regTs = entry ? entry.statusUpdatedAt ?? entry.mtimeMs : undefined;
      // A "working" signal is stale if the registry went idle AFTER it. An ESC interrupt
      // (even mid-thinking, with no transcript marker) flips status to idle but fires no
      // Stop hook, so the last hook stays "working" — trust the newer idle instead.
      // No +250 fudge here: both timestamps are precise wall-clock, and a *current* idle
      // status means work isn't running — so any working hook older than the idle is stale,
      // even by a few ms (covers submitting a prompt and instantly hitting ESC).
      const registryIdleAfter = (signalTs: number | undefined): boolean =>
        !pidDead && entry?.status === "idle" && regTs != null && signalTs != null && regTs > signalTs;

      // Registry `status` is Claude Code's own live signal — authoritative for CLI
      // sessions, so we trust it over transcript-timing inference: busy => working,
      // idle => waiting on you. Desktop-run sessions report null status; those fall
      // back to the inferred state. This is what makes states exact without hooks.
      if (!pidDead && entry?.status === "busy" && !movedToWaitingPast(regTs)) {
        a = { ...a, state: "working", lastEventSummary: a.lastEventSummary || "active" };
        stateSource = "registry";
      } else if (!pidDead && entry?.status === "idle" && !movedOnPast(regTs)) {
        a = { ...a, state: "needs-input" };
        stateSource = "registry";
      }

      // Hooks are the most reliable live signal — they fire on Stop / UserPromptSubmit /
      // tool use regardless of desktop-vs-terminal or build (newer desktop builds no
      // longer publish registry `status`). A fresh hook state wins over both.
      const hs = this.hookState.get(a.id);
      // A desktop-app session fires SessionEnd just from closing/switching its tab, yet it
      // persists and can be reopened — so an "ended" hook must NOT wrap it up. For those,
      // "wrapped up" comes only from the desktop `isArchived` signal (handled in correlate);
      // deletion just removes it. A terminal (CLI-only) session that exits IS genuinely done.
      // A scheduled-task run is the exception: nobody reopens it to carry on, so it ends for good.
      const isDesktopSession = (a.surfaces ?? []).includes("desktop") && !a.scheduled;
      // A live process that wrote its registry entry after the SessionEnd was resumed since. Its
      // SessionStart hook can time out when many sessions start at once (an iTerm restore).
      const resumedSinceEnd = hs?.state === "ended" && !pidDead && entry != null && entry.mtimeMs > hs.ts;
      if (hs?.state === "ended" && !isDesktopSession && !resumedSinceEnd) {
        // A terminal session exited (SessionEnd). Terminal and authoritative regardless of
        // age: drop it out of the active lanes ("wrapped up") rather than letting transcript
        // inference keep a just-exited session in-flight.
        a = { ...a, state: "suspected-done" };
        stateSource = "hook";
      } else if (hs && hs.state !== "ended" && now - hs.ts < CONFIG.hookStaleMs) {
        if (hs.state === "working" && hs.agents > 0) {
          // Subagents still run. The main transcript ends in text ("waiting for the agents"),
          // which reads as a finished turn, but nobody waits on you: trust the hook.
          a = { ...a, state: "working", lastEventSummary: hs.agents === 1 ? "1 subagent running" : `${hs.agents} subagents running` };
          stateSource = "hook";
        } else if (hs.state === "working" && !movedToWaitingPast(hs.ts) && !registryIdleAfter(hs.ts)) {
          a = { ...a, state: "working", lastEventSummary: a.lastEventSummary || "active" };
          stateSource = "hook";
        } else if (hs.state === "needs-input" && !movedOnPast(hs.ts)) {
          a = { ...a, state: "needs-input" };
          stateSource = "hook";
        }
      }

      // The turn ended, but background tasks still run (the transcript knows: launched, not
      // yet reported back). Claude resumes when they finish, so it is not your move — unless
      // a question or permission prompt is open (hook "asking", registry "waiting").
      if (!pidDead && (a0.waitingOnTasks ?? 0) > 0 && a.state === "needs-input" && hs?.reason !== "asking" && entry?.status !== "waiting") {
        a = { ...a, state: "working", lastEventSummary: a0.lastEventSummary };
        stateSource = "inferred";
      }

      // Hard-kill safety net: the process is gone but it still looks active (a stale
      // `working` hook, or a transcript that ends mid-tool, would otherwise pin it
      // In-flight for up to hookStaleMs). Retire it straight to MIA — "lost contact".
      if (pidDead && (a.state === "working" || a.state === "needs-input")) {
        a = { ...a, state: "idle" };
        stateSource = "registry";
      }

      // stateSince: the moment this aircraft entered its current state. It drives the
      // displayed timer + ordering, so tool calls / thinking don't reset the clock or
      // reshuffle the board — only a real state change does. lastActivityAt still drives
      // the MIA/dormant thresholds internally.
      seen.add(a.id);
      const prev = this.stateSince.get(a.id);
      const since = prev && prev.state === a.state ? prev.since : prev ? now : a.lastActivityAt ?? now;
      this.stateSince.set(a.id, { state: a.state, since });
      return { ...a, account: accountOfPath(a.path), stateSource, stateSince: since, pr: this.prById.get(a.id) ?? null };
    });
    for (const id of [...this.stateSince.keys()]) if (!seen.has(id)) this.stateSince.delete(id);
    for (const id of [...this.lastCallsign.keys()]) if (!seen.has(id)) this.lastCallsign.delete(id);

    const sig = signature(list);
    if (!force && sig === this.lastSig) return;
    this.lastSig = sig;
    this.current = list;
    this.emit("update", list);
  }

  /** refresh PR status for non-cold sessions that have a branch. Each `fetchPr` spawns a `gh`
   *  subprocess, so results are cached per branch (a PR's review state changes slowly) and
   *  fetches are bounded — we never fan out a swarm of `gh` processes at once. */
  private prCache = new Map<string, { pr: PrInfo | null; at: number }>();
  private async pollPrs(): Promise<void> {
    const targets = this.current.filter((a) => a.project && a.branch && a.state !== "dormant" && a.state !== "unknown");
    const key = (a: DiscoveredSession) => `${a.project} ${a.branch}`;
    const now = Date.now();
    const PR_TTL = 3 * 60_000; // branches with a PR: re-check at most this often
    const NULL_TTL = 8 * 60_000; // branches with no PR back off further
    const stale = targets.filter((a) => {
      const c = this.prCache.get(key(a));
      return !c || now - c.at > (c.pr ? PR_TTL : NULL_TTL);
    });
    const LIMIT = 4;
    for (let i = 0; i < stale.length; i += LIMIT) {
      await Promise.all(
        stale.slice(i, i + LIMIT).map(async (a) => {
          this.prCache.set(key(a), { pr: await fetchPr(a.project!, a.branch!), at: Date.now() });
        }),
      );
    }
    for (const a of targets) this.prById.set(a.id, this.prCache.get(key(a))?.pr ?? null);
    const ids = new Set(this.current.map((a) => a.id));
    for (const id of [...this.prById.keys()]) if (!ids.has(id)) this.prById.delete(id);
    // keep the branch cache from growing unbounded
    const liveKeys = new Set(targets.map(key));
    for (const k of [...this.prCache.keys()]) if (!liveKeys.has(k)) this.prCache.delete(k);
    this.recompute(true);
  }

  private underAny(p: string, roots: string[]): boolean {
    return roots.some((r) => p === r || p.startsWith(r.endsWith(path.sep) ? r : r + path.sep));
  }

  /** desktop session folder → its transcripts when last listed, so an idle one isn't re-read every poll */
  private desktopListing = new Map<string, { at: number; files: string[] }>();
  /** desktop roots where the layout walk missed files — walked recursively until it doesn't */
  private desktopFallback = new Set<string>();

  /** true while Claude's desktop session layout isn't the one we walk (shown as a banner) */
  desktopLayoutChanged(): boolean {
    return this.desktopFallback.size > 0;
  }

  /**
   * List a desktop session root by its known layout instead of walking it recursively:
   * `<org>/<user>/local_<id>.json` plus each session folder's `.claude/projects/**.jsonl`.
   * Everything else in a session folder (outputs, uploads, plugins, skills, …) is skipped —
   * that's where the tens of thousands of dirs live. An idle session folder (no transcript
   * written for desktopRelistMs) reuses its last listing; `fresh` bypasses that.
   */
  private async listDesktopRoot(root: string, fresh = false): Promise<string[]> {
    const now = Date.now();
    const dirents = (d: string) => fs.readdir(d, { withFileTypes: true }).catch(() => []);
    const subdirs = async (d: string) => (await dirents(d)).filter((e) => e.isDirectory()).map((e) => path.join(d, e.name));
    const out: string[] = [];
    const seen = new Set<string>();
    for (const org of await subdirs(root)) {
      for (const user of await subdirs(org)) {
        await Promise.all(
          (await dirents(user)).map(async (e) => {
            const p = path.join(user, e.name);
            if (e.isFile()) return void out.push(p);
            if (!e.isDirectory()) return;
            seen.add(p);
            const cached = this.desktopListing.get(p);
            const active = cached?.files.some((f) => now - (this.fileMeta.get(f)?.mtimeMs ?? 0) < CONFIG.desktopRelistMs);
            // an empty listing is re-read every poll: a new session writes its first transcript seconds after its folder appears
            if (!fresh && cached?.files.length && !active && now - cached.at < CONFIG.desktopRelistMs) return void out.push(...cached.files);
            const projects = path.join(p, ".claude", "projects");
            const entries = ((await fs.readdir(projects, { recursive: true } as any).catch(() => [])) as string[]).map((f) => path.join(projects, f));
            const files = entries.filter(isCliTranscript);
            this.desktopListing.set(p, { at: now, files });
            out.push(...files);
          }),
        );
      }
    }
    for (const k of [...this.desktopListing.keys()]) if (k.startsWith(root + path.sep) && !seen.has(k)) this.desktopListing.delete(k);
    return out;
  }

  private static isSourceFile(p: string): boolean {
    return isCliTranscript(p) || isDesktopSessionFile(p) || isRegistryFile(p) || isHookStateFile(p);
  }

  /**
   * Every desktopVerifyMs, walk each desktop root the slow way and check the layout walk
   * found the same files. If Claude has moved them, fall back to the full walk for that root
   * (nothing goes missing) and raise the banner; a later clean check clears both.
   */
  private async verifyDesktopLayout(): Promise<void> {
    const before = this.desktopLayoutChanged();
    for (const root of CONFIG.desktopSessionDirs) {
      let all: string[];
      try {
        all = ((await fs.readdir(root, { recursive: true } as any)) as string[]).map((e) => path.join(root, e)).filter(Engine.isSourceFile);
      } catch {
        this.desktopFallback.delete(root); // no such dir (desktop app unused) — nothing to miss
        continue;
      }
      const byLayout = new Set((await this.listDesktopRoot(root, true)).filter(Engine.isSourceFile));
      // a file deleted between the two walks isn't a layout change — only count ones still there
      const missed = (await Promise.all(all.filter((p) => !byLayout.has(p)).map(async (p) => ((await fs.stat(p).catch(() => null)) ? p : null)))).filter(Boolean);
      if (missed.length) this.desktopFallback.add(root);
      else this.desktopFallback.delete(root);
    }
    if (this.desktopLayoutChanged() !== before) this.emit("layout", this.desktopLayoutChanged());
  }

  /**
   * Poll a set of source dirs: enumerate matching files, upsert each (the stat-guard makes
   * unchanged files free and reads are incremental), then forget anything we tracked under
   * these roots that has since vanished — e.g. a registry file removed on session exit.
   * This replaces a recursive fs-watcher, which on an AV-scanned home dir pegged the
   * on-access scanner by re-touching the whole tree on every write.
   */
  private async syncRoots(roots: string[]): Promise<void> {
    const present = new Set<string>();
    await Promise.all(
      roots.map(async (dir) => {
        let files: string[];
        try {
          files =
            CONFIG.desktopSessionDirs.includes(dir) && !this.desktopFallback.has(dir)
              ? await this.listDesktopRoot(dir)
              : ((await fs.readdir(dir, { recursive: true } as any)) as string[]).map((e) => path.join(dir, e));
        } catch {
          return; // dir may not exist (e.g. desktop app never used)
        }
        const targets = files.filter(Engine.isSourceFile);
        for (const p of targets) present.add(p);
        await Promise.all(targets.map((p) => this.upsert(p)));
      }),
    );
    // prune vanished files we still track under these roots (hookState is keyed by id → path)
    const tracked = new Set<string>([...this.facts.keys(), ...this.registry.keys()]);
    for (const id of this.hookState.keys()) tracked.add(path.join(CONFIG.hookStateDir, `${id}.json`));
    for (const p of tracked) if (this.underAny(p, roots) && !present.has(p)) this.forget(p);
  }

  /** Prune our own tc-state files once they're older than hookStateGcMs, so terminal
   *  `ended` markers and stale hook writes don't pile up. Only touches OUR directory —
   *  never Claude's registry/transcript files (the app stays read-only to those). */
  private async gcHookState(): Promise<void> {
    const now = Date.now();
    let entries: string[];
    try {
      entries = await fs.readdir(CONFIG.hookStateDir);
    } catch {
      return;
    }
    await Promise.all(
      entries
        .filter((e) => e.endsWith(".json") && !e.endsWith(".tmp"))
        .map(async (e) => {
          const p = path.join(CONFIG.hookStateDir, e);
          try {
            const o = JSON.parse(await fs.readFile(p, "utf8"));
            if (typeof o?.ts === "number" && now - o.ts > CONFIG.dormantMs + CONFIG.hookStateGcMs) {
              await fs.unlink(p);
              this.hookState.delete(path.basename(e, ".json"));
            }
          } catch {
            /* unparseable — leave it; a live session may be mid-write */
          }
        }),
    );
  }

  /** live source dirs, split by how fast they need polling */
  // getters: an account added at runtime is watched from the next poll on
  private static get LIVE_ROOTS() {
    return [CONFIG.hookStateDir, ...ACCOUNTS.map((a) => a.sessionsDir)]; // tiny + latency-sensitive
  }
  private static get FILE_ROOTS() {
    return [...ACCOUNTS.map((a) => a.projectsDir), ...CONFIG.desktopSessionDirs]; // big transcript trees
  }

  /** re-derive every state now, e.g. after a threshold setting changed */
  rederive(): void {
    this.recompute(true);
  }

  /** one-shot: full scan + derive, no timers (used by `once`) */
  async scan(): Promise<void> {
    await this.syncRoots([...Engine.LIVE_ROOTS, ...Engine.FILE_ROOTS]);
    this.recompute(true);
  }

  /** long-running: scan, then POLL + tick for live updates. We poll (stat, then read only
   *  changed/appended bytes) rather than watch: a recursive fs-watcher over the AV-scanned
   *  home dir pegs the on-access scanner as active sessions constantly write transcripts. */
  async start(): Promise<void> {
    await fs.mkdir(CONFIG.hookStateDir, { recursive: true }).catch(() => {});
    await this.scan();

    // hook-state + registry: small + latency-sensitive (live state) → poll fast
    this.intervals.push(setInterval(() => this.syncRoots(Engine.LIVE_ROOTS).then(() => this.recompute()), CONFIG.livePollMs));
    // transcripts + desktop: the big trees → poll a little slower
    this.intervals.push(setInterval(() => this.syncRoots(Engine.FILE_ROOTS).then(() => this.recompute()), CONFIG.filePollMs));
    // fast tick: re-derive time-based state from cached facts, no disk I/O
    this.intervals.push(setInterval(() => this.recompute(), CONFIG.fastTickMs));

    // PR status: initial poll + slow refresh
    this.pollPrs();
    this.intervals.push(setInterval(() => this.pollPrs(), CONFIG.prPollMs));

    // check the desktop layout walk still sees everything: soon after start, then rarely
    setTimeout(() => void this.verifyDesktopLayout(), 60_000).unref?.();
    this.intervals.push(setInterval(() => void this.verifyDesktopLayout(), CONFIG.desktopVerifyMs));

    // prune stale tc-state files: once now, then on a slow timer
    void this.gcHookState();
    this.intervals.push(setInterval(() => void this.gcHookState(), CONFIG.hookGcMs));
  }

  async stop(): Promise<void> {
    this.intervals.forEach(clearInterval);
    this.intervals = [];
  }
}
