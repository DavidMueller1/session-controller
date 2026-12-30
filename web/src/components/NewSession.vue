<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { accountTag, formatAge } from "../format";
import { newSession } from "../appTerm";

interface Folder {
  path: string;
  repo: string | null;
  repoRoot: string | null;
  branch: string | null;
  worktree: boolean;
  lastUsed: number;
}

const props = defineProps<{ accounts: string[] }>();
const emit = defineEmits<{ close: [] }>();

const folders = ref<Folder[]>([]);
const home = ref("");
const loading = ref(true);
const query = ref("");
const hi = ref(0);
const selected = ref<Folder | null>(null);
const mode = ref<"here" | "worktree">("here");
const branch = ref("");
const name = ref("");
const account = ref(props.accounts[0] ?? "default");
const busy = ref(false);
const picking = ref(false);
const error = ref<string | null>(null);
const searchEl = ref<HTMLInputElement | null>(null);
const listEl = ref<HTMLElement | null>(null);
const branchEl = ref<HTMLInputElement | null>(null);

onMounted(async () => {
  searchEl.value?.focus();
  try {
    const r = (await (await fetch("/api/folders")).json()) as { home: string; folders: Folder[]; refreshing?: boolean };
    folders.value = r.folders;
    home.value = r.home;
    loading.value = false;
    // the list came from the last scan: pick up folders that are new since, without a jump
    if (r.refreshing) {
      const fresh = (await (await fetch("/api/folders?fresh=1")).json()) as { folders: Folder[] };
      folders.value = fresh.folders;
    }
  } catch {
    if (!folders.value.length) error.value = "Could not load your folders";
  }
  loading.value = false;
});

const short = (p: string) => (home.value && p.startsWith(home.value) ? "~" + p.slice(home.value.length) : p);
const label = (f: Folder) => f.repo ?? f.path.split("/").pop() ?? f.path;

// every word must match (as a substring, or failing that as a subsequence); substrings and recent use rank first
function score(f: Folder, words: string[]): number {
  const hay = `${label(f)} ${f.branch ?? ""} ${short(f.path)}`.toLowerCase();
  let s = 0;
  for (const w of words) {
    if (hay.includes(w)) s += label(f).toLowerCase().startsWith(w) ? 3 : 2;
    else {
      let i = 0;
      for (const ch of hay) if (ch === w[i]) i++;
      if (i < w.length) return -1;
      s += 1;
    }
  }
  return s;
}

const shown = computed(() => {
  const words = query.value.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return folders.value;
  return folders.value
    .map((f) => ({ f, s: score(f, words) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s || b.f.lastUsed - a.f.lastUsed)
    .map((x) => x.f);
});
watch(query, () => (hi.value = 0));

function move(d: number) {
  if (!shown.value.length) return;
  hi.value = (hi.value + d + shown.value.length) % shown.value.length;
  nextTick(() => listEl.value?.querySelector(".ns-item.hi")?.scrollIntoView({ block: "nearest" }));
}

// the branch prefix this repo's branches usually carry (e.g. "david/")
const branchPrefix = computed(() => {
  const f = selected.value;
  if (!f) return "";
  const counts = new Map<string, number>();
  for (const o of folders.value) {
    const m = o.repoRoot === f.repoRoot ? o.branch?.match(/^(.+\/)/) : null;
    if (m) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
});

function choose(f: Folder) {
  selected.value = f;
  error.value = null;
  // a repo's main checkout gets a fresh worktree by default; an existing worktree is continued in
  mode.value = f.repoRoot && !f.worktree ? "worktree" : "here";
}

function setMode(m: "here" | "worktree") {
  mode.value = m;
  if (m === "worktree") nextTick(() => branchEl.value?.focus());
}

function onSearchEnter() {
  const f = shown.value[hi.value];
  if (!f) return;
  choose(f);
  void submit();
}

async function browse() {
  picking.value = true;
  try {
    const r = (await (
      await fetch("/api/folders/pick", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ start: selected.value?.path ?? null }) })
    ).json()) as { path: string | null };
    if (r.path) {
      const known = folders.value.find((f) => f.path === r.path);
      choose(known ?? { path: r.path, repo: null, repoRoot: null, branch: null, worktree: false, lastUsed: 0 });
    }
  } finally {
    picking.value = false;
  }
}

const canStart = computed(() => !!selected.value);

