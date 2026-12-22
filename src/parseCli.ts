import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { costOf, isPriced, type Usage } from "./pricing.js";
import type { CostTokens, SessionFacts, TailKind } from "./types.js";
import { firstLine, truncate } from "./util.js";

/**
 * A transcript line normalised to the one thing we care about for status: what kind
 * of turn it was, when, and whether it errored. Note that `user` lines carrying a
 * tool_result block are NOT human input — they are tool output routed under the user
 * role, so they must classify as "tool-result", not "human".
 */
interface NormEvent {
  kind: "human" | "assistant-text" | "assistant-tool" | "assistant-ask" | "tool-result" | "interrupt" | "system" | "meta";
  ts: number | null;
  summary: string;
  isError: boolean;
}

/** Claude Code injects this user turn when you hit ESC — the session is now waiting on you,
 *  not working, even though the last hook/tool event said "working". */
const INTERRUPT_RE = /\[Request interrupted by user/;

/** all text a user turn carries — plain string content, `text` blocks, and the string body
 *  of a `tool_result` block — so we can spot the interrupt marker wherever it lands. */
function userText(o: any): string {
  const c = o?.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((b) => (typeof b?.text === "string" ? b.text : typeof b?.content === "string" ? b.content : ""))
      .join(" ");
  }
  return "";
}

/** tools that block waiting on the user — their call means "needs you", not "working" */
const ASK_TOOLS: Record<string, string> = {
  AskUserQuestion: "asked you a question",
  ExitPlanMode: "waiting for plan approval",
};

function classify(o: any): NormEvent {
  const type = o?.type;
  const ts = typeof o?.timestamp === "string" ? Date.parse(o.timestamp) : null;
  const content = o?.message?.content;
  const blocks: any[] = Array.isArray(content) ? content : [];
  const blockTypes = new Set(blocks.map((b) => b?.type));

  if (type === "assistant") {
    if (blockTypes.has("tool_use")) {
      const names = blocks
        .filter((b) => b.type === "tool_use")
        .map((b) => b.name)
        .filter(Boolean) as string[];
      // a tool that waits on the user (AskUserQuestion / ExitPlanMode) = "needs you"
      const ask = names.find((n) => ASK_TOOLS[n]);
      if (ask) return { kind: "assistant-ask", ts, summary: ASK_TOOLS[ask], isError: false };
      return { kind: "assistant-tool", ts, summary: `running tool: ${names.join(", ") || "?"}`, isError: false };
    }
    const text = blocks.find((b) => b.type === "text")?.text ?? (typeof content === "string" ? content : "");
    return { kind: "assistant-text", ts, summary: truncate(firstLine(text), 70) || "assistant responded", isError: false };
  }

  if (type === "user") {
    // Context Claude Code injects under the user role (e.g. the reminder `/rename` appends
    // after a finished turn) — not you typing, so it must not read as a new prompt.
    // Same for the summary a compaction writes — Claude Code also compacts on its own while idle.
    if (o.isMeta === true || o.isCompactSummary === true) return { kind: "meta", ts, summary: "", isError: false };
    // An ESC interrupt fires no Stop hook, so this transcript turn is the authoritative
    // "you took back control" signal — flag it distinctly so state derivation reads it as
    // needs-input, not as work-in-motion (which a plain human/tool-result tail implies).
    if (INTERRUPT_RE.test(userText(o))) return { kind: "interrupt", ts, summary: "interrupted — waiting on you", isError: false };
    if (blockTypes.has("tool_result")) {
      const isError = blocks.some((b) => b.type === "tool_result" && b.is_error === true);
      return { kind: "tool-result", ts, summary: isError ? "tool error" : "tool result received", isError };
    }
    const text = typeof content === "string" ? content : blocks.find((b) => b.type === "text")?.text ?? "";
    return { kind: "human", ts, summary: `you: ${truncate(cleanUserText(text), 60)}`, isError: false };
  }

  if (type === "system") {
    const isError = Array.isArray(o.hookErrors) && o.hookErrors.length > 0;
    return { kind: "system", ts, summary: String(o.subtype ?? "system"), isError };
  }

  // queue-operation, ai-title, last-prompt, attachment, ...
  return { kind: "meta", ts, summary: "", isError: false };
}

const CONVERSATIONAL = new Set<NormEvent["kind"]>(["human", "assistant-text", "assistant-tool", "assistant-ask", "tool-result", "interrupt"]);

