<script setup lang="ts">
import { dockEnabled, showTerminal } from "../appTerm";
import { computed, onMounted, ref, watch } from "vue";
import { accountTag, devUrl } from "../format";
import { fetchLayout, savedWhen } from "../itermLayout";
import type { ParkTag, SettingKey } from "../types";
import { loadParkTags, parkTags, saveParkTags, tagColors } from "../parkTags";
import { THEME_DEFAULTS, THEME_GROUPS, resetTheme, setThemeColor, theme, themeOverrides } from "../theme";

interface Cfg {
  urlTemplate: string;
  command: string;
  install: string;
  env: string;
}
interface RepoRow extends Cfg {
  key: string;
  name: string;
}

const GLOBAL_KEY = "__global__";
/** per Claude account: whether its PLAN / API header sections show (tag = null for the default login) */
interface SectionPref {
  id: string;
  tag: string | null;
  plan: boolean;
  api: boolean;
}
const props = defineProps<{ flight: boolean; notifySupported: boolean; notifyEnabled: boolean; sections: SectionPref[]; version?: string; focus?: SettingKey | null }>();
const emit = defineEmits<{ close: []; toggleFlight: []; toggleNotify: []; toggleSection: [kind: "plan" | "api", id: string]; openLayout: [] }>();

// App controls (moved out of the native menu). These queue a command the menu-bar app runs
// on its ~1s poll; overlay state is read back so the toggle reflects reality.
const overlayShown = ref(false);
async function loadAppState() {
  try {
    const r = await fetch("/api/app/state");
    overlayShown.value = !!(await r.json()).overlayShown;
  } catch {
    /* no app polling (dev) — leave as-is */
  }
}
async function appCmd(cmd: string) {
  try {
    await fetch("/api/app/command", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cmd }) });
  } catch {
    /* ignore */
  }
}
function toggleOverlay() {
  overlayShown.value = !overlayShown.value; // optimistic; reconciled below
  appCmd("overlay-toggle");
  setTimeout(loadAppState, 1600);
}
// Server-side so it also lands strips while no board is open.
const AUTO_LAND: [AutoLand, string][] = [["off", "Never"], ["merged", "PR merged"], ["closed", "Session closed"]];
type AutoLand = "off" | "merged" | "closed";
const autoLand = ref<AutoLand | null>(null);
const DORMANT: [number, string][] = [[8, "8h"], [24, "1d"], [48, "2d"], [72, "3d"], [120, "5d"], [168, "1w"]];
const LANDED_KEEP = [10, 20, 50, 100];
const dormantHours = ref<number | null>(null);
const landedKeep = ref<number | null>(null);
const reopenBranch = ref(false);
const rememberLayout = ref(true);
const layoutSavedAt = ref<number | null>(null);
type ServerSettings = { autoLand?: AutoLand; dormantHours?: number; landedKeep?: number; reopenBranchParent?: boolean; rememberLayout?: boolean; embeddedSessions?: boolean };
function applySettings(d: ServerSettings) {
  autoLand.value = d.autoLand ?? null;
  reopenBranch.value = !!d.reopenBranchParent;
  rememberLayout.value = d.rememberLayout !== false;
  dockEnabled.value = d.embeddedSessions !== false;
  dormantHours.value = d.dormantHours ?? null;
  landedKeep.value = d.landedKeep ?? null;
}
async function loadSettings() {
  try {
    applySettings(await (await fetch("/api/settings")).json());
  } catch {
    /* leave as-is */
  }
}
async function putSettings(body: ServerSettings) {
  try {
    const r = await fetch("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    applySettings(await r.json());
  } catch {
    void loadSettings();
  }
}
function setAutoLand(mode: AutoLand) {
  autoLand.value = mode;
  void putSettings({ autoLand: mode });
}
function toggleReopenBranch() {
  reopenBranch.value = !reopenBranch.value;
  void putSettings({ reopenBranchParent: reopenBranch.value });
}
function toggleEmbedded() {
  dockEnabled.value = !dockEnabled.value;
  void putSettings({ embeddedSessions: dockEnabled.value });
}
function toggleRememberLayout() {
  rememberLayout.value = !rememberLayout.value;
  void putSettings({ rememberLayout: rememberLayout.value });
}
onMounted(async () => {
  layoutSavedAt.value = (await fetchLayout())?.at ?? null;
});

// Claude accounts: each ~/.claude[-<name>] login. Adding one or logging in opens Claude in the
// session dock, where its onboarding (or /login) takes the sign-in.
interface ClaudeAccount { id: string; dir: string; email: string | null; org: string | null; hooks: boolean }
const accounts = ref<ClaudeAccount[]>([]);
const newAccount = ref("");
const accountBusy = ref(false);
const accountError = ref<string | null>(null);
async function loadAccounts() {
  try {
    accounts.value = ((await (await fetch("/api/accounts")).json()) as { accounts: ClaudeAccount[] }).accounts;
  } catch {
    /* keep the list */
  }
}
onMounted(loadAccounts);
async function accountCall(url: string, body?: unknown) {
  accountBusy.value = true;
  accountError.value = null;
  try {
    const r = (await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) })).json()) as { ok: boolean; id?: string; error?: string };
    if (!r.ok || !r.id) accountError.value = r.error ?? "That didn't work";
    else {
      newAccount.value = "";
      showTerminal(r.id);
      emit("close");
    }
  } catch {
    accountError.value = "Session Controller is not reachable";
  }
  accountBusy.value = false;
}
const addAccount = () => newAccount.value.trim() && accountCall("/api/accounts", { name: newAccount.value.trim() });
const loginAccount = (id: string) => accountCall(`/api/accounts/${encodeURIComponent(id)}/login`);
function setDormant(h: number) {
  dormantHours.value = h;
  void putSettings({ dormantHours: h });
}
function setLandedKeep(n: number) {
  landedKeep.value = n;
  void putSettings({ landedKeep: n });
}
// "Check now" with real feedback: ask the server to fetch the branch → if there's an update,
// trigger it (the app applies + restarts, and the board auto-reloads); otherwise say so.
type UpdState = "idle" | "checking" | "uptodate" | "updating" | "failed";
const updState = ref<UpdState>("idle");
let updTimer: ReturnType<typeof setTimeout> | undefined;
const UPD: Record<UpdState, { label: string; icon: string }> = {
  idle: { label: "Check now", icon: "ti-refresh" },
  checking: { label: "Checking…", icon: "ti-loader-2 spin" },
  updating: { label: "Updating…", icon: "ti-loader-2 spin" },
  uptodate: { label: "Up to date", icon: "ti-check" },
  failed: { label: "Check failed", icon: "ti-alert-triangle" },
};
const upd = computed(() => UPD[updState.value]);
async function checkUpdate() {
  if (updState.value === "checking" || updState.value === "updating") return;
  clearTimeout(updTimer);
  updState.value = "checking";
  try {
    const r = await fetch("/api/check", { method: "POST" });
    const d = (await r.json()) as { available?: boolean };
    if (d.available) {
      updState.value = "updating";
      await fetch("/api/update", { method: "POST" }); // app applies + restarts → board auto-reloads
      // if the apply fails (rolls back, no reload), fall back to idle after a grace period
      updTimer = setTimeout(() => (updState.value = "idle"), 60_000);
    } else {
      updState.value = "uptodate";
      updTimer = setTimeout(() => (updState.value = "idle"), 3500);
    }
  } catch {
    updState.value = "failed";
    updTimer = setTimeout(() => (updState.value = "idle"), 4000);
  }
}
function restartServer() {
  if (confirm("Restart the Session Controller server? The dashboard will briefly disconnect and reload.")) {
    appCmd("restart");
    emit("close"); // close so the header's "reconnecting" state is visible
  }
}
function quitApp() {
  if (confirm("Quit Session Controller? The menu-bar app and its server will exit. Sessions running here that wait for you are closed and pick up again when you open them; ones still working finish in the background.")) appCmd("quit");
}
onMounted(loadAppState);
onMounted(loadSettings);

