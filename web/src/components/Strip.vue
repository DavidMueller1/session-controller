<script setup lang="ts">
import { computed, ref, nextTick, onBeforeUnmount } from "vue";
import type { Aircraft } from "../types";
import { STATE, landedColor, parkedColor, hangarColor, hangarUntil, hangarPresets, hostMeta, accountTag, isParked, isFlashing, isMia, formatAge, devUrl } from "../format";
import DevLogs from "./DevLogs.vue";
import StripDetail from "./StripDetail.vue";
import { createParkTag, loadParkTags, parkTags } from "../parkTags";
import { theme } from "../theme";
import { sessionUrl, termId } from "../appTerm";

const props = defineProps<{ aircraft: Aircraft; now: number }>();
const emit = defineEmits<{
  setNote: [id: string, note: string, tag?: string | null];
  removeNote: [id: string];
  land: [id: string];
  unland: [id: string];
  open: [id: string];
}>();

const meta = computed(() => STATE[props.aircraft.state]);
const host = computed(() => hostMeta(props.aircraft.host));
const landed = computed(() => !!props.aircraft.landed);
const parked = computed(() => isParked(props.aircraft) && !landed.value);
const flashing = computed(() => isFlashing(props.aircraft) && !landed.value);
const mia = computed(() => isMia(props.aircraft));
const hangared = computed(() => !!props.aircraft.hangar && !landed.value);
// when a hangar strip comes back on its own: shown where the note goes (under the note, if any)
const hangarBack = computed(() => {
  const until = hangared.value ? props.aircraft.hangar?.until : null;
  const u = hangarUntil(until);
  if (!until || !u) return null;
  return new Date(until).toDateString() === new Date().toDateString() ? `Back at ${u}` : `Back ${u}`;
});
// "Approach" is now a flag (merged PR → ready to land), not a lane — a badge that can ride
// on any non-landed strip, alongside its state badge (e.g. Needs you + Approach).
const approaching = computed(() => !!props.aircraft.approach && !landed.value);
// time in current state (reset only on state change), not time since last event
const age = computed(() => {
  const since = props.aircraft.stateSince ?? props.aircraft.lastActivityAt;
  return formatAge(since ? props.now - since : null);
});
const spineColor = computed(() => (landed.value ? landedColor() : hangared.value ? hangarColor() : parked.value ? parkedColor() : meta.value.color));

// clicking the strip body (anywhere that isn't a control) jumps to the session — the common
// case; the title opens the detail view
const detailOpen = ref(false);
// A session running in our own terminal is a real link to /s/<id>, so Cmd-click, middle-click and
// "Open in New Tab" open it in a new tab natively; a plain click opens it next to the board.
const href = computed(() => (props.aircraft.inApp ? sessionUrl(props.aircraft.id) : undefined));
// its terminal is the one open in the dock
const selected = computed(() => termId.value === props.aircraft.id);
// A plain click on a link strip never navigates: several inner elements stop the click (the title
// opens the details), so the bubbling handler below can't be relied on to cancel it. Inner links
// (PR, dev server) and modified clicks (new tab) keep the browser's behaviour.
function onControlClick(e: MouseEvent) {
  if (!href.value) return;
  if ((e.target as HTMLElement).closest("a") !== e.currentTarget) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
  e.preventDefault();
}
function onTitleClick(e: MouseEvent) {
  if (href.value && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) return; // opens the new tab
  detailOpen.value = true;
}
function onStripClick(e: MouseEvent) {
  const hit = (e.target as HTMLElement).closest("button, a, input");
  if (hit && hit !== e.currentTarget) return; // let controls act
  if (href.value && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0)) return;
  e.preventDefault();
  emit("open", props.aircraft.id);
}



// PR pill
const pr = computed(() => props.aircraft.pr ?? null);
const acct = computed(() => accountTag(props.aircraft.account));
const prColor = computed(() => {
  const p = pr.value;
  if (!p) return "";
  if (p.state === "MERGED") return "#a371f7";
  if (p.state === "CLOSED") return "#f85149";
  if (p.isDraft) return theme.mia;
  if (p.reviewDecision === "APPROVED") return theme.ok;
  if (p.reviewDecision === "REVIEW_REQUIRED" || p.reviewDecision === "CHANGES_REQUESTED") return theme.holding;
  return "#58a6ff";
});
const prIcon = computed(() => (pr.value?.state === "MERGED" ? "ti-git-merge" : "ti-git-pull-request"));

// dev server(s) detected listening in this strip's folder (Phase 1: detection-only)
const dev = computed(() => props.aircraft.devServer ?? null);
const candidates = computed(() => dev.value?.candidates ?? []);
const hasMenu = computed(() => candidates.value.length > 1);
const portUrl = (p: number) => devUrl(dev.value?.urlTemplate, p);
const devTitle = computed(() => {
  const d = dev.value;
  if (!d) return "";
  return hasMenu.value
    ? `best guess :${d.port} — ${candidates.value.length} servers in this folder · click to list`
    : `dev server on :${d.port} → ${portUrl(d.port)} · click to open`;
});
// a coloured dot per role, matching the popover legend
const roleColor: Record<string, string> = {
  app: "var(--green)",
  api: "var(--blue)",
  hmr: "var(--text-faint)",
  storybook: "var(--text-faint)",
  unknown: "var(--gray)",
};