/** The `/compact` continuation preamble Claude Code injects as the first user turn of a
 *  session that resumed a context-exhausted one. It names the parent transcript path,
 *  whose basename is the predecessor session id we link to. */
const CONTINUATION_RE = /continued from a previous conversation/i;
const PARENT_ID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl/i;

/** full text of a user turn (string content, or the joined `text` blocks) — unlike the
 *  classifier's summary this isn't truncated, so we can scan it for the parent path. */
function humanText(o: any): string {
  const content = o?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b) => b?.type === "text").map((b) => b?.text ?? "").join(" ");
  return "";
}

/**
 * Strip harness noise from a user message so it reads as a title: XML-ish wrappers
 * (`<command-message>`, `<command-name>`, `<local-command-…>`, `<task-notification>`),
 * caveat preambles, and collapsed whitespace.
 */
function cleanUserText(s: string): string {
  const oneLine = firstLine(s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " "));
  return oneLine.replace(/^Caveat:.*?\.\s*/i, "").trim();
}

/**
 * Incremental parse state for one transcript. Transcripts are append-only JSONL, and the
 * derived facts depend only on first-seen fields + the running tail — so we keep a byte
 * cursor and, on each update, read ONLY the appended bytes instead of the whole file.
 * That matters a lot when the file (and the AV scan it triggers on every read) is tens of
 * MB and an active session appends constantly. `carry` holds a not-yet-terminated trailing
 * line, kept in memory so we never re-read it from disk.
 */
export interface CliCursor {
  /** byte position just past the last fully-consumed (newline-terminated) line */
  offset: number;
  /** decoded partial line after `offset` (no trailing newline yet) */
  carry: string;
  sessionId: string | null;
  cwd: string | null;
  branch: string | null;
  aiTitle: string | null;
  /** the `/rename` title — kept in the transcript, so it outlives the live registry entry */
  customTitle: string | null;
  firstUserText: string | null;
  /** predecessor session id, if this transcript opens with the `/compact` continuation
   *  preamble ("This session is being continued…"), else null */
  continuedFrom: string | null;
  /** `/branch`: the session the copied lines came from, and the first line after the copy */
  forkParent: string | null;
  branchedAt: number | null;
  firstTs: number | null;
  contextTokens: number | null;
  lastActivityAt: number | null;
  tail: NormEvent | null;
  /** model of the most recent assistant turn (last one wins) */
  model: string | null;
  /** running API-equivalent cost of every priced request so far */
  costUsd: number;
  /** running token totals behind `costUsd` */
  costTokens: CostTokens;
  /** cost split by the LOCAL calendar day each turn happened on (YYYY-MM-DD). A session
   *  routinely spans midnight, so "what did today cost" can only be answered per turn —
   *  attributing a session's whole spend to its last-active day overstates today badly. */
  costByDay: Record<string, number>;
  /** at least one turn ran on a model with no entry in the price table, so `costUsd`
   *  understates the real figure — the UI shows this as "unknown", not as free */
  costUnpriced: boolean;
  /** requestIds already billed. Claude Code writes one transcript line per content block
   *  of a response, each repeating the SAME `requestId` and the SAME `usage` — without
   *  this set a multi-block turn is billed once per block. */
  billed: Set<string>;
  /** background tasks (Bash, MCP, async agents) started but not yet reported back via a
   *  `<task-notification>`: task id → launch time (ms) and whether it is a shell */
  pendingTasks: Map<string, { at: number; shell: boolean }>;
  /** Claude's latest words to you (its last text, or the question it asked) and what it is
   *  doing right now (its latest tool call) — the strip's message line */
  said: SessionFacts["said"];
  doing: string | null;
  /** Bash tool calls awaiting their result: tool_use id → command */
  bashCalls: Map<string, string>;
}

function emptyCursor(): CliCursor {
  return {
    offset: 0,
    carry: "",
    sessionId: null,
    cwd: null,
    branch: null,
    aiTitle: null,
    customTitle: null,
    firstUserText: null,
    continuedFrom: null,
    forkParent: null,
    branchedAt: null,
    firstTs: null,
    contextTokens: null,
    lastActivityAt: null,
    tail: null,
    model: null,
    costUsd: 0,
    costTokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    costByDay: {},
    costUnpriced: false,
    billed: new Set(),
    pendingTasks: new Map(),
    said: null,
    doing: null,
    bashCalls: new Map(),
  };
}

