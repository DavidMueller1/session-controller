<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import type { SettingKey } from "../types";

const emit = defineEmits<{ close: []; openSettings: [key: SettingKey] }>();

// the current values, so the text quotes your own settings rather than the defaults
const cfg = ref<{ dormantHours: number; landedKeep: number; autoLand: "off" | "merged" | "closed"; reopenBranchParent: boolean; rememberLayout: boolean }>({ dormantHours: 72, landedKeep: 20, autoLand: "off", reopenBranchParent: false, rememberLayout: true });
const AUTO_LAND_TEXT = { off: "Auto-land is set to never.", merged: "Auto-land is on: strips land once their PR is merged.", closed: "Auto-land is on: strips land once their session is closed (terminal exited, desktop session archived)." };
onMounted(async () => {
  try {
    cfg.value = { ...cfg.value, ...(await (await fetch("/api/settings")).json()) };
  } catch {
    /* keep the defaults */
  }
});
function duration(h: number): string {
  if (h % 168 === 0) return h === 168 ? "1 week" : `${h / 168} weeks`;
  if (h % 24 === 0) return h === 24 ? "1 day" : `${h / 24} days`;
  return `${h} hours`;
}

type Entry = { desc: string; setting?: SettingKey };
const lanes = computed<(Entry & { name: string; color: string })[]>(() => [
  { name: "In-flight", color: "#3fb950", desc: "Actively working or thinking." },
  { name: "Holding", color: "#e0a92e", desc: "Finished a turn and waiting on you — the strip flashes for attention." },
  { name: "Parked", color: "#e0823c", desc: "A “needs you” strip you triaged by adding a note, e.g. who it waits on." },
  { name: "Hangar", color: "#3fa7a3", desc: "Sessions you put away for later (the warehouse button on a strip), above MIA. Back on the board when its time is up, as soon as it runs again, or with the plane button. A session running in Session Controller closes its terminal there; opening it picks it back up." },
  { name: "MIA", color: "#7d8590", desc: "Lost contact: quiet 5+ min, wrapped up, or dormant. Still tracked — nothing vanishes." },
  { name: "Landed", color: "#4cc38a", desc: `You marked it done. Only the newest ${cfg.value.landedKeep} landings stay on the board.`, setting: "landedKeep" },
]);

// authentic replicas of the strip's state badges (a working/In-flight strip has no badge —
// it's shown by the green lane + spine)
const badges = [
  { label: "Needs you", bg: "#e0a92e", fg: "var(--bg)", desc: "Waiting for your answer — the strip flashes." },
  { label: "Parked", bg: "var(--parked-bg)", fg: "var(--parked)", icon: "ti-parking", desc: "Triaged with a note." },
  { label: "Landed", bg: "#16301f", fg: "#4cc38a", icon: "ti-check", desc: "Marked done by you." },
  { label: "Approach", bg: "rgba(88,166,255,0.14)", fg: "var(--blue)", icon: "ti-plane-inflight", desc: "Its PR is merged — cleared to land. Rides alongside the state badge." },
];

// the MIA rail gathers every "not actively in a lane" state — all shown in the same muted
// grey, distinguished only by the label. What each one actually means:
const miaStates = computed<(Entry & { label: string })[]>(() => [
  { label: "MIA", desc: "Was working, then radio silence for 5+ minutes — or its process was killed. Still flying; it may pick back up." },
  { label: "Dormant", desc: `No activity for ${duration(cfg.value.dormantHours)} or more. Cold and set aside — not gone.`, setting: "dormant" },
  { label: "Wrapped up", desc: "Looks finished: a terminal session that exited, or a desktop session you archived." },
  { label: "Unknown", desc: "No readable activity to judge from — its state couldn't be determined." },
]);

