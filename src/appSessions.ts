import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ACCOUNTS, DEFAULT_ACCOUNT, accountById, accountIdentity, addAccount } from "./accounts.js";
import { install as installHooks } from "./hookInstall.js";
import { readAccountHooks } from "./hooksHealth.js";
import { CONFIG } from "./config.js";
import { type Folder, createWorktree, knownFolders, pickFolder } from "./folders.js";
import type { Engine } from "./engine.js";
import { detectSessionHost, endTerminalSession, launchEnv, reopenTerminalSession } from "./open.js";
import { PtyClient } from "./ptyClient.js";
import type { Store } from "./store.js";
import type { DiscoveredSession } from "./types.js";

type WebSocket = import("@fastify/websocket").WebSocket;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VITE_PORT = 5173;

/** single-quote a word for sh */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * A request may only drive a terminal from our own page. Browsers don't apply CORS to
 * WebSockets and always send Origin, so any website could otherwise open ws://127.0.0.1:4317/pty/…
 * The Host check stops DNS rebinding (evil.example resolving to 127.0.0.1).
 */
export function ownOrigin(req: FastifyRequest, requireOrigin: boolean): boolean {
  const okHost = (h: string, ports: number[]) => {
    try {
      const u = new URL(h.includes("://") ? h : `http://${h}`);
      return (u.hostname === "127.0.0.1" || u.hostname === "localhost") && ports.includes(Number(u.port || 80));
    } catch {
      return false;
    }
  };
  if (!okHost(req.headers.host ?? "", [CONFIG.apiPort, VITE_PORT])) return false;
  const origin = req.headers.origin;
  if (!origin) return !requireOrigin;
  return okHost(origin, [CONFIG.apiPort, VITE_PORT]);
}

/** the folder a CLI session started in, from its transcript's first record that names one */
function startCwd(transcript: string): string | null {
  try {
    const fd = fs.openSync(transcript, "r");
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const m = buf.subarray(0, n).toString("utf8").match(/"cwd":"((?:[^"\\]|\\.)*)"/);
    return m ? (JSON.parse(`"${m[1]}"`) as string) : null;
  } catch {
    return null;
  }
}

const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Claude sessions that run inside Session Controller: their terminals live in the pty-host,
 * the board shows them as link strips and the web UI attaches over /pty/<id>.
 */