// How Claude Code announces a background task in a tool result, and how it reports one back.
// Anchored at the start: the real notice IS the whole tool result, while a tool that merely
// prints such text (a grep over transcripts) must not count.
const TASK_LAUNCH_RES: [RegExp, boolean][] = [
  [/^Command running in background with ID: ([A-Za-z0-9_-]+)/, true], // Bash run_in_background
  [/^Command did not complete[^\n]*moved to the background \(ID: ([A-Za-z0-9_-]+)\)/, true], // Bash past its timeout
  [/^MCP tool [^\n]*moved to the background as task ([A-Za-z0-9_-]+)/, false], // a slow MCP call
  [/^Async agent launched successfully[\s\S]*?agentId: ([A-Za-z0-9_-]+)/, false], // background subagent
];
const TASK_DONE_RE = /<task-id>([^<]+)<\/task-id>[\s\S]*?<status>(completed|failed|killed|stopped)<\/status>/g;

// A background shell only counts when Claude waits on it to finish (a CI poll loop, a sleep, a
// test run). A dev server or watcher reports back only when it is killed, so Claude waits on you,
// and a server often runs under a repo's own script name — hence a whitelist, not a blacklist.
const SHELL_WAIT_RE = /\bgh\s+(?:run\s+watch|pr\s+checks\b[^|;&]*--watch)/;
// a PORT= assignment or `node dist/main.js` starts a server even after a `build &&`
const SHELL_SERVER_RE = /(?<![/\w.-])(?:dev|serve|server|start|preview|storybook|bff)\b|--watch\b|\btail\s+-[fF]\b|(?<![\w-])PORT=\d|\bnode\s+\S*\bmain\.[cm]?js\b/;
const SHELL_FINITE_RE = /\b(?:sleep|until|while|wait)\b|\bfor\s+\w+\s+in\b|\b(?:test|tests|build|lint|typecheck|tsc|vitest|jest|playwright|pytest|phpunit)\b/;

export function shellAwaited(command: string): boolean {
  return SHELL_WAIT_RE.test(command) || (!SHELL_SERVER_RE.test(command) && SHELL_FINITE_RE.test(command));
}

function blockText(b: any): string {
  if (typeof b?.content === "string") return b.content;
  if (Array.isArray(b?.content)) return b.content.map((x: any) => (typeof x?.text === "string" ? x.text : "")).join("\n");
  return "";
}

/** track background tasks: a tool result starts one, a task notification ends it */
function trackTasks(c: CliCursor, o: any, ts: number | null): void {
  const content = o.message?.content;
  if (o.type === "assistant" && Array.isArray(content)) {
    for (const b of content) {
      if (b?.type !== "tool_use") continue;
      if (b.name === "Bash" && typeof b.id === "string") c.bashCalls.set(b.id, String(b.input?.command ?? ""));
      // a task Claude stops itself gets no task-notification
      if (b.name === "TaskStop" || b.name === "KillShell") c.pendingTasks.delete(String(b.input?.task_id ?? b.input?.shell_id ?? ""));
    }
  }
  if (o.type === "user" && Array.isArray(content)) {
    for (const b of content) {
      if (b?.type !== "tool_result") continue;
      const command = c.bashCalls.get(b.tool_use_id);
      c.bashCalls.delete(b.tool_use_id);
      const text = blockText(b);
      if (!text.includes("background")) continue;
      for (const [re, shell] of TASK_LAUNCH_RES) {
        const m = text.trimStart().match(re);
        if (m && (!shell || shellAwaited(command ?? ""))) c.pendingTasks.set(m[1], { at: ts ?? Date.now(), shell });
      }
    }
  }
  const note =
    o.type === "queue-operation" && typeof o.content === "string"
      ? o.content
      : o.type === "user" && typeof content === "string"
        ? content
        : o.type === "user" && Array.isArray(content) && content[0]?.type === "text"
          ? String(content[0].text ?? "")
          : "";
  if (note.startsWith("<task-notification>")) for (const m of note.matchAll(TASK_DONE_RE)) c.pendingTasks.delete(m[1]);
}