// two teleported popovers (so the strip's overflow:hidden can't clip them): the port
// candidate list, and the dev-actions dropdown. Both share one dismiss handler.
const portMenu = ref(false);
const actMenu = ref(false);
const portMenuPos = ref({ x: 0, y: 0 });
const actMenuPos = ref({ x: 0, y: 0 });
const portMenuEl = ref<HTMLElement | null>(null);
const actMenuEl = ref<HTMLElement | null>(null);
// After the teleported menu renders, measure it and keep it on-screen: flip above the
// trigger if it would overflow the bottom (the Landed lane sits at the screen edge), and
// clamp to the right edge. Runs in nextTick because we need the menu's real size.
function placeMenu(rect: DOMRect, el: HTMLElement | null, posRef: { value: { x: number; y: number } }) {
  const mh = el?.offsetHeight ?? 0;
  const mw = el?.offsetWidth ?? 220;
  const m = 8; // viewport margin
  let y = rect.bottom + 4;
  if (y + mh > window.innerHeight - m) {
    const above = rect.top - mh - 4;
    y = above >= m ? above : Math.max(m, window.innerHeight - mh - m);
  }
  let x = rect.left;
  if (x + mw > window.innerWidth - m) x = Math.max(m, window.innerWidth - mw - m);
  posRef.value = { x: Math.round(x), y: Math.round(y) };
}
function togglePort(e: MouseEvent) {
  const open = !portMenu.value;
  closeMenus();
  if (open) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    portMenuPos.value = { x: Math.round(r.left), y: Math.round(r.bottom + 4) };
    portMenu.value = true;
    nextTick(() => { placeMenu(r, portMenuEl.value, portMenuPos); addDismiss(); });
  }
}
function toggleAct(e: MouseEvent) {
  const open = !actMenu.value;
  closeMenus();
  if (open) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    actMenuPos.value = { x: Math.round(r.left), y: Math.round(r.bottom + 4) };
    actMenu.value = true;
    nextTick(() => { placeMenu(r, actMenuEl.value, actMenuPos); addDismiss(); });
  }
}
function openPort(p: number) {
  window.open(portUrl(p), "_blank", "noreferrer");
  closeMenus();
}
function closeMenus() {
  portMenu.value = false;
  actMenu.value = false;
  hangarMenu.value = false;
  removeDismiss();
}
function onDocClick(e: MouseEvent) {
  if (!(e.target as HTMLElement).closest(".dev-menu, .dev, .act-trigger, .hangar-trigger")) closeMenus();
}
function addDismiss() {
  document.addEventListener("click", onDocClick, true);
  window.addEventListener("scroll", closeMenus, true);
  window.addEventListener("resize", closeMenus, true);
}
function removeDismiss() {
  document.removeEventListener("click", onDocClick, true);
  window.removeEventListener("scroll", closeMenus, true);
  window.removeEventListener("resize", closeMenus, true);
}
onBeforeUnmount(removeDismiss);
const prTitle = computed(() => {
  const p = pr.value;
  if (!p) return "";
  const bits = [p.state.toLowerCase()];
  if (p.isDraft) bits.push("draft");
  if (p.reviewDecision) bits.push(p.reviewDecision.toLowerCase().replace(/_/g, " "));
  return `${bits.join(" · ")}${p.title ? " — " + p.title : ""}`;
});

// managed dev server (Phase 2) — Start when a command is configured, Stop + logs when running
const devManaged = computed(() => props.aircraft.devManaged ?? null);
const devCommand = computed(() => props.aircraft.devCommand ?? null);
const devExit = computed(() => props.aircraft.devExit ?? null);
const devInstall = computed(() => props.aircraft.devInstall ?? null);
const installFailed = computed(() => {
  const i = devInstall.value;
  return !!i && !i.running && i.code != null && i.code !== 0;
});
const installing = computed(() => !!devInstall.value?.running);
// show the dev-actions dropdown for any repo strip (install is always available there)
// servers running in this folder that the strip didn't start (a terminal, Claude's Bash tool), one per process
const foreign = computed(() => {
  if (devManaged.value) return [];
  const by = new Map<number, { pid: number; ports: number[]; label: string }>();
  for (const c of candidates.value) {
    const e = by.get(c.pid) ?? by.set(c.pid, { pid: c.pid, ports: [], label: c.label || c.proc }).get(c.pid)!;
    e.ports.push(c.port);
  }
  return [...by.values()];
});
const hasDev = computed(() => !!(devInstall.value || devManaged.value || devCommand.value || devExit.value || foreign.value.length));
const devBusy = ref(false);
// which log the panel shows (null = closed) — the dev server, or the install output
const logs = ref<null | "server" | "install">(null);
async function stopForeign(pid: number) {
  devBusy.value = true;
  try {
    await fetch(`/api/aircraft/${props.aircraft.id}/dev/kill`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ pid }) });
  } catch {
    /* the board reflects the result via the WS update */
  } finally {
    devBusy.value = false;
  }
}
async function stopAllForeign() {
  for (const f of foreign.value) await stopForeign(f.pid);
}
async function devAction(verb: "start" | "stop" | "install") {
  if (verb === "install") logs.value = "install"; // open the panel to watch install output
  devBusy.value = true;
  try {
    const res = await fetch(`/api/aircraft/${props.aircraft.id}/dev/${verb}`, { method: "POST" });
    // a start that fails (exited on startup, no command, spawn error) → open the logs panel
    // so the reason is visible instead of the button silently doing nothing
    if (verb === "start" && !res.ok) logs.value = "server";
  } catch {
    /* board otherwise reflects the result via the WS update */
  } finally {
    devBusy.value = false;
  }
}

