import { ref } from "vue";

/** the "Run sessions in Session Controller" setting: reserves the board's right side for the dock */
export const dockEnabled = ref(true);
export async function loadDockSetting(): Promise<void> {
  try {
    const s = (await (await fetch("/api/settings")).json()) as { embeddedSessions?: boolean };
    dockEnabled.value = s.embeddedSessions !== false;
  } catch {
    /* keep the default */
  }
}

/** the session shown in the terminal dock next to the board (null = closed) */
export const termId = ref<string | null>(null);
/** the new-session setup takes the dock's place until a session starts (or it's cancelled) */
export const setupOpen = ref(false);

export const sessionUrl = (id: string) => `/s/${encodeURIComponent(id)}`;

/** "dock" on the full board; the menu-bar popover/overlay and the session page have no dock */
let mode: "dock" | "tab" | "page" = "dock";
export function setTermMode(m: typeof mode): void {
  mode = m;
}

export function showTerminal(id: string): void {
  if (mode === "dock" && dockEnabled.value) {
    termId.value = id;
    setupOpen.value = false;
  }
  else if (mode === "page") location.href = sessionUrl(id);
  else window.open(sessionUrl(id), "_blank");
}

async function post(url: string, body?: unknown): Promise<{ ok: boolean; id?: string; error?: string }> {
  try {
    const res = await fetch(url, { method: "POST", headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    return await res.json();
  } catch {
    return { ok: false, error: "Session Controller is not reachable" };
  }
}

/** continue a session in our own terminal; returns an error message, or null once it runs */
export async function resumeHere(id: string, show = true): Promise<string | null> {
  const r = await post(`/api/aircraft/${encodeURIComponent(id)}/resume-here`);
  if (!r.ok) return r.error ?? "Could not start the session";
  if (show) showTerminal(id);
  return null;
}

/** end a waiting session in its terminal (iTerm, …) and continue it here */
export async function moveHere(id: string, show = true): Promise<string | null> {
  const r = await post(`/api/aircraft/${encodeURIComponent(id)}/move-here`);
  if (!r.ok) return r.error ?? "Could not move the session";
  if (show) showTerminal(id);
  return null;
}

/** continue an app session in iTerm instead (its terminal here ends first) */
export async function openInIterm(id: string): Promise<string | null> {
  const r = await post(`/api/aircraft/${encodeURIComponent(id)}/open-in-iterm`);
  return r.ok ? null : (r.error ?? "Could not open it in iTerm");
}

export async function newSession(body: { cwd: string; name: string; account: string; worktree?: { branch: string } }): Promise<string | null> {
  const r = await post("/api/sessions", body);
  if (!r.ok || !r.id) return r.error ?? "Could not start the session";
  showTerminal(r.id);
  return null;
}