/** fold one transcript line into the running cursor (first-wins ids, last-wins tail) */
function ingestLine(c: CliCursor, s: string): void {
  let o: any;
  try {
    o = JSON.parse(s);
  } catch {
    return; // defensive: never crash on a malformed/partial line
  }
  if (o.sessionId && !c.sessionId) c.sessionId = o.sessionId;
  if (typeof o.cwd === "string" && o.cwd) c.cwd = o.cwd;
  if (typeof o.gitBranch === "string" && o.gitBranch) c.branch = o.gitBranch;
  if (o.type === "ai-title" && o.aiTitle) c.aiTitle = String(o.aiTitle);
  if (o.type === "custom-title" && typeof o.customTitle === "string") c.customTitle = o.customTitle.trim() || null;

  // context = prompt tokens of the most recent assistant turn (last one wins)
  const u: Usage | null = o.type === "assistant" ? o.message?.usage ?? null : null;
  if (u) {
    c.contextTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    const model = typeof o.message?.model === "string" ? o.message.model : null;
    if (model) c.model = model;
    bill(c, o, u, model);
  }

  const ev = classify(o);
  trackTasks(c, o, ev.ts);
  if (o.forkedFrom?.sessionId && c.branchedAt == null) c.forkParent = String(o.forkedFrom.sessionId);
  else if (c.forkParent && c.branchedAt == null && ev.ts != null) c.branchedAt = ev.ts;
  if (ev.ts != null) {
    if (c.firstTs == null) c.firstTs = ev.ts;
    c.lastActivityAt = ev.ts; // last timed event wins
  }
  if ((ev.kind === "human" || o.isCompactSummary === true) && !c.firstUserText) {
    const raw = humanText(o);
    // `/branch` copies the parent's history (each copied line carries `forkedFrom`), including
    // any compaction preamble naming the parent's transcript — a fork is its own flight, so a
    // copied preamble must not make it the parent's continuation.
    if (o.forkedFrom) {
      if (ev.kind === "human" && !CONTINUATION_RE.test(raw)) c.firstUserText = ev.summary.replace(/^you:\s*/, "");
    } else if (CONTINUATION_RE.test(raw)) {
      // A compaction continuation opens with the preamble naming its parent transcript;
      // capture that predecessor id so the board can fold both into one flight. Don't let
      // the boilerplate preamble become the title — wait for the first real prompt (the
      // folded flight inherits the predecessor's title until then).
      if (c.continuedFrom == null) {
        const m = raw.match(PARENT_ID_RE);
        if (m && m[1] !== c.sessionId) c.continuedFrom = m[1];
      }
    } else if (ev.kind === "human") {
      c.firstUserText = ev.summary.replace(/^you:\s*/, "");
    }
  }
  if (CONVERSATIONAL.has(ev.kind)) c.tail = ev; // last conversational event wins
  if (o.type === "assistant") noteSaid(c, o);
}