// park tags: edited as a copy, saved on every change (rename on Enter / blur)
const tagDraft = ref<ParkTag[]>([]);
const tagPalette = ref<string | null>(null);
const newTagName = ref("");
onMounted(async () => {
  await loadParkTags();
  tagDraft.value = parkTags.value.map((t) => ({ ...t }));
});
async function commitTags() {
  await saveParkTags(tagDraft.value.filter((t) => t.name.trim()));
  tagDraft.value = parkTags.value.map((t) => ({ ...t }));
}
function moveTag(i: number, d: number) {
  const j = i + d;
  if (j < 0 || j >= tagDraft.value.length) return;
  const l = tagDraft.value;
  [l[i], l[j]] = [l[j], l[i]];
  void commitTags();
}
function removeTag(i: number) {
  tagDraft.value.splice(i, 1);
  void commitTags();
}
function colorTag(t: ParkTag, c: string) {
  t.color = c;
  tagPalette.value = null;
  void commitTags();
}
async function addTag() {
  const name = newTagName.value.trim();
  if (!name) return;
  const used = new Set(tagDraft.value.map((t) => t.color));
  tagDraft.value.push({ id: "", name, color: tagColors.value.find((c) => !used.has(c)) ?? tagColors.value[0] ?? "#58a6ff" });
  newTagName.value = "";
  await commitTags();
}
// one section at a time; the last one you looked at opens again
type Tab = "general" | "sessions" | "tags" | "colours" | "accounts" | "dev" | "app";
const TAB_OF: Partial<Record<SettingKey, Tab>> = {
  dormant: "general",
  landedKeep: "general",
  autoLand: "general",
  reopenBranch: "sessions",
  embeddedSessions: "sessions",
  itermLayout: "sessions",
  parkTags: "tags",
  colours: "colours",
  accounts: "accounts",
  sections: "accounts",
};
const sectionOf = (id: string) => props.sections.find((x) => x.id === id) ?? null;
// what a repo sets differently from the global defaults, at a glance
function overrides(r: RepoRow): string {
  const set = [r.command.trim() && "start", r.install.trim() && "install", r.urlTemplate.trim() && "URL", r.env.trim() && "env"].filter(Boolean);
  return set.length ? `own ${set.join(", ")}` : "uses the defaults";
}
const tab = ref<Tab>((props.focus && TAB_OF[props.focus]) || ((localStorage.getItem("fc-settings-tab") as Tab | null) ?? "general"));
watch(tab, (t) => localStorage.setItem("fc-settings-tab", t));

// opened from a Help link: bring that row into view and pulse it once
const panelEl = ref<HTMLElement | null>(null);
onMounted(() => {
  if (!props.focus) return;
  const rows = [...(panelEl.value?.querySelectorAll<HTMLElement>(`[data-setting="${props.focus}"]`) ?? [])];
  if (!rows.length) return;
  // after the panel has laid out, so the scroll lands on the row
  requestAnimationFrame(() => {
    rows[0].scrollIntoView({ block: "center", behavior: "smooth" });
    for (const r of rows) r.classList.add("s-focus");
  });
});

