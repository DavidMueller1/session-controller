import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { launch } from "./open.js";

const exec = promisify(execFile);
const git = async (cwd: string, args: string[], timeout = 5_000) => (await exec("git", ["-C", cwd, ...args], { timeout })).stdout.trim();

/** a folder you can start Claude in: a repo checkout, a worktree, or a plain folder */
export interface Folder {
  path: string;
  /** the repo it belongs to (main checkout's folder name), null outside git */
  repo: string | null;
  /** the main checkout of that repo — where a new worktree is created from */
  repoRoot: string | null;
  branch: string | null;
  worktree: boolean;
  lastUsed: number;
}

interface GitInfo {
  top: string;
  repoRoot: string;
  branch: string | null;
}
const infoCache = new Map<string, { at: number; info: GitInfo | null }>();
const INFO_TTL_MS = 5 * 60_000;

async function gitInfo(dir: string): Promise<GitInfo | null> {
  const hit = infoCache.get(dir);
  if (hit && Date.now() - hit.at < INFO_TTL_MS) return hit.info;
  let info: GitInfo | null = null;
  try {
    const [top, commonAbs] = (await git(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"])).split("\n");
    const branch = (await git(top, ["branch", "--show-current"]).catch(() => "")) || null;
    info = { top, repoRoot: path.basename(commonAbs) === ".git" ? path.dirname(commonAbs) : top, branch };
  } catch {
    /* not a git folder */
  }
  infoCache.set(dir, { at: Date.now(), info });
  return info;
}

async function mapLimit<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]);
      }
    }),
  );
  return out;
}

/** every folder sessions ran in, folded to its checkout root, most recently used first */
export async function knownFolders(used: { project: string | null; lastActivityAt: number | null }[]): Promise<Folder[]> {
  const last = new Map<string, number>();
  for (const u of used) if (u.project) last.set(u.project, Math.max(last.get(u.project) ?? 0, u.lastActivityAt ?? 0));
  const dirs = [...last.keys()].filter((d) => fs.existsSync(d));
  const infos = await mapLimit(dirs, 8, gitInfo);
  const byPath = new Map<string, Folder>();
  const add = (f: Folder) => {
    const cur = byPath.get(f.path);
    if (!cur || cur.lastUsed < f.lastUsed) byPath.set(f.path, cur ? { ...f, lastUsed: Math.max(cur.lastUsed, f.lastUsed) } : f);
  };
  dirs.forEach((d, k) => {
    const info = infos[k];
    const lastUsed = last.get(d) ?? 0;
    if (!info) return add({ path: d, repo: null, repoRoot: null, branch: null, worktree: false, lastUsed });
    const repo = path.basename(info.repoRoot);
    add({ path: info.top, repo, repoRoot: info.repoRoot, branch: info.branch, worktree: info.top !== info.repoRoot, lastUsed });
  });
  // the main checkout of a repo you only used through worktrees: needed to branch off a new one
  for (const f of [...byPath.values()]) {
    if (f.worktree && f.repoRoot && !byPath.has(f.repoRoot) && fs.existsSync(f.repoRoot)) {
      const info = await gitInfo(f.repoRoot);
      add({ path: f.repoRoot, repo: f.repo, repoRoot: f.repoRoot, branch: info?.branch ?? null, worktree: false, lastUsed: 0 });
    }
  }
  return [...byPath.values()].sort((a, b) => b.lastUsed - a.lastUsed);
}

/** the native macOS folder picker; null when cancelled */
export async function pickFolder(start: string | null): Promise<string | null> {
  const from = start && fs.existsSync(start) ? ` default location (POSIX file ${JSON.stringify(start)})` : "";
  try {
    const { stdout } = await launch("osascript", ["-e", `activate`, "-e", `POSIX path of (choose folder with prompt "Start Claude in…"${from})`]);
    return stdout.trim().replace(/\/$/, "") || null;
  } catch {
    return null;
  }
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * A new worktree of the folder's repo, next to the existing ones:
 * <repo's parent>/.worktrees/<repo>/wt-MMDD-HHMMSS. An existing local branch is checked out,
 * a new one branches off the remote's default branch.
 */
export async function createWorktree(folder: string, wanted: string | null): Promise<string> {
  const info = await gitInfo(folder);
  if (!info) throw new Error("Not a git repository");
  const repoRoot = info.repoRoot;
  const d = new Date();
  const name = `wt-${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  // no branch given: it takes the worktree's name (rename it once the work has one)
  const branch = wanted || name;
  await git(repoRoot, ["check-ref-format", "--branch", branch]).catch(() => {
    throw new Error(`"${branch}" is not a valid branch name`);
  });
  const dir = path.join(path.dirname(repoRoot), ".worktrees", path.basename(repoRoot), name);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const exists = await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(
    () => true,
    () => false,
  );
  if (exists) {
    await git(repoRoot, ["worktree", "add", dir, branch], 60_000);
    return dir;
  }
  const head = await git(repoRoot, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => null);
  if (head) await git(repoRoot, ["fetch", "origin", head.replace(/^origin\//, "")], 30_000).catch(() => undefined);
  await git(repoRoot, ["worktree", "add", "--no-track", "-b", branch, dir, ...(head ? [head] : [])], 60_000);
  return dir;
}