// the header instruments, left to right
const header: (Entry & { icon: string; title: string })[] = [
  { icon: "ti-search", title: "SEARCH", desc: "Type, or press /, to show only strips whose title, branch, folder or account tag matches. Esc clears it." },
  { icon: "ti-command", title: "JUMP (⌘K)", desc: "Press ⌘K anywhere, even in a terminal, type part of a session's name, folder, branch or note, and Enter opens it." },
  { icon: "ti-gauge", title: "PLAN · WEEK", desc: "How much of your Claude plan's weekly limit is used: green, amber from 80%, red from 90%. Hover for when it resets." },
  { icon: "ti-coins", title: "PLAN · CREDITS", desc: "Extra usage credits spent this month, which cover you once you're past the plan limits." },
  { icon: "ti-ban", title: "NO PLAN", desc: "This login has no Claude plan, so usage is billed per token. Hover the sticker and click HIDE? to remove the section." },
  { icon: "ti-receipt", title: "API · TODAY / MONTH", desc: "What your tokens cost at API list prices. On a plan that's not billed; without one, it is." },
  { icon: "ti-users", title: "PRIVAT · PLAN / API", desc: "The same instruments for a second Claude login, behind its tag. Off until you turn them on.", setting: "sections" },
  { icon: "ti-list-numbers", title: "Lane names", desc: "The number after a name counts that lane's strips. Click the name to see them all as a grid." },
];

const actions = computed<(Entry & { icon: string; title: string })[]>(() => [
  { icon: "ti-pointer", title: "Click a strip", desc: "Jumps to the session — its terminal tab, PhpStorm window or Claude app session (reopened if the tab was closed)." },
  { icon: "ti-id", title: "Click the title", desc: "Opens its detail — full path, model, surfaces, last event, timestamps, and Open window." },
  { icon: "ti-server-2", title: "dev ▾", desc: "Install dependencies, start / stop the dev server, and view live logs." },
  { icon: "ti-pin", title: "note", desc: "Pin a note — turns a flashing “Needs you” into a calm Parked strip." },
  { icon: "ti-plane-arrival", title: "land", desc: `Mark done → Landed. Auto-un-lands if the session starts working again. ${AUTO_LAND_TEXT[cfg.value.autoLand] ?? AUTO_LAND_TEXT.off}`, setting: "autoLand" },
  { icon: "ti-git-fork", title: "/branch", desc: `The fork gets its own strip and the original keeps its own. With the setting on (${cfg.value.reopenBranchParent ? "on" : "off"}), the original reopens in a new tab next to the fork (iTerm2 / Terminal).`, setting: "reopenBranch" },
  { icon: "ti-app-window", title: "iTerm layout", desc: `While iTerm is open (setting ${cfg.value.rememberLayout ? "on" : "off"}), the board remembers its windows, tabs and splits. After iTerm or your Mac restarts, a banner offers to reopen them the same way — Claude tabs resume their session, other tabs open a shell in their folder.`, setting: "itermLayout" },
  { icon: "ti-terminal-2", title: "+ (new session)", desc: "Starts Claude inside Session Controller: pick a repo (it gets a fresh worktree and branch automatically) or browse for any folder and its terminal opens next to the board. Those strips are links: click opens the terminal beside the board, ⌘-click or middle-click opens it in its own browser tab. Move a session here from its details (\"Move into Session Controller\"): a running iTerm session is ended there once it waits for you, then continues here. The small icon on a strip shows where it runs: Session Controller logo = runs here, Claude logo = desktop app, terminal = iTerm. They work like conversations in the Claude desktop app: they stay until you land them, and opening one whose Claude was closed (or the app quit, or the Mac restarted) picks it right back up. They never drift into MIA; MIA is for sessions outside the app." , setting: "embeddedSessions" },
  { icon: "ti-sparkles", title: "What's new", desc: "The changelog. A dot on the icon marks new entries after an update." },
  { icon: "ti-settings", title: "Settings (gear)", desc: "Board view & notifications, when strips go dormant, how many landed strips stay, auto-land (on merged PR or closed session), show / hide PLAN and API per login, the overlay rail, check-for-updates / restart / quit, and per-repo dev config." },
]);
</script>

