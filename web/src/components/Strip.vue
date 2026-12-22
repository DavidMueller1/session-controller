<script setup lang="ts">
import { computed, ref, nextTick, onBeforeUnmount } from "vue";
import type { Aircraft } from "../types";
import { STATE, LANDED_COLOR, PARKED_COLOR, HANGAR_COLOR, hangarUntil, hangarPresets, hostMeta, accountTag, isParked, isFlashing, isMia, formatAge, devUrl } from "../format";
import DevLogs from "./DevLogs.vue";
import StripDetail from "./StripDetail.vue";
import { sessionUrl, termId } from "../appTerm";

const props = defineProps<{ aircraft: Aircraft; now: number }>();
const emit = defineEmits<{
  setNote: [id: string, note: string];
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
// "Approach" is now a flag (merged PR → ready to land), not a lane — a badge that can ride
// on any non-landed strip, alongside its state badge (e.g. Needs you + Approach).
const approaching = computed(() => !!props.aircraft.approach && !landed.value);
// time in current state (reset only on state change), not time since last event
const age = computed(() => {
  const since = props.aircraft.stateSince ?? props.aircraft.lastActivityAt;
  return formatAge(since ? props.now - since : null);
});
const spineColor = computed(() => (landed.value ? LANDED_COLOR : hangared.value ? HANGAR_COLOR : parked.value ? PARKED_COLOR : meta.value.color));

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
  if (p.isDraft) return "#7d8590";
  if (p.reviewDecision === "APPROVED") return "#3fb950";
  if (p.reviewDecision === "REVIEW_REQUIRED" || p.reviewDecision === "CHANGES_REQUESTED") return "#e0a92e";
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
const hasDev = computed(() => !!(devInstall.value || devManaged.value || devCommand.value || devExit.value));
const devBusy = ref(false);
// which log the panel shows (null = closed) — the dev server, or the install output
const logs = ref<null | "server" | "install">(null);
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
  if (hangared.value) {
    const u = hangarUntil(props.aircraft.hangar?.until);
    return u ? { label: `until ${u}`, title: "back on the board then, or as soon as it runs again" } : null;
  }
  if (landed.value || parked.value) return null;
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
function toggleHangar(e: MouseEvent) {
  const open = !hangarMenu.value;
  closeMenus();
  if (!open) return;
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  hangarMenuPos.value = { x: Math.round(r.left), y: Math.round(r.bottom + 4) };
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

async function openNote() {
  editing.value = true;
  draft.value = props.aircraft.note ?? "";
  await nextTick();
  inputEl.value?.focus();
}
function commitNote() {
  const v = draft.value.trim();
  editing.value = false;
  if (v) emit("setNote", props.aircraft.id, v);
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
        @blur="commitNote"
      />
      <div v-else-if="aircraft.note" class="msg noted">
        <div class="note-msg" :title="aircraft.note">
          <i class="ti ti-pin"></i><span>{{ aircraft.note }}</span>
          <button class="icon" aria-label="remove note" title="Remove note" @click="emit('removeNote', aircraft.id)"><i class="ti ti-x"></i></button>
        </div>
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
          <button v-if="!aircraft.note && !editing" class="act" title="Add a note (parks the strip)" @click="openNote"><i class="ti ti-pin"></i></button>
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
    <div v-if="hangarMenu" ref="hangarMenuEl" class="dev-menu" :style="{ left: hangarMenuPos.x + 'px', top: hangarMenuPos.y + 'px' }">
      <div class="dev-menu-h">into the hangar</div>
      <button v-for="p in presets" :key="p.label" class="dev-row" @click="toHangar(p.until)">
        <i class="ti" :class="p.until ? 'ti-clock' : 'ti-player-play'"></i>
        <span class="rl">{{ p.label }}</span>
      </button>
    </div>
  </Teleport>

  <Teleport to="body">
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
      <button v-else-if="devCommand" class="dev-row" @click="closeMenus(); devAction('start')">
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
.msg.ask .ti { color: var(--amber, #e0a92e); }
.msg.live { color: var(--text-faint); font-family: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace; font-size: 10.5px; }
.msg.live .ti { color: var(--green); }
.strip.landed .msg, .strip.mia .msg, .strip.hangared .msg { color: var(--text-faint); }
/* a note is what parks a strip: it takes the message's place, in the Parked colour */
.msg.noted { display: block; }
.note-msg { display: flex; align-items: center; color: var(--parked); }
.note-msg > span { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.under { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--text-faint); }
.note-msg .icon { opacity: 0; }
.strip:hover .note-msg .icon { opacity: 0.7; }
.strip:hover .note-msg .icon:hover { opacity: 1; }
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
.act.land:hover { color: #4cc38a; }
.act.cleared { color: var(--blue); background: rgba(88, 166, 255, 0.12); padding: 0 6px; }
.act.cleared:hover { color: var(--blue); background: rgba(88, 166, 255, 0.22); }
.act:disabled { opacity: 0.5; cursor: default; }
.act-trigger.running { color: var(--green); }
.act-trigger.alert { color: var(--red); }
.spin { animation: ghost-spin 0.9s linear infinite; }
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
.dev-row .rl { font-size: 11px; color: var(--text-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1 1 auto; }
.dev-row .rbest { font-size: 9px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--green); border: 0.5px solid color-mix(in srgb, var(--green) 45%, transparent); border-radius: 5px; padding: 1px 4px; flex: none; }
.dev-row .rx { font-size: 12px; color: var(--text-faint); flex: none; opacity: 0; }
.dev-row:hover .rx { opacity: 1; }
</style>