const repos = ref<RepoRow[]>([]);
const globals = ref<Cfg>({ urlTemplate: "", command: "", install: "", env: "" });
const loading = ref(true);
const savedKey = ref<string | null>(null);
let savedTimer: ReturnType<typeof setTimeout> | undefined;

onMounted(async () => {
  try {
    const res = await fetch("/api/repos");
    const data = (await res.json()) as { global: Cfg; repos: RepoRow[] };
    globals.value = data.global;
    repos.value = data.repos;
  } catch {
    repos.value = [];
  } finally {
    loading.value = false;
  }
});

// preview the link a template produces, using :3000 as a stand-in port
const preview = (t: string) => devUrl(t, 3000);
// what a repo field falls back to when left blank: the global default, else the built-in
const ph = (field: keyof Cfg, fallback: string) => globals.value[field]?.trim() || fallback;

async function put(key: string, name: string | null, cfg: Cfg) {
  await fetch("/api/repos", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      key,
      name,
      urlTemplate: cfg.urlTemplate.trim(),
      command: cfg.command.trim(),
      install: cfg.install.trim(),
      env: cfg.env.trim(),
    }),
  });
  savedKey.value = key;
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => (savedKey.value = null), 1500);
}
const save = (r: RepoRow) => put(r.key, r.name, r);
const saveGlobal = () => put(GLOBAL_KEY, null, globals.value);
</script>