<template>
  <Teleport to="body">
    <div class="h-overlay" @click.self="$emit('close')">
      <div class="h-panel">
        <div class="h-head">
          <span class="h-title"><i class="ti ti-help-circle"></i> Reading the board</span>
          <button class="icon" aria-label="close" @click="$emit('close')"><i class="ti ti-x"></i></button>
        </div>

        <div class="h-body">
          <p class="h-intro">
            Every Claude Code session is a <b>flight strip</b>. Strips move between <b>lanes</b> as their state
            changes — like an air-traffic-control board.
          </p>

          <div class="h-sec">Lanes</div>
          <div class="h-legend">
            <div v-for="l in lanes" :key="l.name" class="h-item">
              <span class="h-spine" :style="{ background: l.color }"></span>
              <div class="h-text"><b :style="{ color: l.color }">{{ l.name }}</b><span>{{ l.desc }} <button v-if="l.setting" class="h-set" @click="emit('openSettings', l.setting)">Settings <i class="ti ti-arrow-right"></i></button></span></div>
            </div>
          </div>

          <div class="h-sec">Status badges</div>
          <div class="h-legend">
            <div v-for="b in badges" :key="b.label" class="h-item">
              <span class="h-vis"><span class="hbadge" :style="{ background: b.bg, color: b.fg }"><i v-if="b.icon" class="ti" :class="b.icon"></i>{{ b.label }}</span></span>
              <div class="h-text"><span>{{ b.desc }}</span></div>
            </div>
          </div>

          <div class="h-sec">MIA rail — why a strip is here</div>
          <p class="h-note">The MIA lane gathers everything that's gone quiet. All wear the same muted grey — the label tells you which:</p>
          <div class="h-legend">
            <div v-for="m in miaStates" :key="m.label" class="h-item">
              <span class="h-vis"><span class="hbadge" style="background: #1c222c; color: #8b98a8">{{ m.label }}</span></span>
              <div class="h-text"><span>{{ m.desc }} <button v-if="m.setting" class="h-set" @click="emit('openSettings', m.setting)">Settings <i class="ti ti-arrow-right"></i></button></span></div>
            </div>
          </div>

          <div class="h-sec">On each strip</div>
          <div class="h-legend">
            <div class="h-item">
              <span class="h-vis">
                <svg class="hctx" viewBox="0 0 18 18"><circle cx="9" cy="9" r="7" fill="none" stroke="var(--border)" stroke-width="2.5" /><circle cx="9" cy="9" r="7" fill="none" stroke="var(--amber)" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="44" stroke-dashoffset="15" transform="rotate(-90 9 9)" /></svg>
              </span>
              <div class="h-text"><b>Context ring</b><span>Share of the context window used — amber past 75%, red past 90%.</span></div>
            </div>
            <div class="h-item">
              <span class="h-vis"><span class="hpr"><i class="ti ti-git-pull-request"></i>#42</span></span>
              <div class="h-text"><b>PR pill</b><span>The branch's GitHub PR, coloured by review state. Click to open it.</span></div>
            </div>
            <div class="h-item">
              <span class="h-vis"><span class="hdev"><span class="hdot"></span>:5173</span></span>
              <div class="h-text"><b>Dev-server pill</b><span>A dev server detected in the folder. Click to open it (or pick from several). Green dot = live.</span></div>
            </div>
            <div class="h-item">
              <span class="h-vis"><span class="acct-chip"><i class="ti ti-user"></i>privat</span></span>
              <div class="h-text"><b>Account tag</b><span>The session runs under a second Claude login — see below.</span></div>
            </div>
          </div>

          <div class="h-sec">Header</div>
          <div class="h-legend">
            <div v-for="x in header" :key="x.title" class="h-item">
              <span class="h-vis"><i class="ti h-ico" :class="x.icon"></i></span>
              <div class="h-text"><b>{{ x.title }}</b><span>{{ x.desc }} <button v-if="x.setting" class="h-set" @click="emit('openSettings', x.setting)">Settings <i class="ti ti-arrow-right"></i></button></span></div>
            </div>
          </div>

          <div class="h-sec">Buttons &amp; actions</div>
          <div class="h-legend">
            <div v-for="x in actions" :key="x.title" class="h-item">
              <span class="h-vis"><i class="ti h-ico" :class="x.icon"></i></span>
              <div class="h-text"><b>{{ x.title }}</b><span>{{ x.desc }} <button v-if="x.setting" class="h-set" @click="emit('openSettings', x.setting)">Settings <i class="ti ti-arrow-right"></i></button></span></div>
            </div>
          </div>

          <div class="h-sec">A second Claude login</div>
          <p class="h-note">
            Run a second account in its own config dir, e.g. <code>CLAUDE_CONFIG_DIR=~/.claude-privat claude</code>
            in a separate terminal profile. Any <code>~/.claude-&lt;name&gt;</code> that has been logged in to is
            picked up when the app starts: its strips get a <b>tag</b> with the name, clicking one reopens it under
            the right login, and <b>Settings</b> can show its own PLAN and API in the header.
            <button class="h-set" @click="emit('openSettings', 'sections')">Settings <i class="ti ti-arrow-right"></i></button>
          </p>

          <div class="h-sec">Removal &amp; keeping</div>
          <p class="h-note">
            Strips never drop off on their own — a quiet one ends up in the MIA rail, however old, and
            turns <b>Dormant</b> after {{ duration(cfg.dormantHours) }} without activity.
            <button class="h-set" @click="emit('openSettings', 'dormant')">Settings <i class="ti ti-arrow-right"></i></button>
            Only <b>landed</b> strips leave the board: the newest <b>{{ cfg.landedKeep }}</b> stay, older landings
            are hidden. <button class="h-set" @click="emit('openSettings', 'landedKeep')">Settings <i class="ti ti-arrow-right"></i></button>
            A strip with a <b>note</b> always stays, landed or not.
          </p>

          <div class="h-sec">Top banners</div>
          <p class="h-note">
            A banner appears only when something needs attention: an <b>update available</b> notice (with an
            <b>Update now</b> button) and a <b>tracking-health</b> warning if the live-state pipeline degrades.
            <b>Claude service status</b> (from status.claude.com) lives in the pulse icon in the header: green is
            all good, amber degraded, red an outage; a dot marks news you haven't opened.
          </p>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.h-overlay { position: fixed; inset: 0; z-index: 62; background: rgba(6, 9, 13, 0.66); display: flex; align-items: center; justify-content: center; padding: 32px; }