async function submit() {
  if (!selected.value || busy.value || !canStart.value) return;
  busy.value = true;
  error.value = await newSession({
    cwd: selected.value.path,
    name: name.value.trim(),
    account: account.value,
    worktree: mode.value === "worktree" ? { branch: branch.value.trim() } : undefined,
  });
  busy.value = false;
  if (!error.value) emit("close");
}
</script>

<template>
  <form class="ns-panel" @submit.prevent="submit" @keydown.esc="emit('close')">
      <div class="ns-h">
        <span><i class="ti ti-plus"></i> New session</span>
        <button type="button" class="icon" aria-label="close" @click="emit('close')"><i class="ti ti-x"></i></button>
      </div>

      <div class="ns-search">
        <i class="ti ti-search"></i>
        <input
          ref="searchEl"
          v-model="query"
          spellcheck="false"
          autocomplete="off"
          placeholder="Search repos, branches, folders…"
          @keydown.down.prevent="move(1)"
          @keydown.up.prevent="move(-1)"
          @keydown.enter.prevent="onSearchEnter"
        />
        <button type="button" class="ns-browse" :disabled="picking" @click="browse"><i class="ti ti-folder-open"></i>{{ picking ? "Choosing…" : "Browse…" }}</button>
      </div>

      <div ref="listEl" class="ns-list">
        <div v-if="loading" class="ns-empty">Looking through your folders…</div>
        <div v-else-if="!shown.length" class="ns-empty">Nothing matches. Use Browse… to pick any folder.</div>
        <button
          v-for="(f, i) in shown"
          :key="f.path"
          type="button"
          class="ns-item"
          :class="{ hi: i === hi, sel: selected?.path === f.path }"
          @mouseenter="hi = i"
          @click="choose(f)"
          @dblclick="choose(f), submit()"
        >
          <i class="ti ns-ic" :class="f.worktree ? 'ti-git-fork' : f.repo ? 'ti-git-branch' : 'ti-folder'"></i>
          <span class="ns-main">
            <span class="ns-l1">
              <span class="ns-repo">{{ label(f) }}</span>
              <span v-if="f.branch" class="ns-branch mono">{{ f.branch }}</span>
              <span v-if="f.worktree" class="ns-tag">worktree</span>
            </span>
            <span class="ns-path mono">{{ short(f.path) }}</span>
          </span>
          <span class="ns-when">{{ f.lastUsed ? formatAge(Date.now() - f.lastUsed) : "" }}</span>
        </button>
      </div>

      <template v-if="selected">
        <div class="ns-chosen">
          <span class="ns-k">Start in</span>
          <span class="ns-seg">
            <button type="button" :class="{ on: mode === 'here' }" @click="setMode('here')"><i class="ti ti-folder"></i> {{ label(selected) }}<span v-if="selected.branch" class="ns-dim"> · {{ selected.branch }}</span></button>
            <button v-if="selected.repoRoot" type="button" :class="{ on: mode === 'worktree' }" @click="setMode('worktree')"><i class="ti ti-git-fork"></i> New worktree</button>
          </span>
        </div>
        <label v-if="mode === 'worktree'" class="ns-row">
          <span class="ns-k">Branch</span>
          <input ref="branchEl" v-model="branch" class="mono" spellcheck="false" autocomplete="off" :placeholder="`optional, e.g. ${branchPrefix || 'feature/'}KLK-1234-… (empty: wt-MMDD-HHMMSS)`" />
        </label>
        <div v-if="mode === 'worktree'" class="ns-hint">
          A new worktree in <span class="mono">{{ short(selected.repoRoot!.replace(/\/[^/]+$/, "")) }}/.worktrees/{{ selected.repo }}/wt-…</span>, branched off the remote's default branch. An existing branch is checked out instead.
        </div>
      </template>

      <label class="ns-row">
        <span class="ns-k">Callsign</span>
        <input v-model="name" spellcheck="false" autocomplete="off" placeholder="optional" maxlength="80" />
      </label>
      <label v-if="accounts.length > 1" class="ns-row">
        <span class="ns-k">Account</span>
        <select v-model="account">
          <option v-for="id in accounts" :key="id" :value="id">{{ accountTag(id) || id }}</option>
        </select>
      </label>
      <div class="ns-foot">
        <span v-if="error" class="ns-err">{{ error }}</span>
        <button type="submit" class="ns-go" :disabled="busy || !canStart">{{ busy ? (mode === "worktree" ? "Creating worktree…" : "Starting…") : "Start" }}</button>
      </div>
  </form>
</template>

