/**
 * pty-host: owns the terminals of the Claude sessions running inside Session Controller.
 * A separate, detached process so a backend restart (every self-update) doesn't kill them.
 * Usage: node --import tsx src/ptyHost.ts <dataDir>
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import type { IPty } from "node-pty";
import { type HostEvent, type HostRequest, PTY_PROTOCOL, type PtySessionInfo, lineReader, ptySocketPath } from "./ptyProtocol.js";

const require = createRequire(import.meta.url);
const pty = require("node-pty") as typeof import("node-pty");

// pnpm unpacks node-pty's prebuilt spawn-helper without its exec bit ("posix_spawnp failed")
try {
  fs.chmodSync(path.join(path.dirname(require.resolve("node-pty/package.json")), "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"), 0o755);
} catch {
  /* built from source, or already executable */
}

const SCROLLBACK_BYTES = 2_000_000;
const KEEP_EXITED_MS = 10 * 60_000;
const IDLE_QUIT_MS = 60_000;

interface Session {
  info: PtySessionInfo;
  term: IPty | null;
  chunks: string[];
  size: number;
}

const dataDir = process.argv[2];
if (!dataDir) {
  console.error("usage: ptyHost <dataDir>");
  process.exit(2);
}
const sockPath = ptySocketPath(dataDir);
const sessions = new Map<string, Session>();
const clients = new Set<net.Socket>();
let lastClientAt = Date.now();

const log = (msg: string) => process.stdout.write(`[${new Date().toISOString()}] ${msg}\n`);
const send = (c: net.Socket, m: HostEvent) => c.write(JSON.stringify(m) + "\n");
const broadcast = (m: HostEvent) => {
  const line = JSON.stringify(m) + "\n";
  for (const c of clients) c.write(line);
};

function record(s: Session, data: string): void {
  s.chunks.push(data);
  s.size += data.length;
  while (s.size > SCROLLBACK_BYTES && s.chunks.length > 1) s.size -= s.chunks.shift()!.length;
}

function spawn(m: Extract<HostRequest, { op: "spawn" }>): PtySessionInfo {
  const live = sessions.get(m.id);
  if (live?.term) throw new Error("session already running");
  const term = pty.spawn(m.file, m.args, { name: "xterm-256color", cols: m.cols, rows: m.rows, cwd: m.cwd, env: m.env });
  const s: Session = {
    info: { id: m.id, pid: term.pid, cwd: m.cwd, startedAt: Date.now(), exitedAt: null, exitCode: null, meta: m.meta },
    term,
    chunks: [],
    size: 0,
  };
  sessions.set(m.id, s);
  term.onData((data) => {
    record(s, data);
    broadcast({ ev: "data", id: m.id, data });
  });
  term.onExit(({ exitCode }) => {
    s.term = null;
    s.info = { ...s.info, exitedAt: Date.now(), exitCode };
    log(`exit ${m.id} code ${exitCode}`);
    broadcast({ ev: "exit", info: s.info });
    setTimeout(() => {
      if (sessions.get(m.id) === s) sessions.delete(m.id);
    }, KEEP_EXITED_MS).unref();
  });
  log(`spawn ${m.id} pid ${term.pid} in ${m.cwd}`);
  return s.info;
}

function handle(c: net.Socket, m: HostRequest): void {
  const reply = (r: Omit<Extract<HostEvent, { ev: "reply" }>, "ev" | "req">) => "req" in m && send(c, { ev: "reply", req: m.req, ...r });
  try {
    switch (m.op) {
      case "hello":
        return void reply({ ok: true, version: PTY_PROTOCOL, sessions: [...sessions.values()].map((s) => s.info) });
      case "spawn":
        return void reply({ ok: true, info: spawn(m) });
      case "attach": {
        const s = sessions.get(m.id);
        // replayed in stream order: every data event sent after this reply is newer than it
        return void reply(s ? { ok: true, info: s.info, data: s.chunks.join("") } : { ok: false, error: "no such session" });
      }
      case "input":
        return void sessions.get(m.id)?.term?.write(m.data);
      case "resize": {
        const t = sessions.get(m.id)?.term;
        if (t && m.cols > 0 && m.rows > 0) t.resize(Math.min(m.cols, 500), Math.min(m.rows, 300));
        return;
      }
      case "kill":
        return void sessions.get(m.id)?.term?.kill(m.signal);
      case "quit":
        if ([...sessions.values()].some((s) => s.term)) return void reply({ ok: false, error: "sessions still running" });
        reply({ ok: true });
        return shutdown("asked to quit");
    }
  } catch (err) {
    reply({ ok: false, error: String((err as Error).message ?? err) });
  }
}

function shutdown(why: string): void {
  log(`quit: ${why}`);
  server.close();
  try {
    fs.unlinkSync(sockPath);
  } catch {
    /* gone already */
  }
  process.exit(0);
}

const server = net.createServer((c) => {
  clients.add(c);
  c.on("data", lineReader((m) => handle(c, m as HostRequest)));
  const drop = () => {
    clients.delete(c);
    lastClientAt = Date.now();
  };
  c.on("close", drop);
  c.on("error", drop);
});

// a live host already answers on the socket → we are a duplicate; a dead one left a stale file
function start(): void {
  const probe = net.connect(sockPath);
  probe.once("connect", () => {
    probe.destroy();
    log("another pty-host is running");
    process.exit(0);
  });
  probe.once("error", () => {
    try {
      fs.unlinkSync(sockPath);
    } catch {
      /* no stale socket */
    }
    server.listen(sockPath, () => {
      fs.chmodSync(sockPath, 0o600);
      log(`listening on ${sockPath} (pid ${process.pid})`);
    });
  });
}

// quit once nothing runs and no backend has been connected for a while
setInterval(() => {
  const live = [...sessions.values()].some((s) => s.term);
  if (!live && clients.size === 0 && Date.now() - lastClientAt > IDLE_QUIT_MS) shutdown("idle");
}, 15_000);

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGHUP", () => {
  /* detached: survive the launching terminal closing */
});
start();
