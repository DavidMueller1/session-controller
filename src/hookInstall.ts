import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Account, DEFAULT_ACCOUNT } from "./accounts.js";

/** absolute path to our hook script, resolved from THIS file so cwd doesn't matter */
export const SCRIPT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "hooks", "tc-state.sh");

const hookCmd = (arg: string): string => `bash "${SCRIPT}" ${arg}`;

/** the hook groups we own, one per event. `matcher` only where Claude Code expects it. */
const DESIRED: { event: string; arg: string; matcher?: string }[] = [
  { event: "UserPromptSubmit", arg: "working" },
  { event: "PreToolUse", arg: "working", matcher: "" },
  // after a tool finishes — flips an answered permission prompt back to working right away
  { event: "PostToolUse", arg: "working", matcher: "" },
  // a failed tool / an auto-mode denial: Claude carries on, same as a finished tool
  { event: "PostToolUseFailure", arg: "working", matcher: "" },
  { event: "PermissionDenied", arg: "working", matcher: "" },
  { event: "Stop", arg: "needs-input" },
  // the turn died from an API error (rate limit, overload, …) — no Stop fires, so without
  // this the strip would sit In-flight until the staleness cutoff
  { event: "StopFailure", arg: "needs-input" },
  { event: "Notification", arg: "needs-input" },
  { event: "PermissionRequest", arg: "needs-input" },
  // running subagents: a turn that ends while background subagents work is not "Needs you"
  { event: "SubagentStart", arg: "subagent-start" },
  { event: "SubagentStop", arg: "subagent-stop" },
  // a (re)started session replaces a leftover "ended" marker, e.g. after `claude --resume`
  { event: "SessionStart", arg: "started" },
  { event: "SessionEnd", arg: "clear" },
];

// A hung hook would otherwise hold Claude for the 10-min default; ours finishes in ~0.1s.
const HOOK_TIMEOUT_S = 5;

type HookEntry = { type: string; command: string; timeout?: number };
type HookGroup = { matcher?: string; hooks: HookEntry[] };
type Settings = { hooks?: Record<string, HookGroup[]> } & Record<string, unknown>;

const isOurs = (h: HookEntry): boolean => typeof h?.command === "string" && h.command.includes("tc-state.sh");

/** Merge our groups in, stripping any prior tc-state.sh entries (stale paths / dupes) but
 *  preserving every other hook — notably a user's terminal-notifier Notification hook. */
function mergeHooks(settings: Settings): { settings: Settings; touched: string[] } {
  const hooks = settings.hooks ?? {};
  const touched: string[] = [];
  for (const d of DESIRED) {
    const arr = Array.isArray(hooks[d.event]) ? hooks[d.event] : [];
    const cleaned = arr
      .map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h) => !isOurs(h)) }))
      .filter((g) => (g.hooks ?? []).length > 0);
    const group: HookGroup = { ...(d.matcher !== undefined ? { matcher: d.matcher } : {}), hooks: [{ type: "command", command: hookCmd(d.arg), timeout: HOOK_TIMEOUT_S }] };
    hooks[d.event] = [...cleaned, group];
    touched.push(d.event);
  }
  return { settings: { ...settings, hooks }, touched };
}

function readSettingsRaw(file: string): { settings: Settings; existed: boolean } | { error: string } {
  if (!fs.existsSync(file)) return { settings: {}, existed: false };
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    return { error: `cannot read ${file}: ${String(e)}` };
  }
  try {
    return { settings: JSON.parse(raw) as Settings, existed: true };
  } catch {
    return { error: `malformed JSON in ${file} — fix or move it aside, then re-run` };
  }
}

export const settingsOf = (a: Account): string => a.settingsFiles[0]; // <dir>/settings.json (the primary one)
export const nameOf = (a: Account): string => (a.id === DEFAULT_ACCOUNT ? "" : ` (${a.id})`);

/** wire our hooks into one account's settings.json; false if it couldn't be read */
export function install(a: Account, log: (line: string) => void = console.log, warn: (line: string) => void = console.error): boolean {
  const file = settingsOf(a);
  const read = readSettingsRaw(file);
  if ("error" in read) {
    warn(`  ✗ ${read.error}`);
    return false;
  }
  // back up an existing file before touching it
  if (read.existed) {
    const bak = `${file}.bak-tc-doctor-${Date.now()}`;
    fs.copyFileSync(file, bak);
    log(`  • backed up existing settings → ${bak}`);
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    log(`  • no settings file yet — creating ${file}`);
  }
  const { settings, touched } = mergeHooks(read.settings);
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  log(`  • wired hooks${nameOf(a)}: ${touched.join(", ")}`);
  return true;
}

