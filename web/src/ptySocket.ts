// One WebSocket per page for every terminal viewer: switching sessions sends a message instead of
// opening a new socket, whose handshake Chrome sometimes holds back for seconds.

type Msg = { t: string; k: string; d?: string; live?: boolean; code?: number | null };
type Handler = (m: Msg) => void;

let ws: WebSocket | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let seq = 0;
const subs = new Map<string, { id: string; on: Handler }>();

function open(): void {
  if (ws || retry) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const sock = new WebSocket(`${proto}://${location.host}/pty`);
  ws = sock;
  sock.onopen = () => {
    for (const [k, s] of subs) sock.send(JSON.stringify({ t: "sub", k, id: s.id }));
  };
  sock.onmessage = (e) => {
    const m = JSON.parse(e.data as string) as Msg;
    subs.get(m.k)?.on(m);
  };
  // the backend restarts on every update; the terminals live on in the pty-host: reconnect and
  // subscribe again (each viewer gets a fresh snapshot)
  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    if (subs.size) retry = setTimeout(() => ((retry = null), open()), 1000);
  };
}

function send(m: unknown): void {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
}

export interface PtyView {
  input(d: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

export function viewPty(id: string, on: Handler): PtyView {
  const k = `v${++seq}`;
  subs.set(k, { id, on });
  if (ws?.readyState === WebSocket.OPEN) send({ t: "sub", k, id });
  else open();
  return {
    input: (d) => send({ t: "i", k, d }),
    resize: (cols, rows) => send({ t: "r", k, cols, rows }),
    close: () => {
      subs.delete(k);
      send({ t: "unsub", k });
    },
  };
}
