import { spawn as spawnProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { launchEnv } from "./open.js";
import { type HostEvent, type HostRequest, PTY_PROTOCOL, type PtySessionInfo, lineReader, ptySocketPath } from "./ptyProtocol.js";

type Reply = Extract<HostEvent, { ev: "reply" }>;
type Req = HostRequest extends infer R ? (R extends { req: number } ? Omit<R, "req"> : never) : never;

/**
 * The backend's link to the pty-host. Emits "data" (id, data), "exit" (info) and "change"
 * whenever the set of sessions changes. Starts the host only when a session is spawned.
 */
export class PtyClient extends EventEmitter {
  readonly sessions = new Map<string, PtySessionInfo>();
  private sock: net.Socket | null = null;
  private connecting: Promise<boolean> | null = null;
  private seq = 0;
  private waiting = new Map<number, (r: Reply) => void>();

  constructor(private readonly dataDir: string) {
    super();
  }

  private get sockPath(): string {
    return ptySocketPath(this.dataDir);
  }

  /** a session runs here (not exited) */
  live(id: string): boolean {
    const s = this.sessions.get(id);
    return !!s && s.exitedAt == null;
  }

  ownsPid(pid: number): boolean {
    for (const s of this.sessions.values()) if (s.exitedAt == null && s.pid === pid) return true;
    return false;
  }

  /** connect if a host already runs (at backend start) — never starts one */
  async connectIfRunning(): Promise<void> {
    if (fs.existsSync(this.sockPath)) await this.connect();
  }

  private connect(): Promise<boolean> {
    if (this.sock) return Promise.resolve(true);
    this.connecting ??= new Promise<boolean>((resolve) => {
      const s = net.connect(this.sockPath);
      s.once("error", () => resolve(false));
      s.once("connect", async () => {
        s.removeAllListeners("error");
        this.sock = s;
        s.on("data", lineReader((m) => this.onEvent(m as HostEvent)));
        s.on("error", () => s.destroy());
        s.on("close", () => this.onClose(s));
        const hello = await this.request({ op: "hello" });
        if (hello.version !== PTY_PROTOCOL) process.stdout.write(`[pty] host speaks protocol ${hello.version}, we ${PTY_PROTOCOL}\n`);
        for (const info of hello.sessions ?? []) this.sessions.set(info.id, info);
        this.emit("change");
        resolve(true);
      });
    }).finally(() => (this.connecting = null));
    return this.connecting;
  }

  private onClose(s: net.Socket): void {
    if (this.sock !== s) return;
    this.sock = null;
    // the host died: its terminals went with it
    const now = Date.now();
    for (const [id, info] of this.sessions) {
      if (info.exitedAt == null) {
        const gone = { ...info, exitedAt: now, exitCode: null };
        this.sessions.set(id, gone);
        this.emit("exit", gone);
      }
    }
    for (const done of this.waiting.values()) done({ ev: "reply", req: -1, ok: false, error: "pty-host disconnected" });
    this.waiting.clear();
    this.emit("change");
  }

  private onEvent(m: HostEvent): void {
    if (m.ev === "reply") {
      this.waiting.get(m.req)?.(m);
      this.waiting.delete(m.req);
    } else if (m.ev === "data") {
      this.emit("data", m.id, m.data);
    } else if (m.ev === "exit") {
      this.sessions.set(m.info.id, m.info);
      this.emit("exit", m.info);
      this.emit("change");
    }
  }

  private request(m: Req): Promise<Reply> {
    const sock = this.sock;
    if (!sock) return Promise.resolve({ ev: "reply", req: -1, ok: false, error: "pty-host not connected" });
    const req = ++this.seq;
    return new Promise((resolve) => {
      this.waiting.set(req, resolve);
      sock.write(JSON.stringify({ ...m, req }) + "\n");
    });
  }

  private post(m: HostRequest): void {
    this.sock?.write(JSON.stringify(m) + "\n");
  }

  /** connect, starting the host first if none runs */
  private async ensure(): Promise<void> {
    if (await this.connect()) return;
    const logFd = fs.openSync(path.join(this.dataDir, "pty-host.log"), "a");
    // `--import tsx` resolves from the repo (cwd), so this works under tsx and tsx watch alike
    const child = spawnProcess(process.execPath, ["--import", "tsx", path.join(import.meta.dirname, "ptyHost.ts"), this.dataDir], {
      cwd: process.cwd(),
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: launchEnv,
    });
    child.unref();
    fs.closeSync(logFd);
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 100));
      if (await this.connect()) return;
    }
    throw new Error("pty-host did not start (see pty-host.log)");
  }

  async spawn(opts: { id: string; cwd: string; file: string; args: string[]; env: Record<string, string>; meta: PtySessionInfo["meta"] }): Promise<PtySessionInfo> {
    await this.ensure();
    const r = await this.request({ op: "spawn", cols: 120, rows: 36, ...opts });
    if (!r.ok || !r.info) throw new Error(r.error ?? "spawn failed");
    this.sessions.set(r.info.id, r.info);
    this.emit("change");
    return r.info;
  }

  /** the session's scrollback so far. `done` runs synchronously with the host's reply, so every
   *  "data" event emitted after it is newer than the snapshot. */
  async attach(id: string, done: (snap: { info: PtySessionInfo; data: string } | null) => void): Promise<void> {
    if (!this.sock) await this.connectIfRunning();
    const sock = this.sock;
    if (!sock) return done(null);
    const req = ++this.seq;
    this.waiting.set(req, (r) => done(r.ok && r.info ? { info: r.info, data: r.data ?? "" } : null));
    sock.write(JSON.stringify({ op: "attach", id, req }) + "\n");
  }

  input(id: string, data: string): void {
    this.post({ op: "input", id, data });
  }

  resize(id: string, cols: number, rows: number): void {
    this.post({ op: "resize", id, cols, rows });
  }

  kill(id: string, signal?: string): void {
    this.post({ op: "kill", id, ...(signal ? { signal } : {}) });
  }
}