<template>
  <div class="s-overlay" @click.self="emit('close')">
    <div ref="panelEl" class="s-panel">
      <div class="s-h">
        <span><i class="ti ti-settings"></i> Settings</span>
        <button class="icon" aria-label="close" @click="emit('close')"><i class="ti ti-x"></i></button>
      </div>

      <div class="s-body">
        <nav class="s-nav" role="tablist" aria-label="Settings sections">
          <button role="tab" :aria-selected="tab === 'general'" :class="{ on: tab === 'general' }" @click="tab = 'general'"><i class="ti ti-adjustments"></i>General</button>
          <button role="tab" :aria-selected="tab === 'sessions'" :class="{ on: tab === 'sessions' }" @click="tab = 'sessions'"><i class="ti ti-terminal-2"></i>Sessions</button>
          <button role="tab" :aria-selected="tab === 'tags'" :class="{ on: tab === 'tags' }" @click="tab = 'tags'"><i class="ti ti-tag"></i>Park tags</button>
          <button role="tab" :aria-selected="tab === 'colours'" :class="{ on: tab === 'colours' }" @click="tab = 'colours'"><i class="ti ti-palette"></i>Colours</button>
          <button role="tab" :aria-selected="tab === 'accounts'" :class="{ on: tab === 'accounts' }" @click="tab = 'accounts'"><i class="ti ti-users"></i>Accounts</button>
          <button role="tab" :aria-selected="tab === 'dev'" :class="{ on: tab === 'dev' }" @click="tab = 'dev'"><i class="ti ti-server-2"></i>Dev servers</button>
          <button role="tab" :aria-selected="tab === 'app'" :class="{ on: tab === 'app' }" @click="tab = 'app'"><i class="ti ti-app-window"></i>App</button>
        </nav>
        <div class="s-main">
      <div v-show="tab === 'general'" class="s-prefs" role="tabpanel">
        <div class="s-pref">
          <span class="s-plabel">Board view</span>
          <div class="s-seg">
            <button :class="{ on: flight }" @click="flight || emit('toggleFlight')"><i class="ti ti-plane"></i> Board</button>
            <button :class="{ on: !flight }" @click="!flight || emit('toggleFlight')"><i class="ti ti-layout-list"></i> List</button>
          </div>
        </div>
        <div v-if="notifySupported" class="s-pref">
          <span class="s-plabel">Notify when a session needs you</span>
          <button class="s-toggle" :class="{ on: notifyEnabled }" @click="emit('toggleNotify')">
            <i class="ti" :class="notifyEnabled ? 'ti-bell' : 'ti-bell-off'"></i> {{ notifyEnabled ? "On" : "Off" }}
          </button>
        </div>
        <div class="s-pref" data-setting="dormant">
          <span class="s-plabel">Dormant after no activity for</span>
          <div class="s-seg">
            <button v-for="[h, label] in DORMANT" :key="h" :class="{ on: dormantHours === h }" @click="setDormant(h)">{{ label }}</button>
          </div>
        </div>
        <div class="s-pref" data-setting="landedKeep">
          <span class="s-plabel">Landed strips kept on the board</span>
          <div class="s-seg">
            <button v-for="n in LANDED_KEEP" :key="n" :class="{ on: landedKeep === n }" @click="setLandedKeep(n)">{{ n }}</button>
          </div>
        </div>
        <div class="s-pref" data-setting="autoLand">
          <span class="s-plabel">Auto-land when</span>
          <div class="s-seg">
            <button v-for="[mode, label] in AUTO_LAND" :key="mode" :class="{ on: autoLand === mode }" @click="setAutoLand(mode)">{{ label }}</button>
          </div>
        </div>
        <div class="s-pref">
          <span class="s-plabel">Overlay rail</span>
          <button class="s-toggle" :class="{ on: overlayShown }" @click="toggleOverlay">
            <i class="ti" :class="overlayShown ? 'ti-layout-sidebar-right' : 'ti-layout-sidebar-right-collapse'"></i> {{ overlayShown ? "On" : "Off" }}
          </button>
        </div>
      </div>
      <div v-show="tab === 'sessions'" class="s-prefs" role="tabpanel">
        <div class="s-pref" data-setting="reopenBranch">
          <span class="s-plabel">Reopen the original session after /branch</span>
          <button class="s-toggle" :class="{ on: reopenBranch }" @click="toggleReopenBranch">
            <i class="ti ti-git-fork"></i> {{ reopenBranch ? "On" : "Off" }}
          </button>
        </div>
        <div class="s-pref" data-setting="embeddedSessions">
          <span class="s-plabel">
            Run sessions in Session Controller
            <span class="s-sub">Keeps the right side for their terminal</span>
          </span>
          <button class="s-toggle" :class="{ on: dockEnabled }" @click="toggleEmbedded">
            <i class="ti ti-layout-sidebar-right"></i> {{ dockEnabled ? "On" : "Off" }}
          </button>
        </div>
        <div class="s-pref" data-setting="itermLayout">
          <span class="s-plabel">
            Remember the iTerm layout
            <span class="s-sub">
              <template v-if="layoutSavedAt">saved {{ savedWhen(layoutSavedAt) }} · </template>
              <button class="s-link-btn" @click="emit('openLayout')">Restore…</button>
            </span>
          </span>
          <button class="s-toggle" :class="{ on: rememberLayout }" @click="toggleRememberLayout">
            <i class="ti ti-app-window"></i> {{ rememberLayout ? "On" : "Off" }}
          </button>
        </div>
      </div>
      <div v-show="tab === 'tags'" class="s-prefs" role="tabpanel">
        <div class="s-pref s-accounts" data-setting="parkTags">
          <span class="s-plabel">
            Park tags
            <span class="s-sub">Reasons offered under the note field (QA, Review, …). Type #name in a note to use or add one.</span>
          </span>
        </div>
        <div v-for="(t, i) in tagDraft" :key="t.id || i" class="s-tag-row">
          <button class="s-swatch" :style="{ background: t.color }" :aria-label="`Colour of ${t.name}`" :aria-expanded="tagPalette === t.id" @click="tagPalette = tagPalette === t.id ? null : t.id"></button>
          <input v-model="t.name" class="s-tag-name" maxlength="24" :aria-label="`Name of tag ${i + 1}`" @keydown.enter="($event.target as HTMLInputElement).blur()" @change="commitTags" />
          <span class="s-tag-prev ptag-prev" :style="{ '--t': t.color }">{{ t.name || "…" }}</span>
          <span class="s-tag-acts">
            <button class="s-icon" :disabled="i === 0" aria-label="Move up" @click="moveTag(i, -1)"><i class="ti ti-chevron-up"></i></button>
            <button class="s-icon" :disabled="i === tagDraft.length - 1" aria-label="Move down" @click="moveTag(i, 1)"><i class="ti ti-chevron-down"></i></button>
            <button class="s-icon" :aria-label="`Delete ${t.name}`" title="Delete (notes keep their text)" @click="removeTag(i)"><i class="ti ti-trash"></i></button>
          </span>
          <div v-if="tagPalette === t.id" class="s-palette">
            <button v-for="c in tagColors" :key="c" class="s-swatch" :class="{ on: c === t.color }" :style="{ background: c }" :aria-label="`Use colour ${c}`" @click="colorTag(t, c)"></button>
          </div>
        </div>
        <form class="s-acct-add" @submit.prevent="addTag">
          <input v-model="newTagName" spellcheck="false" autocomplete="off" placeholder="new tag, e.g. QA" maxlength="24" aria-label="New tag name" />
          <button type="submit" class="s-toggle" :disabled="!newTagName.trim()"><i class="ti ti-tag"></i> Add tag</button>
        </form>
      </div>
      <div v-show="tab === 'colours'" class="s-prefs" role="tabpanel">
        <div class="s-pref s-accounts" data-setting="colours">
          <span class="s-plabel">
            Colours
            <span class="s-sub">Changes show right away, in every window.</span>
          </span>
          <button v-if="Object.keys(themeOverrides).length" class="s-toggle" @click="resetTheme"><i class="ti ti-restore"></i> Reset all</button>
        </div>
        <div class="s-colours">
          <div v-for="g in THEME_GROUPS" :key="g.title" class="s-cgroup">
            <span class="s-cgtitle">{{ g.title }}</span>
            <label v-for="c in g.keys" :key="c.k" class="s-crow">
              <input type="color" :value="theme[c.k]" :aria-label="`${g.title}: ${c.label}`" @input="setThemeColor(c.k, ($event.target as HTMLInputElement).value)" />
              <span class="s-clabel">{{ c.label }}</span>
              <button
                v-if="themeOverrides[c.k]"
                class="s-icon"
                :aria-label="`Reset ${c.label}`"
                :title="`Back to ${THEME_DEFAULTS[c.k]}`"
                @click.prevent="setThemeColor(c.k, null)"
              ><i class="ti ti-restore"></i></button>
            </label>
          </div>
        </div>
      </div>
      <div v-show="tab === 'accounts'" class="s-prefs" role="tabpanel">
        <div class="s-pref s-accounts" data-setting="accounts">
          <span class="s-plabel">
            Claude accounts
            <span class="s-sub">Each login keeps its own sessions, plan and settings</span>
          </span>
        </div>
        <div v-for="a in accounts" :key="a.id" class="s-acct-row">
          <span class="acct-chip s-acct-tag" :class="{ def: a.id === 'default' }"><i class="ti ti-user"></i>{{ (accountTag(a.id) ?? "default").toLowerCase() }}</span>
          <span class="s-acct-who" :title="a.dir">
            <template v-if="a.email">{{ a.email }}<span v-if="a.org" class="s-acct-org"> · {{ a.org }}</span></template>
            <span v-else class="s-acct-org">not logged in</span>
          </span>
          <span v-if="!a.hooks" class="s-acct-warn" title="Session Controller's hooks are missing in this account; logging in wires them">hooks missing</span>
          <span v-if="sectionOf(a.id)" class="s-acct-shows" data-setting="sections">
            <button class="s-mini" :class="{ on: sectionOf(a.id)!.plan }" :aria-pressed="sectionOf(a.id)!.plan" title="Show its plan usage in the header" @click="emit('toggleSection', 'plan', a.id)">Plan</button>
            <button class="s-mini" :class="{ on: sectionOf(a.id)!.api }" :aria-pressed="sectionOf(a.id)!.api" title="Show its API costs in the header" @click="emit('toggleSection', 'api', a.id)">API</button>
          </span>
          <button class="s-link-btn" :disabled="accountBusy" @click="loginAccount(a.id)">{{ a.email ? "Switch login…" : "Log in…" }}</button>
        </div>
        <form class="s-acct-add" @submit.prevent="addAccount">
          <input v-model="newAccount" class="mono" spellcheck="false" autocomplete="off" placeholder="new account name, e.g. privat" maxlength="32" aria-label="New account name" />
          <button type="submit" class="s-toggle" :disabled="accountBusy || !newAccount.trim()"><i class="ti ti-user-plus"></i> Add account</button>
        </form>
        <div v-if="accountError" class="s-acct-err">{{ accountError }}</div>
      </div>
      <div v-show="tab === 'dev'" class="s-dev" role="tabpanel">
      <p class="s-note">
        <b>Global defaults</b> apply to every repo; a per-repo value overrides just that field (blank inherits the
        global — shown as its placeholder). <b>Start</b>/<b>Install</b> run in the worktree via your login shell
        (nvm/PATH apply); install falls back to <code>pnpm install</code>. <b>Open URL</b> uses <code>{port}</code> for
        the detected port. <b>Env vars</b> (<code>KEY=value</code> per line) inject into start/install — a real
        <code>.env</code> in the worktree always wins.
      </p>

      <div v-if="loading" class="s-empty">loading…</div>
      <div v-else class="s-list">
        <!-- Global defaults -->
        <div class="s-row s-global">
          <div class="s-name"><i class="ti ti-world-cog"></i> Global defaults</div>
          <div class="s-fields">
            <label class="s-field">
              <span class="s-label">start command</span>
              <input v-model="globals.command" class="s-input" placeholder="pnpm dev" spellcheck="false" @keydown.enter="saveGlobal" @blur="saveGlobal" />
            </label>
            <label class="s-field">
              <span class="s-label">install command</span>
              <input v-model="globals.install" class="s-input" placeholder="pnpm install" spellcheck="false" @keydown.enter="saveGlobal" @blur="saveGlobal" />
            </label>
            <label class="s-field">
              <span class="s-label">open URL</span>
              <input v-model="globals.urlTemplate" class="s-input" placeholder="http://localhost:{port}" spellcheck="false" @keydown.enter="saveGlobal" @blur="saveGlobal" />
              <span class="s-preview">→ {{ preview(globals.urlTemplate) }}</span>
            </label>
            <label class="s-field">
              <span class="s-label">env vars</span>
              <textarea v-model="globals.env" class="s-input s-env" rows="2" placeholder="KEY=value" spellcheck="false" @blur="saveGlobal"></textarea>
            </label>
          </div>
          <span class="s-saved" :class="{ show: savedKey === GLOBAL_KEY }"><i class="ti ti-check"></i> saved</span>
        </div>

        <div class="s-sep">per repo</div>
        <div v-if="!repos.length" class="s-empty">no repos with strips yet</div>

        <details v-for="r in repos" :key="r.key" class="s-repo">
          <summary :title="r.key"><i class="ti ti-chevron-right s-chev"></i><span class="s-rname">{{ r.name }}</span><span class="s-rsum">{{ overrides(r) }}</span></summary>
          <div class="s-row">
          <div class="s-fields">
            <label class="s-field">
              <span class="s-label">start command</span>
              <input v-model="r.command" class="s-input" :placeholder="ph('command', 'pnpm dev')" spellcheck="false" @keydown.enter="save(r)" @blur="save(r)" />
            </label>
            <label class="s-field">
              <span class="s-label">install command</span>
              <input v-model="r.install" class="s-input" :placeholder="ph('install', 'pnpm install')" spellcheck="false" @keydown.enter="save(r)" @blur="save(r)" />
            </label>
            <label class="s-field">
              <span class="s-label">open URL</span>
              <input v-model="r.urlTemplate" class="s-input" :placeholder="ph('urlTemplate', 'http://localhost:{port}')" spellcheck="false" @keydown.enter="save(r)" @blur="save(r)" />
              <span class="s-preview">→ {{ preview(r.urlTemplate.trim() || globals.urlTemplate) }}</span>
            </label>
            <label class="s-field">
              <span class="s-label">env vars</span>
              <textarea v-model="r.env" class="s-input s-env" rows="2" :placeholder="ph('env', 'KEY=value')" spellcheck="false" @blur="save(r)"></textarea>
            </label>
          </div>
          <span class="s-saved" :class="{ show: savedKey === r.key }"><i class="ti ti-check"></i> saved</span>
        </div>
        </details>
      </div>
      </div>
      <div v-show="tab === 'app'" class="s-prefs" role="tabpanel">
        <div class="s-pref">
          <span class="s-plabel">Updates</span>
          <button
            class="s-btn"
            :class="{ 's-ok': updState === 'uptodate', 's-err': updState === 'failed' }"
            :disabled="updState === 'checking' || updState === 'updating'"
            @click="checkUpdate"
          >
            <i class="ti" :class="upd.icon"></i> {{ upd.label }}
          </button>
        </div>
        <div class="s-pref">
          <span class="s-plabel">Server</span>
          <button class="s-btn" @click="restartServer"><i class="ti ti-reload"></i> Restart</button>
        </div>
        <div class="s-pref">
          <span class="s-plabel">Application</span>
          <button class="s-btn s-danger" @click="quitApp"><i class="ti ti-power"></i> Quit</button>
        </div>
        <div v-if="version" class="s-pref">
          <span class="s-plabel">Version</span>
          <span class="s-ver">{{ version }}</span>
        </div>
      <a class="s-coffee" href="https://buymeacoffee.com/davidsaysthankyou" target="_blank" rel="noreferrer">
        <svg class="s-coffee-icon" viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="m20.216 6.415-.132-.666c-.119-.598-.388-1.163-1.001-1.379-.197-.069-.42-.098-.57-.241-.152-.143-.196-.366-.231-.572-.065-.378-.125-.756-.192-1.133-.057-.325-.102-.69-.25-.987-.195-.4-.597-.634-.996-.788a5.723 5.723 0 0 0-.626-.194c-1-.263-2.05-.36-3.077-.416a25.834 25.834 0 0 0-3.7.062c-.915.083-1.88.184-2.75.5-.318.116-.646.256-.888.501-.297.302-.393.77-.177 1.146.154.267.415.456.692.58.36.162.737.284 1.123.366 1.075.238 2.189.331 3.287.37 1.218.05 2.437.01 3.65-.118.299-.033.598-.073.896-.119.352-.054.578-.513.474-.834-.124-.383-.457-.531-.834-.473-.466.074-.96.108-1.382.146-1.177.08-2.358.082-3.536.006a22.228 22.228 0 0 1-1.157-.107c-.086-.01-.18-.025-.258-.036-.243-.036-.484-.08-.724-.13-.111-.027-.111-.185 0-.212h.005c.277-.06.557-.108.838-.147h.002c.131-.009.263-.032.394-.048a25.076 25.076 0 0 1 3.426-.12c.674.019 1.347.067 2.017.144l.228.031c.267.04.533.088.798.145.392.085.895.113 1.07.542.055.137.08.288.111.431l.319 1.484a.237.237 0 0 1-.199.284h-.003c-.037.006-.075.01-.112.015a36.704 36.704 0 0 1-4.743.295 37.059 37.059 0 0 1-4.699-.304c-.14-.017-.293-.042-.417-.06-.326-.048-.649-.108-.973-.161-.393-.065-.768-.032-1.123.161-.29.16-.527.404-.675.701-.154.316-.199.66-.267 1-.069.34-.176.707-.135 1.056.087.753.613 1.365 1.37 1.502a39.69 39.69 0 0 0 11.343.376.483.483 0 0 1 .535.53l-.071.697-1.018 9.907c-.041.41-.047.832-.125 1.237-.122.637-.553 1.028-1.182 1.171-.577.131-1.165.2-1.756.205-.656.004-1.31-.025-1.966-.022-.699.004-1.556-.06-2.095-.58-.475-.458-.54-1.174-.605-1.793l-.731-7.013-.322-3.094c-.037-.351-.286-.695-.678-.678-.336.015-.718.3-.678.679l.228 2.185.949 9.112c.147 1.344 1.174 2.068 2.446 2.272.742.12 1.503.144 2.257.156.966.016 1.942.053 2.892-.122 1.408-.258 2.465-1.198 2.616-2.657.34-3.332.683-6.663 1.024-9.995l.215-2.087a.484.484 0 0 1 .39-.426c.402-.078.787-.212 1.074-.518.455-.488.546-1.124.385-1.766zm-1.478.772c-.145.137-.363.201-.578.233-2.416.359-4.866.54-7.308.46-1.748-.06-3.477-.254-5.207-.498-.17-.024-.353-.055-.47-.18-.22-.236-.111-.71-.054-.995.052-.26.152-.609.463-.646.484-.057 1.046.148 1.526.22.577.088 1.156.159 1.737.212 2.48.226 5.002.19 7.472-.14.45-.06.899-.13 1.345-.21.399-.072.84-.206 1.08.206.166.281.188.657.162.974a.544.544 0 0 1-.169.364zm-6.159 3.9c-.862.37-1.84.788-3.109.788a5.884 5.884 0 0 1-1.569-.217l.877 9.004c.065.78.717 1.38 1.5 1.38 0 0 1.243.065 1.658.065.447 0 1.786-.065 1.786-.065.783 0 1.434-.6 1.499-1.38l.94-9.95a3.996 3.996 0 0 0-1.322-.238c-.826 0-1.491.284-2.26.613z"/></svg>
        Session Controller saving you time? Buy me a coffee
      </a>
      </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* a row opened from a Help link blinks three times, like a strip asking for you */