export function setupAppSessions(app: FastifyInstance, deps: { engine: Engine; store: Store; list: () => DiscoveredSession[]; push: () => void; land: (id: string) => void }) {
  const { engine, store } = deps;
  const pty = new PtyClient(path.dirname(CONFIG.dbPath));
  void pty.connectIfRunning();
  pty.on("change", deps.push);

  // sessions started here or moved here; a session leaves the set once it runs elsewhere again
  const readIds = () => {
    try {
      return new Set<string>(JSON.parse(store.getSetting("appSessions") ?? "[]"));
    } catch {
      return new Set<string>();
    }
  };
  const appIds = readIds();
  // Listing the folders asks git in every one of them (seconds, with a few hundred sessions). The
  // picker gets the last list at once; a refresh runs behind it, and every few minutes anyway.
  let folderList: { at: number; folders: Folder[] } | null = null;
  let folderScan: Promise<Folder[]> | null = null;
  const scanFolders = (): Promise<Folder[]> =>
    (folderScan ??= knownFolders([...deps.list(), ...store.getSessions()])
      .then((folders) => ((folderList = { at: Date.now(), folders }), folders))
      .finally(() => (folderScan = null)));
  setTimeout(() => void scanFolders().catch(() => undefined), 15_000).unref();
  setInterval(() => void scanFolders().catch(() => undefined), 4 * 60_000).unref();
  const saveIds = () => store.setSetting("appSessions", JSON.stringify([...appIds]));

  const runsElsewhere = (id: string): boolean => {
    const pid = engine.registryEntry(id)?.pid;
    if (!pid || pty.ownsPid(pid)) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  // The terminal a session runs in. /branch, /clear or /resume switch the process to another
  // session id, so match by pid once the registry knows it.
  function ptyKeyFor(id: string): string | null {
    const pid = engine.registryEntry(id)?.pid;
    if (pid) for (const s of pty.sessions.values()) if (s.exitedAt == null && s.pid === pid) return s.id;
    const own = pty.sessions.get(id);
    if (own && own.exitedAt == null && (engine.sessionIdByPid(own.pid) ?? id) === id) return id;
    return null;
  }

  // Keep the set current: a session that now runs in one of our terminals joins it; one resumed in
  // iTerm (or anywhere else) after it ran here leaves it.
  const releasing = new Set<string>();
  // the conversation each of our terminals last showed: /clear (or /resume of another one) swaps it
  // for a new session id in the same terminal, and the one it left is done with
  const shownIn = new Map<string, string>();
  const switchedAt = new Map<string, number>();
  function followSwitches(list: DiscoveredSession[]): void {
    const byId = new Map(list.map((a) => [a.id, a]));
    for (const s of pty.sessions.values()) {
      if (s.exitedAt != null) continue;
      const now = engine.sessionIdByPid(s.pid) ?? s.id;
      const before = shownIn.get(s.id);
      if (!before || before === now || !appIds.has(before)) {
        shownIn.set(s.id, now);
        switchedAt.delete(s.id);
        continue;
      }
      // /branch leaves the original as a conversation of its own (it may even reopen): its fork's
      // transcript says so, and shows up right away (it copies the history). A /clear session has
      // none until its first prompt, so a switch whose transcript doesn't come counts as a /clear.
      const next = byId.get(now);
      if (!next) {
        const since = switchedAt.get(s.id) ?? Date.now();
        switchedAt.set(s.id, since);
        if (Date.now() - since < 10_000) continue;
      }
      shownIn.set(s.id, now);
      switchedAt.delete(s.id);
      if (next?.forkedFrom?.parentId === before) continue;
      appIds.delete(before);
      saveIds();
      deps.land(before);
      deps.push();
    }
  }
  async function track(list: DiscoveredSession[]): Promise<void> {
    followSwitches(list);
    for (const a of list) {
      if (!appIds.has(a.id) && ptyKeyFor(a.id) && engine.registryEntry(a.id)) {
        appIds.add(a.id);
        saveIds();
        deps.push();
      }
      if (!appIds.has(a.id) || releasing.has(a.id) || ptyKeyFor(a.id) || !runsElsewhere(a.id)) continue;
      releasing.add(a.id);
      const host = await detectSessionHost(engine.registryEntry(a.id)!.pid!);
      if (host) store.setHost(a.id, host.kind, host.bin ?? null);
      appIds.delete(a.id);
      saveIds();
      releasing.delete(a.id);
      deps.push();
    }
  }

  async function start(id: string, cwd: string, account: string | null, claudeArgs: string[], name: string | null) {
    const configDir = account && account !== DEFAULT_ACCOUNT ? (accountById(account)?.dir ?? null) : null;
    const env: Record<string, string> = { ...launchEnv, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "SessionController" };
    if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
    else delete env.CLAUDE_CONFIG_DIR;
    // an interactive login shell, so claude finds the user's PATH (the app's GUI PATH lacks it)
    const shell = process.env.SHELL || os.userInfo().shell || "/bin/zsh";
    const info = await pty.spawn({ id, cwd, file: shell, args: ["-l", "-i", "-c", `exec claude ${claudeArgs.map(sq).join(" ")}`], env, meta: { name, account } });
    appIds.add(id);
    saveIds();
    deps.push();
    return info;
  }

  // a strip for a session that has no transcript yet (a fresh one, before its first prompt)
  function pending(known: Set<string>): DiscoveredSession[] {
    return [...pty.sessions.values()]
      .filter((s) => s.exitedAt == null && !known.has(s.id) && !known.has(engine.sessionIdByPid(s.pid) ?? ""))
      .map((s) => ({
        id: s.id,
        source: "cli" as const,
        path: "",
        project: s.cwd,
        branch: null,
        title: s.meta.name || path.basename(s.cwd),
        model: null,
        firstSeenAt: s.startedAt,
        lastActivityAt: s.startedAt,
        state: "needs-input" as const,
        stateSince: s.startedAt,
        lastEventSummary: "Started in Session Controller",
        linkedCliSessionId: null,
        account: s.meta.account ?? DEFAULT_ACCOUNT,
      }));
  }

  // where a strip's session runs (or last ran): our terminal, the Claude desktop app, or a host app
  const hostOf = (a: DiscoveredSession): string | null => {
    if (appIds.has(a.id)) return "app";
    const surfaces = a.surfaces ?? [a.source];
    if (engine.registryEntry(a.id)?.entrypoint === "claude-desktop" || surfaces.includes("desktop")) return "desktop";
    return store.getHost(a.id)?.kind ?? null;
  };
  // Like the Claude desktop app, a session here is a conversation, not a process: once its process
  // is gone (closed, app quit, restart) it keeps waiting for you until you land it, and opening
  // it resumes it. So it never drifts into MIA as wrapped up, dormant or lost.
  const conversationState = (a: DiscoveredSession, live: boolean): DiscoveredSession["state"] =>
    a.state === "suspected-done" || a.state === "dormant" || a.state === "unknown" || (a.state === "idle" && !live) ? "needs-input" : a.state;
  const decorate = (a: DiscoveredSession): DiscoveredSession => {
    const out = { ...a, host: hostOf(a), runsElsewhere: runsElsewhere(a.id) };
    if (!appIds.has(a.id)) return out;
    const live = !!ptyKeyFor(a.id);
    return { ...out, inApp: true, appLive: live, state: conversationState(a, live) };
  };

  // Quitting the app ends the sessions that wait for you (they resume when opened again); one
  // that is still working keeps running in the background unless forced, so no turn is cut off.
  app.post<{ Body: { force?: boolean } }>("/api/app-sessions/stop", async (req, reply) => {
    if (!ownOrigin(req, false)) return reply.code(403).send({ ok: false, error: "forbidden" });
    const working = new Set(deps.list().filter((a) => a.state === "working").map((a) => ptyKeyFor(a.id)));
    let stopped = 0;
    let kept = 0;
    for (const s of pty.sessions.values()) {
      if (s.exitedAt != null) continue;
      if (working.has(s.id) && !req.body?.force) {
        kept++;
        continue;
      }
      pty.kill(s.id, "SIGTERM");
      stopped++;
    }
    return { ok: true, stopped, kept };
  });

  // Claude accounts (config dirs): who each is logged in as, and whether our hooks are wired there
  app.get("/api/accounts", async () => ({
    accounts: ACCOUNTS.map((a) => ({
      id: a.id,
      dir: a.dir.replace(os.homedir(), "~"),
      ...accountIdentity(a),
      hooks: readAccountHooks(a).missingRequired.length === 0,
    })),
  }));

  // A terminal running Claude under that account, in the home folder: on a fresh account its
  // onboarding asks for the login; on an existing one /login switches it.
  const loginTerminal = async (account: string) => {
    const id = randomUUID();
    await start(id, os.homedir(), account, ["--session-id", id, "--name", `Login · ${account}`], `Login · ${account}`);
    return id;
  };

  app.post<{ Body: { name?: string } }>("/api/accounts", async (req, reply) => {
    if (!ownOrigin(req, false)) return reply.code(403).send({ ok: false, error: "forbidden" });
    let a;
    try {
      a = addAccount((req.body?.name ?? "").trim());
    } catch (err) {
      return reply.code(400).send({ ok: false, error: (err as Error).message });
    }
    const warnings: string[] = [];
    if (!installHooks(a, () => undefined, (w) => warnings.push(w))) return reply.code(500).send({ ok: false, error: warnings.join(" ") || "Could not wire the hooks" });
    deps.push();
    try {
      return { ok: true, account: a.id, id: await loginTerminal(a.id) };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: String((err as Error).message ?? err) });
    }
  });

  app.post<{ Params: { account: string } }>("/api/accounts/:account/login", async (req, reply) => {
    if (!ownOrigin(req, false)) return reply.code(403).send({ ok: false, error: "forbidden" });
    const a = accountById(req.params.account);
    if (!a) return reply.code(404).send({ ok: false, error: "No such account" });
    if (!readAccountHooks(a).missingRequired.length || installHooks(a, () => undefined, () => undefined)) {
      try {
        return { ok: true, account: a.id, id: await loginTerminal(a.id) };
      } catch (err) {
        return reply.code(500).send({ ok: false, error: String((err as Error).message ?? err) });
      }
    }
    return reply.code(500).send({ ok: false, error: "Could not wire the hooks" });
  });

  // folders for the new-session picker: where sessions ran, folded to repo / worktree roots
  // ?fresh waits for the refresh the first answer started, so the picker can catch up in place
  app.get<{ Querystring: { fresh?: string } }>("/api/folders", async (req) => {
    const home = os.homedir();
    if (req.query.fresh != null) return { home, folders: await (folderScan ?? scanFolders()), refreshing: false };
    if (!folderList) return { home, folders: await scanFolders(), refreshing: false };
    const refreshing = Date.now() - folderList.at > 30_000;
    if (refreshing) void scanFolders().catch(() => undefined);
    return { home, folders: folderList.folders, refreshing };
  });

  app.post<{ Body: { start?: string } }>("/api/folders/pick", async (req, reply) => {
    if (!ownOrigin(req, false)) return reply.code(403).send({ ok: false, error: "forbidden" });
    return { ok: true, path: await pickFolder(req.body?.start ?? null) };
  });

  app.post<{ Body: { cwd?: string; name?: string; account?: string; worktree?: { branch?: string } } }>("/api/sessions", async (req, reply) => {
    if (!ownOrigin(req, false)) return reply.code(403).send({ ok: false, error: "forbidden" });
    let cwd = path.resolve((req.body?.cwd ?? "").trim().replace(/^~(?=$|\/)/, os.homedir()));
    if (!isDir(cwd)) return reply.code(400).send({ ok: false, error: "No such folder" });
    const account = req.body?.account && ACCOUNTS.some((a) => a.id === req.body.account) ? req.body.account : DEFAULT_ACCOUNT;
    const name = (req.body?.name ?? "").trim().slice(0, 80) || null;
    const id = randomUUID();
    try {
      if (req.body?.worktree) cwd = await createWorktree(cwd, req.body.worktree.branch?.trim() || null);
      await start(id, cwd, account, ["--session-id", id, ...(name ? ["--name", name] : [])], name);
      return { ok: true, id };
    } catch (err) {
      const e = err as Error & { stderr?: string };
      // git's last line says what went wrong ("fatal: 'x' is already used by worktree at …")
      const msg = e.stderr?.trim().split("\n").pop() || e.message || String(err);
      return reply.code(500).send({ ok: false, error: msg.replace(/^fatal: /, "") });
    }
  });

  // continue a session here: an ended in-app one, or a closed iTerm one (that moves it here)
  app.post<{ Params: { id: string } }>("/api/aircraft/:id/resume-here", async (req, reply) => {
    if (!ownOrigin(req, false)) return reply.code(403).send({ ok: false, error: "forbidden" });
    const id = req.params.id;
    if (!UUID.test(id)) return reply.code(400).send({ ok: false, error: "not a CLI session" });
    if (ptyKeyFor(id)) return { ok: true, id };
    if (runsElsewhere(id)) return reply.code(409).send({ ok: false, error: "This session still runs in another terminal. End it there first." });
    const a = deps.list().find((x) => x.id === id);
    const ended = pty.sessions.get(id);
    if (!ended && (!a || !(a.surfaces ?? [a.source]).includes("cli"))) return reply.code(404).send({ ok: false, error: "not found" });
    const cwd = [ended?.cwd, a?.path ? startCwd(a.path) : null, engine.registryEntry(id)?.cwd, a?.project].find((p): p is string => !!p && isDir(p));
    if (!cwd) return reply.code(400).send({ ok: false, error: "The session's folder is gone" });
    const name = ended?.meta.name ?? null;
    // a session that ended before its first prompt has no transcript to resume: start it afresh
    const args = a?.path && fs.existsSync(a.path) ? ["--resume", id] : ["--session-id", id, ...(name ? ["--name", name] : [])];
    try {
      await start(id, cwd, a?.account ?? ended?.meta.account ?? null, args, name);
      return { ok: true, id };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: String((err as Error).message ?? err) });
    }
  });

  // The way out: continue an app session in iTerm (when the dock misbehaves, or you'd rather).
  // Its terminal here ends first, so the conversation never runs twice; only while it waits.
  app.post<{ Params: { id: string } }>("/api/aircraft/:id/open-in-iterm", async (req, reply) => {
    if (!ownOrigin(req, false)) return reply.code(403).send({ ok: false, error: "forbidden" });
    const id = req.params.id;
    if (!UUID.test(id) || !appIds.has(id)) return reply.code(404).send({ ok: false, error: "not a Session Controller session" });
    const a = deps.list().find((x) => x.id === id);
    if (a?.state === "working") return reply.code(409).send({ ok: false, error: "Claude is still working. Try again once it waits for you." });
    const key = ptyKeyFor(id);
    const info = key ? pty.sessions.get(key) : pty.sessions.get(id);
    const cwd = [info?.cwd, a?.path ? startCwd(a.path) : null, engine.registryEntry(id)?.cwd, a?.project].find((p): p is string => !!p && isDir(p));
    if (!cwd) return reply.code(400).send({ ok: false, error: "The session's folder is gone" });
    if (!a?.path || !fs.existsSync(a.path)) return reply.code(400).send({ ok: false, error: "Nothing to continue yet: the session has no conversation." });
    if (key) {
      pty.kill(key, "SIGTERM");
      for (let i = 0; i < 60 && pty.live(key); i++) await new Promise((r) => setTimeout(r, 100));
      if (pty.live(key)) return reply.code(500).send({ ok: false, error: "Claude didn't stop here." });
    }
    const account = a.account ?? info?.meta.account ?? null;
    const configDir = account && account !== DEFAULT_ACCOUNT ? (accountById(account)?.dir ?? null) : null;
    appIds.delete(id);
    saveIds();
    if (!(await reopenTerminalSession("iterm", cwd, id, configDir))) {
      appIds.add(id);
      saveIds();
      deps.push();
      return reply.code(500).send({ ok: false, error: "Couldn't open iTerm. Continue it here instead." });
    }
    store.setHost(id, "iterm", null);
    deps.push();
    return { ok: true, id };
  });

  // Move a session that runs in another terminal (iTerm, …) here: end it there, resume it here.
  // Only while it waits, so no turn is cut off mid-work.
  app.post<{ Params: { id: string } }>("/api/aircraft/:id/move-here", async (req, reply) => {
    if (!ownOrigin(req, false)) return reply.code(403).send({ ok: false, error: "forbidden" });
    const id = req.params.id;
    if (!UUID.test(id)) return reply.code(400).send({ ok: false, error: "not a CLI session" });
    if (ptyKeyFor(id)) return { ok: true, id };
    const reg = engine.registryEntry(id);
    if (!reg?.pid || !runsElsewhere(id)) return reply.code(409).send({ ok: false, error: "This session isn't running anywhere. Use Open in Session Controller." });
    const a = deps.list().find((x) => x.id === id);
    // the desktop app runs its conversations with a plain CLI entrypoint too: killing one it still
    // shows would break that chat, but archiving hides it (without ending the process)
    if ((reg.entrypoint === "claude-desktop" || (a && hostOf(a) === "desktop")) && !a?.desktopArchived)
      return reply.code(409).send({ ok: false, error: "It's still open in the Claude app. Archive it there, then open it here." });
    if (a?.state === "working") return reply.code(409).send({ ok: false, error: "Claude is working in this session. Move it once it waits for you." });
    const cwd = [reg.cwd, a?.path ? startCwd(a.path) : null, a?.project].find((p): p is string => !!p && isDir(p));
    if (!cwd) return reply.code(400).send({ ok: false, error: "The session's folder is gone" });
    if (!(await endTerminalSession(reg.pid))) return reply.code(500).send({ ok: false, error: "The session didn't stop in its terminal." });
    try {
      await start(id, cwd, a?.account ?? null, ["--resume", id], a?.title ?? null);
      return { ok: true, id };
    } catch (err) {
      return reply.code(500).send({ ok: false, error: String((err as Error).message ?? err) });
    }
  });

  // one terminal viewer: {t:"s"} replays the scrollback, then {t:"o"} streams output and {t:"x"} the exit
  app.get<{ Params: { id: string } }>(
    "/pty/:id",
    {
      websocket: true,
      preValidation: async (req, reply) => {
        if (!ownOrigin(req, true)) await reply.code(403).send("forbidden");
      },
    },
    async (socket: WebSocket, req) => {
      const id = ptyKeyFor((req.params as { id: string }).id) ?? (req.params as { id: string }).id;
      const send = (m: unknown) => socket.readyState === 1 && socket.send(JSON.stringify(m));
      let ready = false;
      const onData = (sid: string, data: string) => ready && sid === id && send({ t: "o", d: data });
      const onExit = (info: { id: string; exitCode: number | null }) => info.id === id && send({ t: "x", code: info.exitCode });
      pty.on("data", onData);
      pty.on("exit", onExit);
      socket.on("close", () => {
        pty.off("data", onData);
        pty.off("exit", onExit);
      });
      socket.on("message", (raw: Buffer) => {
        let m: { t?: string; d?: string; cols?: number; rows?: number };
        try {
          m = JSON.parse(raw.toString("utf8"));
        } catch {
          return;
        }
        if (m.t === "i" && typeof m.d === "string") pty.input(id, m.d);
        else if (m.t === "r" && Number.isInteger(m.cols) && Number.isInteger(m.rows)) pty.resize(id, m.cols!, m.rows!);
      });
      await pty.attach(id, (snap) => {
        if (!snap) {
          send({ t: "gone" });
          return socket.close();
        }
        send({ t: "s", d: snap.data, live: snap.info.exitedAt == null });
        ready = true;
        if (snap.info.exitedAt != null) send({ t: "x", code: snap.info.exitCode });
      });
    },
  );

  // All terminal viewers of a page share one socket: switching sessions is a message, not a new
  // WebSocket handshake (which Chrome sometimes holds back for seconds). Each viewer subscribes
  // with its own key `k`, which tags everything sent back for it.
  app.get(
    "/pty",
    {
      websocket: true,
      preValidation: async (req, reply) => {
        if (!ownOrigin(req, true)) await reply.code(403).send("forbidden");
      },
    },
    (socket: WebSocket) => {
      const send = (m: unknown) => socket.readyState === 1 && socket.send(JSON.stringify(m));
      const subs = new Map<string, { id: string; ready: boolean }>();
      const onData = (sid: string, data: string) => {
        for (const [k, sub] of subs) if (sub.ready && sub.id === sid) send({ t: "o", k, d: data });
      };
      const onExit = (info: { id: string; exitCode: number | null }) => {
        for (const [k, sub] of subs) if (sub.id === info.id) send({ t: "x", k, code: info.exitCode });
      };
      pty.on("data", onData);
      pty.on("exit", onExit);
      socket.on("close", () => {
        pty.off("data", onData);
        pty.off("exit", onExit);
        subs.clear();
      });
      socket.on("message", (raw: Buffer) => {
        let m: { t?: string; k?: string; id?: string; d?: string; cols?: number; rows?: number };
        try {
          m = JSON.parse(raw.toString("utf8"));
        } catch {
          return;
        }
        const k = typeof m.k === "string" ? m.k : null;
        if (!k) return;
        if (m.t === "sub" && typeof m.id === "string") {
          const sub = { id: ptyKeyFor(m.id) ?? m.id, ready: false };
          subs.set(k, sub);
          void pty.attach(sub.id, (snap) => {
            if (subs.get(k) !== sub) return; // unsubscribed meanwhile
            if (!snap) {
              subs.delete(k);
              return void send({ t: "gone", k });
            }
            send({ t: "s", k, d: snap.data, live: snap.info.exitedAt == null });
            sub.ready = true;
            if (snap.info.exitedAt != null) send({ t: "x", k, code: snap.info.exitCode });
          });
          return;
        }
        const sub = subs.get(k);
        if (!sub) return;
        if (m.t === "unsub") subs.delete(k);
        else if (m.t === "i" && typeof m.d === "string") pty.input(sub.id, m.d);
        else if (m.t === "r" && Number.isInteger(m.cols) && Number.isInteger(m.rows)) pty.resize(sub.id, m.cols!, m.rows!);
      });
    },
  );

  // a session put away in the hangar frees its terminal; opening it later resumes the conversation
  const release = (id: string): void => {
    const key = appIds.has(id) ? ptyKeyFor(id) : null;
    if (key) pty.kill(key, "SIGTERM");
  };

  return { pty, pending, decorate, track, release, owns: (id: string) => appIds.has(id) };
}
