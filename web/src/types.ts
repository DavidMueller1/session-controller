export type SessionSource = "cli" | "desktop";

/** where an aircraft's live `state` came from (hook = best, inferred = slow fallback) */
export type StateSource = "hook" | "registry" | "inferred";

export interface PrInfo {
  number: number;
  state: "OPEN" | "MERGED" | "CLOSED";
  isDraft: boolean;
  reviewDecision: string | null;
  url: string;
  title: string | null;
}

/** one listening port attributed to a strip's folder, with a best-effort description */
export interface DevPort {
  port: number;
  pid: number;
  addr: string;
  proc: string;
  role: "app" | "api" | "hmr" | "storybook" | "unknown";
  label: string;
}

/** dev servers detected listening in this strip's folder (Phase 1: detection-only) */
export interface DevServerInfo {
  /** best-guess app port — drives the pill + its URL */
  port: number;
  pid: number;
  /** every listening port in the folder, best-guess first, each described */
  candidates: DevPort[];
  managed: boolean;
  repoKey: string;
  repoName: string;
  /** per-repo dev URL template with a {port} placeholder; null = default localhost */
  urlTemplate: string | null;
}

export type ActivityState =
  | "working"
  | "needs-input"
  | "idle"
  | "dormant"
  | "suspected-done"
  | "error"
  | "unknown";

export interface Aircraft {
  id: string;
  source: SessionSource;
  surfaces?: SessionSource[];
  path: string;
  project: string | null;
  branch: string | null;
  title: string | null;
  model: string | null;
  firstSeenAt: number | null;
  lastActivityAt: number | null;
  state: ActivityState;
  stateSource?: StateSource;
  stateSince?: number | null;
  lastEventSummary: string;
  /** Claude's latest words to you — its last text, or the question it asked */
  said?: { kind: "text" | "ask"; text: string } | null;
  /** set aside in the hangar: when, and until when (null: until it works again or by hand) */
  hangar?: { at: number; until: number | null } | null;
  /** archived in the Claude desktop app (its process may still run there) */
  desktopArchived?: boolean;
  /** its latest tool call, in a few words */
  doing?: string | null;
  linkedCliSessionId: string | null;
  note?: string | null;
  /** a park tag (QA, Review, …) on the note — a tag alone parks the strip too */
  noteTag?: ParkTag | null;
  landed?: boolean;
  /** when you landed it (epoch ms): the Landed lane shows the newest first */
  landedAt?: number | null;
  contextTokens?: number | null;
  contextPct?: number | null;
  /** API-equivalent cost of this flight (its own spend plus any compaction predecessors) */
  costUsd?: number | null;
  costTokens?: CostTokens | null;
  /** ran on a model with no price entry — `costUsd` is a lower bound */
  costUnpriced?: boolean;
  /** Claude account it runs under — "default" for ~/.claude, else the ~/.claude-<name> suffix */
  account?: string;
  pr?: PrInfo | null;
  approach?: boolean;
  devServer?: DevServerInfo | null;
  /** the repo's configured dev command (null = not set) — enables the Start button */
  devCommand?: string | null;
  /** a tower-managed dev server running for this strip's folder — enables Stop + logs */
  devManaged?: { pid: number; startedAt: number } | null;
  /** a tower-managed server that recently crashed — shows an "exited" affordance + logs */
  devExit?: { code: number | null; at: number } | null;
  /** install status for the strip's repo (null = not a git repo) — drives the Install button */
  devInstall?: { running: boolean; code: number | null; at: number } | null;
  offline?: boolean;
  /** started in (or moved into) Session Controller's own terminal */
  inApp?: boolean;
  /** that terminal still runs */
  appLive?: boolean;
  /** where the session runs or last ran: "app", "desktop", or a host kind ("iterm", "jetbrains", …) */
  host?: string | null;
  /** its process runs right now in a terminal other than ours */
  runsElsewhere?: boolean;
}

/** tokens behind a cost figure, split by how each kind is priced */
export interface CostTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** board-wide cost roll-up from the server's cost ledger */
export interface CostSummary {
  today: number;
  /** spend in the running calendar month */
  month: number;
  unpricedSessions: number;
  /** the one-off backfill over the full transcript history has finished */
  scanned: boolean;
}

/** a Settings row other views can link to (Help) — Settings scrolls to and highlights it */
export type SettingKey = "dormant" | "landedKeep" | "autoLand" | "reopenBranch" | "itermLayout" | "embeddedSessions" | "accounts" | "sections" | "parkTags" | "colours";

export type Lane = "inflight" | "mia" | "hangar" | "holding" | "parked" | "cold" | "landed";

/** the board's five rendered lanes, partitioned + sorted once and shared (App + FlightBoard) */
export interface LanePartition {
  inflight: Aircraft[];
  holding: Aircraft[];
  parked: Aircraft[];
  landed: Aircraft[];
  mia: Aircraft[];
  hangar: Aircraft[];
}

export interface AnthropicStatus {
  indicator: string;
  description: string;
  components: { name: string; status: string }[];
  incidents: { name: string; impact: string; status: string; url: string }[];
  url: string;
  updatedAt: string;
  fetchedAt: number;
}

export type HooksHealthStatus = "healthy" | "degraded" | "down";
export interface HooksHealth {
  status: HooksHealthStatus;
  settingsFound: boolean;
  installedEvents: string[];
  missingRequired: string[];
  freshWrites: number;
  lastWriteAt: number | null;
  activeSessions: number;
  activeCli: number;
  onFallback: number;
  detail: string;
  checkedAt: number;
}

/** the user's Claude plan as Claude Code reports it — see src/planUsage.ts */
export interface PlanUsage {
  /** false = no subscription: usage is billed per token */
  hasPlan: boolean;
  subscription: string | null;
  weekPct: number | null;
  weekResetsAt: number | null;
  weekSeverity: string | null;
  credits: { enabled: boolean; used: number; limit: number | null; currency: string } | null;
  asOf: number;
}

/** an iTerm layout from an earlier iTerm run that still has Claude sessions to reopen */
export interface ItermOffer {
  at: number;
  windows: number;
  tabs: number;
  claude: number;
}

export type WsMessage =
  | { type: "snapshot" | "update"; ts: number; aircraft: Aircraft[] }
  | { type: "plan"; ts: number; plan: PlanUsage | null; accounts?: Record<string, PlanUsage | null> }
  | { type: "status"; ts: number; status: AnthropicStatus | null }
  | { type: "health"; ts: number; health: HooksHealth | null }
  | { type: "cost"; ts: number; cost: CostSummary; accounts?: Record<string, CostSummary> }
  | { type: "layout"; ts: number; desktopLayoutChanged: boolean }
  | { type: "iterm"; ts: number; enabled: boolean; savedAt: number | null; offer: ItermOffer | null }
  | {
      type: "version";
      ts: number;
      current: { build: number | null; sha: string; pretty: string };
      updateAvailable: boolean;
      latest: { build: number | null; sha: string; pretty: string } | null;
    };

/** a reason a strip is parked, managed in Settings */
export interface ParkTag {
  id: string;
  name: string;
  color: string;
}