// the message line: what it's doing while it works, otherwise what it last said or asked you
const message = computed(() => {
  const a = props.aircraft;
  if (a.state === "working") return { ask: false, text: a.doing || a.lastEventSummary };
  if (a.said?.text) return { ask: a.said.kind === "ask", text: a.said.text };
  return { ask: false, text: a.lastEventSummary };
});
// a state the lane doesn't already say (MIA rail and Go-around)
const stateBadge = computed(() => {
  if (hangared.value || landed.value || parked.value) return null;
  if (mia.value) return { label: "MIA", title: "no activity for 5+ min — still flying, but lost contact" };
  const s = props.aircraft.state;
  if (s === "error") return { label: meta.value.label, title: "the last turn ended in an error", error: true };
  if (s === "suspected-done" || s === "dormant" || s === "unknown") return { label: meta.value.label, title: "lost contact — " + meta.value.label.toLowerCase() };
  return null;
});

// the hangar: set the strip aside for later (a session running here closes its terminal)
const hangarMenu = ref(false);
const hangarMenuPos = ref({ x: 0, y: 0 });
const hangarMenuEl = ref<HTMLElement | null>(null);
const presets = computed(() => (hangarMenu.value ? hangarPresets() : []));
// a time of your own: one of the next two weeks, and a time of day
const HANGAR_TIMES = ["08:00", "09:00", "12:00", "14:00", "17:00"];
// two weeks at a time, paged with the arrows; the picked day is kept as a date, so it survives paging
const pickPage = ref(0);
const pickDay = ref(0); // local midnight of the picked day
const todayStart = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
const pickDays = computed(() =>
  Array.from({ length: 14 }, (_, i) => {
    const d = todayStart();
    d.setDate(d.getDate() + pickPage.value * 14 + i);
    return d;
  }),
);
const pickRange = computed(() => {
  const ds = pickDays.value;
  const m = (d: Date) => d.toLocaleDateString(undefined, { month: "short" });
  const a = m(ds[0]);
  const b = m(ds[ds.length - 1]);
  const y = ds[0].getFullYear() !== todayStart().getFullYear() || ds[ds.length - 1].getFullYear() !== ds[0].getFullYear() ? ` ${ds[ds.length - 1].getFullYear()}` : "";
  return (a === b ? a : `${a} – ${b}`) + y;
});
const pickH = ref("09");
const pickM = ref("00");
const pickTime = computed({
  get: () => `${pickH.value}:${pickM.value}`,
  set: (t: string) => ([pickH.value, pickM.value] = t.split(":")),
});
// typing the hour moves on to the minutes once it can't grow any further (two digits, or 3–9)
const minEl = ref<HTMLInputElement | null>(null);
const hourEl = ref<HTMLInputElement | null>(null);
// the first digit typed after focusing a field starts it over, wherever the caret ended up
let fresh = false;
const typed = (e: Event) => {
  const ie = e as InputEvent;
  const all = (e.target as HTMLInputElement).value.replace(/\D/g, "");
  const out = fresh && ie.data && /^\d$/.test(ie.data) ? ie.data : all.slice(0, 2);
  fresh = false;
  return out;
};
function onHour(e: Event) {
  const v = typed(e);
  (e.target as HTMLInputElement).value = v;
  pickH.value = v;
  if (v.length === 2 || (v.length === 1 && +v > 2)) {
    if (v.length === 1) pickH.value = `0${v}`;
    minEl.value?.focus();
    minEl.value?.select();
  }
}
function onHourKey(e: KeyboardEvent) {
  if (e.key !== ":" && e.key !== "Enter") return;
  if (e.key === ":") e.preventDefault();
  if (pickH.value.length === 1) pickH.value = `0${pickH.value}`;
  if (e.key === ":") minEl.value?.focus();
}
// after the click that focused it has placed the caret, so the next digit replaces the field
function selectSoon(e: FocusEvent) {
  const el = e.target as HTMLInputElement;
  fresh = true;
  requestAnimationFrame(() => el.select());
}
function onMinute(e: Event) {
  pickM.value = typed(e);
  (e.target as HTMLInputElement).value = pickM.value;
}
function onMinuteKey(e: KeyboardEvent) {
  if (e.key === "Backspace" && !pickM.value) {
    e.preventDefault();
    hourEl.value?.focus();
  }
}
const pickAt = computed(() => {
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(pickTime.value.trim());
  const day = pickDay.value ? new Date(pickDay.value) : null;
  if (!m || !day || +m[1] > 23 || +m[2] > 59) return null;
  const d = new Date(day);
  d.setHours(+m[1], +m[2], 0, 0);
  return d.getTime() > Date.now() ? d.getTime() : null;
});
const pickLabel = computed(() =>
  pickAt.value
    ? new Date(pickAt.value).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
    : "pick a time in the future",
);
const weekday = (d: Date) => d.toLocaleDateString(undefined, { weekday: "short" }).replace(".", "");
function toggleHangar(e: MouseEvent) {
  const open = !hangarMenu.value;
  closeMenus();
  if (!open) return;
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  hangarMenuPos.value = { x: Math.round(r.left), y: Math.round(r.bottom + 4) };
  const tomorrow = todayStart();
  tomorrow.setDate(tomorrow.getDate() + 1);
  pickPage.value = 0;
  pickDay.value = tomorrow.getTime();
  pickH.value = "09";
  pickM.value = "00";
  hangarMenu.value = true;
  nextTick(() => { placeMenu(r, hangarMenuEl.value, hangarMenuPos); addDismiss(); });
}
async function toHangar(until: number | null) {
  closeMenus();
  await fetch(`/api/aircraft/${encodeURIComponent(props.aircraft.id)}/hangar`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ until }),
  });
}
async function outOfHangar() {
  await fetch(`/api/aircraft/${encodeURIComponent(props.aircraft.id)}/hangar`, { method: "DELETE" });
}

const editing = ref(false);
const draft = ref("");
const inputEl = ref<HTMLInputElement | null>(null);