.s-focus { animation: s-focus 0.6s ease-in-out 3; border-radius: 6px; margin: -4px -8px; padding: 4px 8px; }
@keyframes s-focus {
  0%, 100% { background: transparent; box-shadow: none; }
  50% { background: rgba(88, 166, 255, 0.18); box-shadow: inset 0 0 0 1px rgba(88, 166, 255, 0.7); }
}
.s-acct { margin-left: 7px; vertical-align: 1px; }
.s-overlay { position: fixed; inset: 0; z-index: 60; background: rgba(6, 9, 13, 0.66); display: flex; align-items: center; justify-content: center; padding: 32px; }
.s-panel { width: min(860px, 94vw); height: min(680px, 86vh); display: flex; flex-direction: column; background: var(--panel); border: 0.5px solid var(--border); border-radius: 12px; box-shadow: 0 18px 60px rgba(0, 0, 0, 0.5); overflow: hidden; }
.s-h { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 12px 14px; border-bottom: 0.5px solid var(--border-soft); font-size: 13px; font-weight: 500; color: var(--text); }
.s-h .icon { all: unset; cursor: pointer; display: inline-flex; padding: 4px; border-radius: 6px; color: var(--text-faint); font-size: 15px; }
.s-h .icon:hover { background: rgba(255, 255, 255, 0.08); color: var(--text-dim); }
.s-note { flex: none; margin: 0; padding: 10px 14px; font-size: 12px; line-height: 1.5; color: var(--text-dim); border-bottom: 0.5px solid var(--border-soft); }
.s-note code { font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace; font-size: 11px; background: var(--chip); border-radius: 4px; padding: 1px 4px; color: var(--text); }
.s-empty { padding: 20px 14px; font-size: 12px; color: var(--text-faint); }
.s-body { flex: 1; min-height: 0; display: flex; }
.s-nav { flex: none; width: 168px; display: flex; flex-direction: column; gap: 2px; padding: 10px 8px; border-right: 0.5px solid var(--border-soft); overflow-y: auto; }
.s-nav button { all: unset; cursor: pointer; display: flex; align-items: center; gap: 9px; padding: 7px 10px; border-radius: 7px; font-size: 12.5px; color: var(--text-dim); }
.s-nav button .ti { font-size: 15px; color: var(--text-faint); }
.s-nav button:hover { background: rgba(255, 255, 255, 0.04); color: var(--text); }
.s-nav button.on { background: rgba(255, 255, 255, 0.07); color: var(--text-hi); }
.s-nav button.on .ti { color: var(--text-dim); }
.s-nav button:focus-visible { outline: 2px solid var(--blue); outline-offset: -2px; }
.s-main { flex: 1; min-width: 0; overflow-y: auto; }
.s-main > .s-prefs { border-bottom: none; padding: 16px 18px; gap: 14px; }
.s-dev { padding: 4px 4px 12px; }
.s-acct-shows { display: inline-flex; gap: 4px; }
.s-mini { all: unset; cursor: pointer; font-size: 11px; padding: 2px 8px; border-radius: 6px; border: 0.5px solid var(--border); color: var(--text-faint); }
.s-mini.on { color: var(--amber); border-color: color-mix(in srgb, var(--amber) 50%, transparent); background: color-mix(in srgb, var(--amber) 8%, transparent); }
.s-mini:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
.s-repo { border-radius: 8px; margin: 0 8px; }
.s-repo summary { list-style: none; cursor: pointer; display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 8px; font-size: 12.5px; color: var(--text); }
.s-repo summary::-webkit-details-marker { display: none; }
.s-repo summary:hover { background: rgba(255, 255, 255, 0.03); }
.s-repo summary:focus-visible { outline: 2px solid var(--blue); outline-offset: -2px; }
.s-repo[open] { background: rgba(255, 255, 255, 0.02); }
.s-repo[open] .s-chev { transform: rotate(90deg); }
.s-chev { font-size: 13px; color: var(--text-faint); transition: transform 0.15s ease; }
.s-rsum { margin-left: auto; font-size: 11px; color: var(--text-faint); }
.s-repo .s-row { grid-template-columns: 1fr auto; padding: 0 10px 12px 31px; }
.s-repo .s-row:hover { background: none; }
.s-list { padding: 6px; }
.s-row { display: grid; grid-template-columns: 160px 1fr auto; align-items: start; gap: 12px; padding: 10px 8px; border-radius: 8px; }
.s-row:hover { background: rgba(255, 255, 255, 0.02); }
.s-global { background: rgba(88, 166, 255, 0.05); border: 0.5px solid var(--border-soft); }
.s-name { font-size: 12px; font-weight: 500; color: var(--text-hi); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; padding-top: 4px; display: inline-flex; align-items: center; gap: 5px; }
.s-name i { color: var(--text-faint); }
.s-sep { font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--text-faint); padding: 12px 8px 4px; }