/** a message line for the strip: plain prose, no markdown markers, one line */
function plain(s: string, max = 240): string {
  const t = s
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^#+\s*/gm, "")
    .replace(/[*_]{1,2}([^*_]+)[*_]{1,2}/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + "…" : t;
}

/** what a tool call is about, in a few words: its description, command, file or pattern */
function toolGist(b: any): string {
  const i = b?.input ?? {};
  // a bare command reads best without its leading `cd <dir> &&` and with ~ for the home folder
  const cmd = typeof i.command === "string" ? i.command.replace(/^\s*cd\s+\S+\s*(&&|;)\s*/, "") : null;
  const what = i.description ?? cmd ?? (typeof i.file_path === "string" ? path.basename(i.file_path) : null) ?? i.pattern ?? i.url ?? i.prompt ?? "";
  return plain(`${b?.name ?? "tool"}${what ? ` · ${String(what)}` : ""}`, 120).split(os.homedir()).join("~");
}

function noteSaid(c: CliCursor, o: any): void {
  const blocks: any[] = Array.isArray(o?.message?.content) ? o.message.content : [];
  for (const b of blocks) {
    if (b?.type === "text" && typeof b.text === "string" && b.text.trim()) c.said = { kind: "text", text: plain(b.text) };
    if (b?.type !== "tool_use") continue;
    if (b.name === "AskUserQuestion") {
      const q = b.input?.questions?.[0]?.question;
      c.said = { kind: "ask", text: plain(typeof q === "string" && q ? q : "asked you a question") };
    } else if (b.name === "ExitPlanMode") {
      c.said = { kind: "ask", text: "Plan ready for your approval" };
    } else {
      c.doing = toolGist(b);
    }
  }
}

/**
 * Add one assistant turn's usage to the cursor's running cost, unless its request was
 * already billed (see `CliCursor.billed`). An unpriced model contributes its tokens but
 * no dollars, and raises the `costUnpriced` flag so the total is never passed off as
 * complete.
 */
function bill(c: CliCursor, o: any, u: Usage, model: string | null): void {
  const key = typeof o.requestId === "string" ? o.requestId : typeof o.message?.id === "string" ? o.message.id : null;
  if (key) {
    if (c.billed.has(key)) return;
    c.billed.add(key);
  }

  const split = u.cache_creation;
  const cacheWrite = split
    ? (split.ephemeral_5m_input_tokens ?? 0) + (split.ephemeral_1h_input_tokens ?? 0)
    : u.cache_creation_input_tokens ?? 0;
  c.costTokens.input += u.input_tokens ?? 0;
  c.costTokens.output += u.output_tokens ?? 0;
  c.costTokens.cacheRead += u.cache_read_input_tokens ?? 0;
  c.costTokens.cacheWrite += cacheWrite;

  const usd = costOf(u, model);
  if (usd == null) {
    if (!isPriced(model)) c.costUnpriced = true;
    return;
  }
  c.costUsd += usd;
  const day = localDay(o.timestamp);
  if (day) c.costByDay[day] = (c.costByDay[day] ?? 0) + usd;
}

/** a transcript timestamp → its LOCAL calendar day as YYYY-MM-DD (the day the user was
 *  working, which is what a "today" figure has to mean — not the UTC day) */
function localDay(ts: unknown): string | null {
  if (typeof ts !== "string") return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function cursorToFacts(filePath: string, c: CliCursor): SessionFacts {
  const sessionId = c.sessionId ?? path.basename(filePath).replace(/\.jsonl$/, "");
  const title = c.customTitle ?? c.aiTitle ?? (c.firstUserText ? truncate(c.firstUserText, 60) : sessionId);
  const tailKind: TailKind = (c.tail?.kind as TailKind) ?? "none";
  return {
    id: sessionId,
    source: "cli",
    path: filePath,
    project: c.cwd,
    branch: c.branch,
    title,
    model: c.model,
    firstSeenAt: c.firstTs,
    lastActivityAt: c.lastActivityAt,
    linkedCliSessionId: null,
    tailKind,
    tailIsError: c.tail?.isError ?? false,
    tailSummary: c.tail?.summary || "no conversation yet",
    tailAt: c.tail?.ts ?? null,
    contextTokens: c.contextTokens,
    costUsd: c.costUsd,
    costTokens: { ...c.costTokens },
    costByDay: { ...c.costByDay },
    costUnpriced: c.costUnpriced,
    continuedFrom: c.continuedFrom,
    forkedFrom: c.forkParent && c.branchedAt != null ? { parentId: c.forkParent, at: c.branchedAt } : null,
    pendingTasks: [...c.pendingTasks.values()],
    said: c.said,
    doing: c.doing,
  };
}

/**
 * Parse a transcript incrementally: given the cursor from the previous parse, read only
 * the bytes appended since, and return the updated facts + a new cursor. Pass `prev = null`
 * for a full read (first time). Resets to a full read if the file shrank (truncated /
 * rotated). Reads nothing when there are no new bytes.
 */
export async function parseCliIncremental(
  filePath: string,
  prev: CliCursor | null,
): Promise<{ facts: SessionFacts; cursor: CliCursor } | null> {
  let fh: fs.FileHandle;
  try {
    fh = await fs.open(filePath, "r");
  } catch {
    return null;
  }
  try {
    const { size } = await fh.stat();
    // fresh parse, or reset when the file got smaller than we'd already consumed
    // shallow spread would share `costTokens` / `billed` with the caller's cursor, so a
    // re-parse would mutate the previous snapshot's totals
    let cursor =
      prev && size >= prev.offset
        ? { ...prev, costTokens: { ...prev.costTokens }, costByDay: { ...prev.costByDay }, billed: new Set(prev.billed) }
        : emptyCursor();
    const readFrom = cursor.offset + Buffer.byteLength(cursor.carry, "utf8");

    if (size > readFrom) {
      const len = size - readFrom;
      const buf = Buffer.allocUnsafe(len);
      let read = 0;
      while (read < len) {
        const { bytesRead } = await fh.read(buf, read, len - read, readFrom + read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      const text = cursor.carry + buf.toString("utf8", 0, read);
      const parts = text.split("\n");
      const newCarry = parts.pop() ?? "";
      for (const line of parts) {
        const s = line.trim();
        if (s) ingestLine(cursor, s);
      }
      cursor.offset = cursor.offset + Buffer.byteLength(cursor.carry, "utf8") + read - Buffer.byteLength(newCarry, "utf8");
      cursor.carry = newCarry;
    }

    return { facts: cursorToFacts(filePath, cursor), cursor };
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}