// park tags: a chip row under the note field (one tag per strip); typing #qa picks or makes one
const tagSel = ref<string | null>(null);
const pickerEl = ref<HTMLElement | null>(null);
const pickerPos = ref({ x: 0, y: 0, w: 220 });
const newTag = ref<string | null>(null);
const newTagEl = ref<HTMLInputElement | null>(null);
async function openNote() {
  editing.value = true;
  draft.value = props.aircraft.note ?? "";
  tagSel.value = props.aircraft.noteTag?.id ?? null;
  newTag.value = null;
  void loadParkTags();
  await nextTick();
  inputEl.value?.focus();
  const r = inputEl.value?.getBoundingClientRect();
  if (r) pickerPos.value = { x: r.left, y: r.bottom + 4, w: Math.max(220, r.width) };
}
// focus moving into the chip row (the new-tag field) isn't leaving the note
function onNoteBlur(e: FocusEvent) {
  if (e.relatedTarget instanceof Node && pickerEl.value?.contains(e.relatedTarget)) return;
  void commitNote();
}
// a strip is parked with either a tag or a note, never both
async function commitNote() {
  if (!editing.value) return;
  const text = draft.value.trim();
  const tag = tagSel.value;
  editing.value = false;
  newTag.value = null;
  if (tag) return emit("setNote", props.aircraft.id, "", tag);
  // "#qa" on its own picks (or makes) that tag instead of a note
  const hash = text.match(/^#([\p{L}\p{N}][\p{L}\p{N}_-]*)$/u);
  if (hash) {
    const t = parkTags.value.find((x) => x.name.toLowerCase() === hash[1].toLowerCase()) ?? (await createParkTag(hash[1]));
    if (t) return emit("setNote", props.aircraft.id, "", t.id);
  }
  if (text) emit("setNote", props.aircraft.id, text, null);
}
// a tag is the whole decision: clicking one parks the strip right away, with whatever you typed
function pickTag(id: string) {
  tagSel.value = id;
  void commitNote();
}
async function startNewTag() {
  newTag.value = "";
  await nextTick();
  newTagEl.value?.focus();
}
// closing the new-tag field removes it, which blurs it: that's not leaving the note
let closingNewTag = false;
function closeNewTag() {
  closingNewTag = true;
  newTag.value = null;
  inputEl.value?.focus();
  void nextTick(() => (closingNewTag = false));
}
async function addNewTag() {
  const name = (newTag.value ?? "").trim();
  closeNewTag();
  const t = name ? await createParkTag(name) : null;
  if (t) return pickTag(t.id);
  await nextTick();
  inputEl.value?.focus();
}
function onNewTagBlur(e: FocusEvent) {
  if (closingNewTag || e.relatedTarget === inputEl.value || (e.relatedTarget instanceof Node && pickerEl.value?.contains(e.relatedTarget))) return;
  newTag.value = null;
  void commitNote();
}
</script>

<template>
  <component
    :is="href ? 'a' : 'div'"
    class="strip"
    :class="{ flash: flashing, parked, landed, mia, hangared, 'in-app': !!href, selected }"
    :href="href"
    :style="{ '--lane-c': spineColor }"
    :draggable="href ? 'false' : undefined"
    :data-fid="aircraft.id"
    :title="href ? 'Open the terminal (⌘-click: new tab)' : 'Open the session\'s window (terminal / PhpStorm / Claude)'"
    @click.capture="onControlClick"
    @click="onStripClick"
  >
    <div class="spine"></div>
    <div class="body">
      <div class="cs">
        <span v-if="host" class="host" :title="host.label"><i v-if="host.icon" class="ti" :class="host.icon"></i><span v-else class="host-svg" v-html="host.svg"></span></span>
        <span class="title" title="Details" @click.stop="onTitleClick">{{ aircraft.title || aircraft.id }}</span>
        <span class="age" title="time in this state">{{ age }}</span>
      </div>

      <input
        v-if="editing"
        ref="inputEl"
        v-model="draft"
        class="note-input"
        placeholder="note… e.g. waiting on Anna"
        @keydown.enter="commitNote"
        @keydown.esc="editing = false"
        @blur="onNoteBlur"
      />
      <div v-else-if="aircraft.note || aircraft.noteTag" class="msg noted">
        <div class="note-msg" :title="[aircraft.noteTag?.name, aircraft.note].filter(Boolean).join(' · ')">
          <i class="ti ti-pin"></i><span v-if="aircraft.noteTag" class="ptag" :style="{ '--t': aircraft.noteTag.color }">{{ aircraft.noteTag.name }}</span><span>{{ aircraft.note }}</span>
          <button class="icon" aria-label="remove note" title="Remove note" @click="emit('removeNote', aircraft.id)"><i class="ti ti-x"></i></button>
        </div>
        <div v-if="hangarBack" class="hangar-back"><i class="ti ti-clock"></i>{{ hangarBack }}</div>
        <div v-else class="under" :title="message.text">{{ message.text }}</div>
      </div>
      <div v-else-if="hangarBack" class="msg noted">
        <div class="hangar-back" title="or as soon as it runs again"><i class="ti ti-clock"></i>{{ hangarBack }}</div>
        <div class="under" :title="message.text">{{ message.text }}</div>
      </div>
      <div v-else class="msg" :class="{ ask: message.ask, live: aircraft.state === 'working' }" :title="message.text">
        <i v-if="message.ask" class="ti ti-help-circle"></i><i v-else-if="aircraft.state === 'working'" class="ti ti-loader-2 spin"></i>{{ message.text }}
      </div>

      <div class="facts">
        <span class="chips">
        <a v-if="pr" class="pr" :href="pr.url" target="_blank" rel="noreferrer" :style="{ color: prColor, borderColor: prColor }" :title="prTitle">
          <i class="ti" :class="prIcon"></i>#{{ pr.number }}
        </a>
        <a v-if="dev && !hasMenu" class="dev" :href="portUrl(dev.port)" target="_blank" rel="noreferrer" :title="devTitle">
          <span class="dot"></span>:{{ dev.port }}
        </a>
        <button v-else-if="dev" class="dev" :title="devTitle" @click.stop="togglePort">
          <span class="dot"></span>:{{ dev.port }}<span class="more">+{{ candidates.length - 1 }}</span><i class="ti ti-chevron-down caret"></i>
        </button>
        <span v-if="acct" class="acct-chip" :title="`${acct.toLowerCase()} Claude account`"><i class="ti ti-user"></i>{{ acct.toLowerCase() }}</span>
        <span v-if="stateBadge" class="badge clip" :class="{ err: stateBadge.error }" :title="stateBadge.title">{{ stateBadge.label }}</span>
        </span>

        <!-- actions sit at the right and show on hover; landing stays visible once a merged PR clears it -->
        <span class="acts" :class="{ held: approaching || actMenu || devManaged || installFailed || (devExit && !devManaged) }">
          <button v-if="!aircraft.note && !aircraft.noteTag && !editing" class="act" title="Add a note (parks the strip)" @click="openNote"><i class="ti ti-pin"></i></button>
          <button
            v-if="hasDev"
            class="act act-trigger"
            :class="{ running: devManaged, alert: installFailed || (devExit && !devManaged) }"
            :disabled="devBusy"
            title="Dev server & dependencies"
            @click.stop="toggleAct"
          >
            <i class="ti" :class="installing ? 'ti-loader-2 spin' : devManaged ? 'ti-player-stop' : 'ti-server-2'"></i>
          </button>
          <button v-if="hangared" class="act" title="Back on the board" @click="outOfHangar"><i class="ti ti-plane-departure"></i></button>
          <button
            v-else-if="!landed && aircraft.state !== 'working'"
            class="act hangar-trigger"
            title="Into the hangar — set it aside for later"
            @click.stop="toggleHangar"
          ><i class="ti ti-building-warehouse"></i></button>
          <button v-if="landed" class="act" title="Undo landing" @click="emit('unland', aircraft.id)"><i class="ti ti-arrow-back-up"></i></button>
          <button v-else class="act land" :class="{ cleared: approaching }" :title="approaching ? 'PR merged — cleared to land' : 'Mark landed'" @click="emit('land', aircraft.id)">
            <i class="ti ti-plane-arrival"></i><span v-if="approaching">land</span>
          </button>
        </span>
      </div>
    </div>
  </component>

  <DevLogs
    v-if="logs"
    :aircraft-id="aircraft.id"
    :title="(aircraft.title || aircraft.id) + (logs === 'install' ? ' · install' : '')"
    :port="logs === 'server' ? (dev?.port ?? null) : null"
    :kind="logs"
    @close="logs = null"
  />

  <StripDetail v-if="detailOpen" :aircraft="aircraft" :now="now" @close="detailOpen = false" @open="emit('open', aircraft.id)" />

  <Teleport to="body">
    <div v-if="portMenu && dev" ref="portMenuEl" class="dev-menu" :style="{ left: portMenuPos.x + 'px', top: portMenuPos.y + 'px' }">
      <div class="dev-menu-h">dev servers in this folder</div>
      <button v-for="c in candidates" :key="c.port" class="dev-row" :class="{ best: c.port === dev.port }" @click="openPort(c.port)">
        <span class="rdot" :style="{ background: roleColor[c.role] }"></span>
        <span class="rp">:{{ c.port }}</span>
        <span class="rl">{{ c.label }}</span>
        <span v-if="c.port === dev.port" class="rbest">best guess</span>
        <i class="ti ti-external-link rx"></i>
      </button>
    </div>
  </Teleport>

  <Teleport to="body">
    <div v-if="hangarMenu" ref="hangarMenuEl" class="dev-menu hangar-menu" :style="{ left: hangarMenuPos.x + 'px', top: hangarMenuPos.y + 'px' }">
      <div class="dev-menu-h">into the hangar</div>
      <button v-for="p in presets" :key="p.label" class="dev-row" @click="toHangar(p.until)">
        <i class="ti" :class="p.until ? 'ti-clock' : 'ti-player-play'"></i>
        <span class="rl">{{ p.label }}</span>
      </button>
      <form class="hangar-pick" @submit.prevent="pickAt && toHangar(pickAt)">
        <div class="hp-head">
          <span class="dev-menu-h">or until</span>
          <button type="button" class="hp-nav" :disabled="pickPage === 0" aria-label="Earlier two weeks" @click="pickPage--"><i class="ti ti-chevron-left"></i></button>
          <span class="hp-range">{{ pickRange }}</span>
          <button type="button" class="hp-nav" aria-label="Next two weeks" @click="pickPage++"><i class="ti ti-chevron-right"></i></button>
        </div>
        <div class="hp-days" role="radiogroup" aria-label="Day">
          <button
            v-for="d in pickDays"
            :key="d.getTime()"
            type="button"
            role="radio"
            :aria-checked="pickDay === d.getTime()"
            :class="{ on: pickDay === d.getTime(), wknd: d.getDay() === 0 || d.getDay() === 6 }"
            :title="d.toLocaleDateString()"
            @click="pickDay = d.getTime()"
          >
            <span>{{ d.getTime() === todayStart().getTime() ? "today" : weekday(d) }}</span><b>{{ d.getDate() }}</b>
          </button>
        </div>
        <div class="hp-times">
          <button v-for="t in HANGAR_TIMES" :key="t" type="button" :class="{ on: pickTime === t }" @click="pickTime = t">{{ t }}</button>
          <span class="hp-hm mono">
            <input id="hangar-hour" ref="hourEl" :value="pickH" inputmode="numeric" aria-label="Hour" @input="onHour" @focus="selectSoon" @keydown="onHourKey" />:<input id="hangar-minute" ref="minEl" :value="pickM" inputmode="numeric" aria-label="Minute" @input="onMinute" @keydown="onMinuteKey" @blur="pickM.length === 1 && (pickM = `0${pickM}`)" @focus="selectSoon" />
          </span>
        </div>
        <div class="hp-go">
          <span :class="{ bad: !pickAt }"><i class="ti ti-clock"></i> {{ pickLabel }}</span>
          <button type="submit" :disabled="!pickAt">Put away</button>
        </div>
      </form>
    </div>
  </Teleport>

  <Teleport to="body">
    <div
      v-if="editing"
      ref="pickerEl"
      class="tag-pick"
      role="group"
      aria-label="Park tag"
      :style="{ left: pickerPos.x + 'px', top: pickerPos.y + 'px', minWidth: pickerPos.w + 'px' }"
    >
      <button
        v-for="t in parkTags"
        :key="t.id"
        type="button"
        class="ptag pick"
        :class="{ on: tagSel === t.id }"
        :style="{ '--t': t.color }"
        :aria-pressed="tagSel === t.id"
        @mousedown.prevent
        @click="pickTag(t.id)"
      >{{ t.name }}</button>
      <input
        v-if="newTag !== null"
        ref="newTagEl"
        v-model="newTag"
        class="new-tag"
        maxlength="24"
        placeholder="new tag"
        aria-label="New tag name"
        @keydown.enter.prevent="addNewTag"
        @keydown.esc.prevent="closeNewTag"
        @blur="onNewTagBlur"
      />
      <button v-else type="button" class="add-tag" @mousedown.prevent @click="startNewTag"><i class="ti ti-plus"></i>Tag</button>
    </div>
    <div v-if="actMenu" ref="actMenuEl" class="dev-menu act-menu" :style="{ left: actMenuPos.x + 'px', top: actMenuPos.y + 'px' }">
      <!-- install deps -->
      <button
        v-if="devInstall"
        class="dev-row"
        @click="closeMenus(); installing ? (logs = 'install') : devAction('install')"
      >
        <i class="ti" :class="installing ? 'ti-loader-2 spin' : installFailed ? 'ti-alert-triangle' : 'ti-download'" :style="installFailed ? { color: 'var(--red)' } : {}"></i>
        <span class="rl">{{ installing ? "Installing… — view log" : installFailed ? "Reinstall (last failed)" : "Install dependencies" }}</span>
      </button>
      <!-- start / stop -->
      <button v-if="devManaged" class="dev-row" @click="closeMenus(); devAction('stop')">
        <i class="ti ti-player-stop" style="color: var(--red)"></i>
        <span class="rl">Stop dev server</span>
      </button>
      <button v-for="f in foreign" :key="f.pid" class="dev-row" :title="`Started outside Session Controller (pid ${f.pid})`" @click="closeMenus(); stopForeign(f.pid)">
        <i class="ti ti-player-stop" style="color: var(--red)"></i>
        <span class="rl">Stop {{ f.ports.map((p) => ":" + p).join(" ") }} <span class="rl-dim">{{ f.label }}</span></span>
      </button>
      <button v-if="foreign.length > 1" class="dev-row" @click="closeMenus(); stopAllForeign()">
        <i class="ti ti-power" style="color: var(--red)"></i>
        <span class="rl">Stop all ({{ foreign.length }})</span>
      </button>
      <button v-if="!devManaged && !foreign.length && devCommand" class="dev-row" @click="closeMenus(); devAction('start')">
        <i class="ti ti-player-play" style="color: var(--green)"></i>
        <span class="rl">{{ devExit ? "Restart dev server" : "Start dev server" }}</span>
      </button>
      <!-- dev server log -->
      <button v-if="devManaged || devExit" class="dev-row" @click="closeMenus(); logs = 'server'">
        <i class="ti ti-terminal-2" :style="devExit && !devManaged ? { color: 'var(--red)' } : {}"></i>
        <span class="rl">{{ devExit && !devManaged ? "Dev log (crashed)" : "Dev server log" }}</span>
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
a.strip { color: inherit; text-decoration: none; }
/* the strip whose terminal is open in the dock, outlined in its lane's colour */
/* a real 1px border keeps an even line round the corners; the negative margin takes back the extra half pixel, so nothing shifts */
.strip.selected { --sel: var(--lane-c); border: 1px solid var(--sel); margin: -0.5px; box-shadow: 0 0 14px color-mix(in srgb, var(--sel) 22%, transparent); }
.strip { display: flex; background: var(--strip); border: 0.5px solid var(--border); border-radius: 8px; overflow: hidden; animation: strip-in 0.3s ease; cursor: pointer; transition: background-color 0.12s ease; }
.strip.parked { background: var(--strip-parked); }
/* the strip body opens the session on click — a faint lift on hover hints at that. a
   translucent layer over the base colour, so it brightens every variant without replacing
   it. Suppressed while hovering an interactive child (title, note, buttons, links), since
   those have their own action. */
.strip:hover:not(:has(button:hover, a:hover, input:hover, .title:hover)) {
  background-image: linear-gradient(rgba(255, 255, 255, 0.05), rgba(255, 255, 255, 0.05));
}
.strip.flash { animation: flash 1s ease-in-out infinite; }
.strip.landed { opacity: 0.9; }
.strip.mia { opacity: 0.7; }
.strip.hangared { opacity: 0.75; }
.spine { width: 4px; flex: none; background: var(--lane-c); }
.body { flex: 1; min-width: 0; min-height: 0; padding: 8px 10px 7px; display: flex; flex-direction: column; gap: 4px; }
.cs { display: flex; align-items: center; gap: 6px; flex: none; }
.title { font-size: 13px; font-weight: 500; color: var(--text-hi); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; cursor: pointer; }
.title:hover { text-decoration: underline; text-decoration-color: var(--gray); text-underline-offset: 2px; }
.age { color: var(--lane-c); margin-left: auto; flex: none; font-size: 11px; font-weight: 500; font-variant-numeric: tabular-nums; }
.host { flex: none; display: inline-flex; align-items: center; color: var(--text-faint); font-size: 12px; opacity: 0.8; }
.host-svg { display: inline-flex; width: 11px; height: 11px; }
.host-svg :deep(svg) { width: 11px; height: 11px; }
/* two lines, always reserved, so every strip has the same rhythm */
.msg { flex: none; height: 30px; font-size: 11.5px; line-height: 15px; color: var(--text-dim); overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow-wrap: anywhere; }
.msg .ti { font-size: 12px; margin-right: 4px; vertical-align: -1px; }
.msg.ask { color: var(--text); }
.msg.ask .ti { color: var(--amber); }
.msg.live { color: var(--text-faint); font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace; font-size: 10.5px; }
.msg.live .ti { color: var(--green); }
.strip.landed .msg, .strip.mia .msg, .strip.hangared .msg { color: var(--text-faint); }
/* a note is what parks a strip: it takes the message's place, in the Parked colour */
.msg.noted { display: block; }
.note-msg { display: flex; align-items: center; color: var(--parked); }
.note-msg > span { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hangar-back { display: flex; align-items: center; color: var(--lane-c); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.under { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--text-faint); }
.note-msg .icon { opacity: 0; }
.strip:hover .note-msg .icon { opacity: 0.7; }
.strip:hover .note-msg .icon:hover { opacity: 1; }
.ptag { display: inline-flex; align-items: center; flex: none; font-size: 10px; line-height: 15px; padding: 0 5px; margin-right: 5px; border-radius: 5px; color: var(--t); background: color-mix(in srgb, var(--t) 16%, transparent); font-weight: 600; letter-spacing: 0.02em; }
.note-msg > span.ptag { flex: none; }
.note-msg .ptag + span:empty { display: none; }
.tag-pick { position: fixed; z-index: 70; display: flex; flex-wrap: wrap; gap: 5px; padding: 6px; max-width: 320px; background: var(--panel); border: 0.5px solid var(--border); border-radius: 8px; box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45); }
.ptag.pick { all: unset; cursor: pointer; display: inline-flex; align-items: center; font-size: 11px; line-height: 20px; padding: 0 8px; border-radius: 6px; color: var(--t); border: 0.5px solid color-mix(in srgb, var(--t) 45%, transparent); font-weight: 600; }
.ptag.pick:hover { background: color-mix(in srgb, var(--t) 12%, transparent); }
.ptag.pick.on { background: var(--t); color: var(--bg); border-color: var(--t); }
.ptag.pick:focus-visible, .add-tag:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
.add-tag { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 3px; font-size: 11px; line-height: 20px; padding: 0 7px; border-radius: 6px; color: var(--text-faint); border: 0.5px dashed var(--border); }
.add-tag:hover { color: var(--text-dim); border-color: var(--text-faint); }
.new-tag { width: 90px; font-size: 11px; height: 22px; padding: 0 6px; }
.note-input { font-size: 11px; height: 30px; flex: none; min-width: 0; }
.facts { flex: none; display: flex; align-items: center; gap: 5px; height: 20px; min-width: 0; }
/* the facts give way to the actions: they clip, the buttons never do */
.chips { flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 5px; overflow: hidden; mask-image: linear-gradient(to right, #000 calc(100% - 12px), transparent); }
.badge { font-size: 10px; padding: 1px 6px; border-radius: 6px; white-space: nowrap; background: #1c222c; color: #8b98a8; }
.badge.err { background: var(--red); color: var(--bg); }
.badge.clip { flex-shrink: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.acct-chip { flex: none; }
.chip { font-size: 11px; color: var(--text-dim); background: var(--chip); border-radius: 6px; padding: 1px 6px; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pr { flex: none; display: inline-flex; align-items: center; gap: 3px; font-size: 11px; border: 0.5px solid; border-radius: 6px; padding: 0 5px; text-decoration: none; }
.dev { flex: none; display: inline-flex; align-items: center; gap: 4px; font-size: 11px; font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace; color: var(--green); border: 0.5px solid color-mix(in srgb, var(--green) 40%, transparent); border-radius: 6px; padding: 0 5px; text-decoration: none; background: transparent; cursor: pointer; }
.dev:hover { border-color: var(--green); }
.dev .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--green); box-shadow: 0 0 5px color-mix(in srgb, var(--green) 70%, transparent); }
.dev .more { color: var(--text-faint); }
.dev .caret { font-size: 12px; margin-left: -1px; opacity: 0.7; }
.icon { all: unset; cursor: pointer; flex: none; display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; margin-left: 4px; border-radius: 50%; font-size: 11px; transition: background-color 0.12s ease, opacity 0.12s ease; }
.icon:hover { background: color-mix(in srgb, var(--parked) 20%, transparent); }
.msg .icon .ti { margin: 0; font-size: 11px; vertical-align: 0; }
.acts { margin-left: auto; flex: none; padding-left: 4px; display: inline-flex; gap: 2px; align-items: center; }
.acts > .act { opacity: 0; transition: opacity 0.12s ease; }
.strip:hover .acts > .act, .strip:focus-within .acts > .act { opacity: 1; }
.acts.held > .act.cleared, .acts.held > .act.running, .acts.held > .act.alert { opacity: 1; }
.act { display: inline-flex; align-items: center; gap: 3px; height: 20px; min-width: 22px; justify-content: center; padding: 0 4px; border-radius: 5px; border: none; background: transparent; color: var(--text-faint); font-size: 13px; cursor: pointer; }
.act span { font-size: 11px; }
.act:hover { color: var(--text-hi); background: var(--chip); }
.act.land:hover { color: var(--lane-landed); }
.act.cleared { color: var(--blue); background: rgba(88, 166, 255, 0.12); padding: 0 6px; }
.act.cleared:hover { color: var(--blue); background: rgba(88, 166, 255, 0.22); }
.act:disabled { opacity: 0.5; cursor: default; }
.act-trigger.running { color: var(--green); }
.act-trigger.alert { color: var(--red); }
.spin { display: inline-block; animation: ghost-spin 0.9s linear infinite; } /* inline elements cannot rotate */
@keyframes ghost-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spin { animation: none; } }
@media (prefers-reduced-motion: reduce) {
  .strip.flash { animation: none; background: var(--amber-bg); }
}

/* teleported to <body> — fixed so the strip's overflow:hidden can't clip it */
.dev-menu { position: fixed; z-index: 50; min-width: 210px; max-width: 320px; background: var(--panel); border: 0.5px solid var(--border); border-radius: 8px; padding: 4px; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5); }
.dev-menu-h { font-size: 10px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--text-faint); padding: 4px 7px 5px; }
.dev-row { display: flex; align-items: center; gap: 7px; width: 100%; background: transparent; border: 0; border-radius: 6px; padding: 5px 7px; cursor: pointer; text-align: left; color: var(--text); }
.dev-row:hover { background: var(--chip); }
.dev-row .rdot { width: 7px; height: 7px; border-radius: 50%; flex: none; }
.dev-row .rp { font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace; font-size: 12px; color: var(--text-hi); }
.dev-row .rl-dim { color: var(--text-faint); margin-left: 4px; }
.dev-row .rl { font-size: 11px; color: var(--text-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1 1 auto; }
.dev-row .rbest { font-size: 9px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--green); border: 0.5px solid color-mix(in srgb, var(--green) 45%, transparent); border-radius: 5px; padding: 1px 4px; flex: none; }
.hangar-menu { width: 300px; max-width: calc(100vw - 16px); }
.hangar-pick { border-top: 0.5px solid var(--border); margin-top: 3px; padding: 2px 4px 4px; display: flex; flex-direction: column; gap: 6px; }
.hp-head { display: flex; align-items: center; gap: 2px; padding: 4px 0 0 3px; }
.hp-head .dev-menu-h { padding: 0; margin-right: auto; }
.hp-range { font-size: 11px; color: var(--text-dim); min-width: 74px; text-align: center; }
.hp-nav { all: unset; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; border-radius: 5px; color: var(--text-dim); font-size: 13px; }
.hp-nav:hover { background: var(--chip); color: var(--text); }
.hp-nav:disabled { opacity: 0.3; cursor: default; background: none; }
.hp-nav:focus-visible { outline: 1px solid var(--lane-hangar); }
.hp-days { display: grid; grid-template-columns: repeat(7, 1fr); gap: 3px; }
.hp-days button, .hp-times button { border: 0.5px solid transparent; background: transparent; color: var(--text-dim); border-radius: 6px; cursor: pointer; font: inherit; }
.hp-days button { display: flex; flex-direction: column; align-items: center; padding: 3px 0 4px; line-height: 1.15; }
.hp-days span { font-size: 9.5px; color: var(--text-faint); }
.hp-days b { font-size: 12.5px; font-weight: 500; }
.hp-days button.wknd b { color: var(--text-faint); }
.hp-days button:hover, .hp-times button:hover { background: var(--chip); color: var(--text); }
.hp-days button.on, .hp-times button.on { background: color-mix(in srgb, var(--lane-hangar) 22%, transparent); border-color: color-mix(in srgb, var(--lane-hangar) 60%, transparent); color: var(--text-hi); }
.hp-days button.on span { color: var(--text-dim); }
.hp-times { display: flex; gap: 3px; align-items: center; }
.hp-times button { font-size: 11px; padding: 3px 5px; font-variant-numeric: tabular-nums; }
.hp-hm { margin-left: auto; display: inline-flex; align-items: center; font-size: 11px; color: var(--text-faint); background: var(--bg); border: 0.5px solid var(--border); border-radius: 6px; padding: 0 3px; }
.hp-hm:focus-within { border-color: var(--lane-hangar); }
.hp-hm input { width: 19px; font: inherit; text-align: center; color: var(--text); background: transparent; border: none; padding: 3px 0; }
.hp-hm input:focus { outline: none; background: color-mix(in srgb, var(--lane-hangar) 22%, transparent); border-radius: 3px; }
.hp-go { display: flex; align-items: center; gap: 8px; padding: 2px 2px 0; }
.hp-go span { flex: 1; min-width: 0; font-size: 11px; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.hp-go span.bad { color: var(--text-faint); }
.hp-go button { flex: none; font-size: 11px; color: var(--bg); background: var(--lane-hangar); border: none; border-radius: 6px; padding: 5px 10px; cursor: pointer; font-weight: 500; }
.hp-go button:disabled { opacity: 0.35; cursor: default; }
.dev-row .rx { font-size: 12px; color: var(--text-faint); flex: none; opacity: 0; }
.dev-row:hover .rx { opacity: 1; }
</style>