.h-panel { width: min(680px, 94vw); max-height: 84vh; display: flex; flex-direction: column; background: var(--panel); border: 0.5px solid var(--border); border-radius: 12px; box-shadow: 0 18px 60px rgba(0, 0, 0, 0.5); overflow: hidden; }
.h-head { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 13px 15px; border-bottom: 0.5px solid var(--border-soft); font-size: 13px; font-weight: 600; color: var(--text-hi); }
.h-title { display: inline-flex; align-items: center; gap: 7px; }
.h-head .icon { all: unset; cursor: pointer; display: inline-flex; padding: 4px; border-radius: 6px; color: var(--text-faint); font-size: 15px; }
.h-head .icon:hover { background: rgba(255, 255, 255, 0.08); color: var(--text-dim); }
.h-body { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 15px 16px; }
.h-intro { font-size: 12.5px; line-height: 1.55; color: var(--text-dim); margin: 12px 2px 4px; }
.h-note { font-size: 12px; line-height: 1.55; color: var(--text-dim); margin: 4px 2px 0; }
.h-sec { font-size: 10px; text-transform: uppercase; letter-spacing: 0.09em; color: var(--text-faint); margin: 20px 2px 8px; padding-bottom: 5px; border-bottom: 0.5px solid var(--border-soft); }
.h-legend { display: flex; flex-direction: column; gap: 2px; }
.h-item { display: grid; grid-template-columns: 96px 1fr; gap: 12px; align-items: center; padding: 6px 2px; border-radius: 7px; }
.h-item:hover { background: rgba(255, 255, 255, 0.02); }
.h-vis { display: inline-flex; align-items: center; min-height: 18px; }
.h-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; font-size: 12px; }
.h-text b { color: var(--text-hi); font-weight: 600; }
.h-text span { color: var(--text-dim); line-height: 1.45; }

.h-spine { width: 5px; height: 26px; border-radius: 3px; flex: none; }
.hbadge { font-size: 10px; padding: 1px 6px; border-radius: 6px; white-space: nowrap; display: inline-flex; align-items: center; gap: 3px; }
.hctx { width: 18px; height: 18px; }
.hpr { display: inline-flex; align-items: center; gap: 3px; font-size: 11px; border: 0.5px solid var(--blue); color: var(--blue); border-radius: 6px; padding: 0 5px; }
.hdev { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; font-family: ui-monospace, Menlo, monospace; color: var(--green); border: 0.5px solid color-mix(in srgb, var(--green) 40%, transparent); border-radius: 6px; padding: 0 5px; }
.hdot { width: 6px; height: 6px; border-radius: 50%; background: var(--green); box-shadow: 0 0 5px color-mix(in srgb, var(--green) 70%, transparent); }
.h-ico { font-size: 15px; color: var(--text-dim); }
.h-set { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 2px; color: var(--blue); font-size: 11px; white-space: nowrap; }
.h-set:hover { text-decoration: underline; text-underline-offset: 2px; }
.h-set .ti { font-size: 11px; }
.h-note code { font-family: ui-monospace, Menlo, monospace; font-size: 11px; color: var(--text-hi); }
</style>