<style scoped>
.ns-panel { min-height: 0; min-width: 0; display: flex; flex-direction: column; gap: 10px; padding-bottom: 14px; background: var(--panel); border: 0.5px solid var(--border); border-radius: 10px; overflow: hidden; }
.ns-h { flex: none; display: flex; align-items: center; justify-content: space-between; padding: 12px 14px; border-bottom: 0.5px solid var(--border-soft); font-size: 13px; font-weight: 500; }
.ns-h .icon { all: unset; cursor: pointer; display: inline-flex; padding: 4px; border-radius: 6px; color: var(--text-faint); font-size: 15px; }
.ns-h .icon:hover { background: rgba(255, 255, 255, 0.08); color: var(--text-dim); }

.ns-search { flex: none; display: flex; align-items: center; gap: 8px; margin: 0 14px; padding: 0 4px 0 10px; border-radius: 8px; border: 0.5px solid var(--border); background: var(--bg); }
.ns-search:focus-within { border-color: var(--blue); }
.ns-search > i { color: var(--text-faint); font-size: 14px; }
.ns-search input { flex: 1; min-width: 0; padding: 9px 0; border: none; background: none; color: var(--text); font-size: 13px; outline: none; }
.ns-browse { display: inline-flex; align-items: center; gap: 5px; padding: 4px 9px; border-radius: 6px; border: 0.5px solid var(--border); background: var(--chip); color: var(--text-dim); font-size: 12px; cursor: pointer; white-space: nowrap; }
.ns-browse:hover { color: var(--text); border-color: var(--gray); }

.ns-list { flex: 1 1 auto; min-height: 80px; overflow-y: auto; margin: 0 14px; display: flex; flex-direction: column; gap: 2px; }
.ns-empty { padding: 14px 6px; font-size: 12px; color: var(--text-faint); }
.ns-item { all: unset; display: flex; align-items: center; gap: 10px; padding: 7px 9px; border-radius: 7px; cursor: pointer; border: 0.5px solid transparent; }
.ns-item.hi { background: rgba(255, 255, 255, 0.045); }
.ns-item.sel { border-color: var(--blue); background: rgba(88, 166, 255, 0.08); }
.ns-ic { flex: none; font-size: 15px; color: var(--text-faint); }
.ns-item.sel .ns-ic { color: var(--blue); }
.ns-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.ns-l1 { display: flex; align-items: center; gap: 7px; min-width: 0; }
.ns-repo { font-size: 13px; font-weight: 500; color: var(--text-hi); white-space: nowrap; }
.ns-branch { font-size: 11px; color: var(--green); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.ns-tag { flex: none; font-size: 10px; padding: 0 5px; border-radius: 4px; background: var(--chip); color: var(--text-faint); }
.ns-path { font-size: 11px; color: var(--text-faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ns-when { flex: none; font-size: 11px; color: var(--text-faint); }

.ns-chosen { display: flex; align-items: center; gap: 10px; padding: 2px 14px 0; }
.ns-seg { flex: 1; min-width: 0; display: flex; gap: 6px; }
.ns-seg button { display: inline-flex; align-items: center; gap: 5px; min-width: 0; padding: 5px 10px; border-radius: 6px; border: 0.5px solid var(--border); background: none; color: var(--text-dim); font-size: 12px; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ns-seg button.on { border-color: var(--blue); color: var(--text-hi); background: rgba(88, 166, 255, 0.08); }
.ns-dim { color: var(--text-faint); }
.ns-hint { padding: 0 14px 0 94px; font-size: 11px; color: var(--text-faint); line-height: 1.5; }

.ns-row { display: flex; align-items: center; gap: 10px; padding: 0 14px; }
.ns-k { flex: none; width: 70px; font-size: 12px; color: var(--text-dim); }
.ns-row input, .ns-row select { flex: 1; min-width: 0; padding: 6px 8px; border-radius: 6px; border: 0.5px solid var(--border); background: var(--bg); color: var(--text); font-size: 12.5px; }
.ns-row input:focus, .ns-row select:focus { outline: none; border-color: var(--blue); }
.ns-foot { display: flex; align-items: center; justify-content: flex-end; gap: 10px; padding: 4px 14px 0; }
.ns-err { flex: 1; font-size: 12px; color: var(--red); }
.ns-go { padding: 6px 16px; border-radius: 6px; border: 0.5px solid var(--green); background: none; color: var(--green); font-size: 12.5px; cursor: pointer; }
.ns-go:disabled { opacity: 0.5; cursor: default; }
</style>
