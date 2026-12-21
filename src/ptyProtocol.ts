import path from "node:path";

/** bump when the messages between the backend and the pty-host change incompatibly */
export const PTY_PROTOCOL = 1;

/** the pty-host lives next to the database, so dev:solo (same DB) reaches the app's sessions */
export const ptySocketPath = (dataDir: string) => path.join(dataDir, "pty.sock");

export interface PtySessionInfo {
  id: string;
  pid: number;
  cwd: string;
  startedAt: number;
  exitedAt: number | null;
  exitCode: number | null;
  /** opaque to the host: callsign and account the backend started it with */
  meta: { name?: string | null; account?: string | null };
}

export type HostRequest =
  | { op: "hello"; req: number }
  | { op: "spawn"; req: number; id: string; cwd: string; file: string; args: string[]; env: Record<string, string>; cols: number; rows: number; meta: PtySessionInfo["meta"] }
  | { op: "attach"; req: number; id: string }
  | { op: "input"; id: string; data: string }
  | { op: "resize"; id: string; cols: number; rows: number }
  | { op: "kill"; id: string; signal?: string }
  | { op: "quit"; req: number };

export type HostEvent =
  | { ev: "reply"; req: number; ok: boolean; error?: string; version?: number; sessions?: PtySessionInfo[]; info?: PtySessionInfo; data?: string }
  | { ev: "data"; id: string; data: string }
  | { ev: "exit"; info: PtySessionInfo };

/** split a stream into newline-delimited JSON messages */
export function lineReader(onMsg: (m: unknown) => void): (chunk: Buffer) => void {
  let buf = "";
  return (chunk) => {
    buf += chunk.toString("utf8");
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        onMsg(JSON.parse(line));
      } catch {
        /* a malformed line is dropped */
      }
    }
  };
}