/* Preferences (board view + notifications), moved out of the header */
.s-prefs { flex: none; display: flex; flex-direction: column; gap: 10px; padding: 12px 14px; border-bottom: 0.5px solid var(--border-soft); }
.s-coffee { display: flex; width: fit-content; align-items: center; gap: 7px; margin: 20px auto 16px; padding: 7px 14px; border-radius: 8px; border: 0.5px solid var(--border); color: var(--text-dim); font-size: 12px; text-decoration: none; }
.s-coffee:hover { color: #ffdd00; border-color: rgba(255, 221, 0, 0.4); background: rgba(255, 221, 0, 0.08); }
.s-coffee-icon { display: block; flex: none; }
.s-pref { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.s-acct-row { display: flex; align-items: center; gap: 10px; padding: 2px 0 2px 2px; font-size: 12px; }
.s-acct-tag { flex: none; min-width: 72px; }
.s-acct-who { flex: 1; min-width: 0; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.s-acct-org { color: var(--text-faint); }
.s-acct-warn { flex: none; font-size: 11px; color: var(--amber); }
.s-acct-add { display: flex; gap: 8px; align-items: center; }
.s-acct-add input { flex: 1; min-width: 0; padding: 5px 8px; border-radius: 7px; border: 0.5px solid var(--border); background: var(--bg); color: var(--text); font-size: 12px; }
.s-acct-add input:focus { outline: none; border-color: var(--blue); }
.s-acct-err { font-size: 11.5px; color: var(--red); }
.s-plabel { font-size: 12.5px; color: var(--text); }
.s-colours { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px 16px; padding: 2px 0 4px 2px; }
.s-cgroup { display: flex; flex-direction: column; gap: 3px; }
.s-cgtitle { font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--text-faint); margin-bottom: 2px; }
.s-crow { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text-dim); cursor: pointer; min-height: 26px; }
.s-crow input[type="color"] { width: 22px; height: 22px; padding: 0; border: 0.5px solid var(--border); border-radius: 6px; background: none; cursor: pointer; flex: none; }
.s-crow input[type="color"]::-webkit-color-swatch-wrapper { padding: 0; }
.s-crow input[type="color"]::-webkit-color-swatch { border: none; border-radius: 5px; }
.s-crow input[type="color"]:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
.s-clabel { flex: 1; min-width: 0; }
.s-tag-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 1px 0 1px 2px; }
.s-tag-name { width: 130px; padding: 4px 7px; border-radius: 6px; border: 0.5px solid var(--border); background: var(--bg); color: var(--text); font-size: 12px; }
.s-tag-name:focus { outline: none; border-color: var(--blue); }
.ptag-prev { font-size: 10px; line-height: 15px; padding: 0 5px; border-radius: 5px; color: var(--t); background: color-mix(in srgb, var(--t) 16%, transparent); font-weight: 600; }
.s-tag-acts { margin-left: auto; display: inline-flex; gap: 2px; }
.s-icon { all: unset; cursor: pointer; width: 24px; height: 24px; display: inline-flex; align-items: center; justify-content: center; border-radius: 6px; color: var(--text-faint); }
.s-icon:hover:not(:disabled) { background: rgba(255, 255, 255, 0.06); color: var(--text-dim); }
.s-icon:disabled { opacity: 0.3; cursor: default; }
.s-swatch { all: unset; cursor: pointer; width: 16px; height: 16px; border-radius: 5px; flex: none; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.12); }
.s-swatch.on { box-shadow: 0 0 0 2px var(--panel), 0 0 0 3.5px currentColor; color: var(--text-hi); }
.s-swatch:focus-visible, .s-icon:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
.s-palette { flex-basis: 100%; display: flex; gap: 7px; padding: 4px 0 4px 26px; }
.s-sub { display: block; margin-top: 2px; font-size: 11px; color: var(--text-faint); }
.s-link-btn { all: unset; cursor: pointer; color: var(--blue); }
.s-link-btn:hover { text-decoration: underline; }
.s-seg { display: inline-flex; border: 0.5px solid var(--border); border-radius: 8px; overflow: hidden; }
.s-seg button { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; font-size: 12px; padding: 5px 11px; color: var(--text-faint); }
.s-seg button:hover { color: var(--text-dim); }
.s-seg button.on { background: var(--chip); color: var(--text-hi); }
.s-toggle { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; font-size: 12px; padding: 5px 11px; border: 0.5px solid var(--border); border-radius: 8px; color: var(--text-faint); }
.s-toggle:hover { color: var(--text-dim); }
.s-toggle.on { color: var(--amber); border-color: color-mix(in srgb, var(--amber) 40%, transparent); }
.s-btn { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; font-size: 12px; padding: 5px 11px; border: 0.5px solid var(--border); border-radius: 8px; color: var(--text-dim); }
.s-btn:hover { color: var(--text-hi); border-color: var(--gray); }
.s-btn.s-danger:hover { color: var(--red); border-color: color-mix(in srgb, var(--red) 45%, transparent); }
.s-btn.s-ok { color: var(--green); border-color: color-mix(in srgb, var(--green) 40%, transparent); }
.s-btn.s-err { color: var(--red); border-color: color-mix(in srgb, var(--red) 40%, transparent); }
.s-btn:disabled { cursor: default; opacity: 0.85; }
.s-btn .spin { animation: s-spin 0.8s linear infinite; }
@keyframes s-spin { to { transform: rotate(360deg); } }
.s-ver { font-size: 11px; color: var(--text-faint); font-family: ui-monospace, "SF Mono", Menlo, monospace; }
.s-fields { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.s-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.s-label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-faint); }
.s-input { font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace; font-size: 12px; width: 100%; }
.s-env { resize: vertical; min-height: 40px; line-height: 1.4; }
.s-preview { font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace; font-size: 10px; color: var(--text-faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.s-saved { font-size: 11px; color: var(--green); opacity: 0; transition: opacity 0.15s; white-space: nowrap; display: inline-flex; align-items: center; gap: 3px; padding-top: 4px; }
.s-saved.show { opacity: 1; }
@media (max-width: 640px) { .s-row { grid-template-columns: 1fr; gap: 6px; } }
</style>
