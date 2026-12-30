<script setup lang="ts">
import { onMounted, ref } from "vue";
import type { SettingKey } from "../types";
import { CLAUDE_MARK, SC_MARK } from "../format";

const emit = defineEmits<{ close: []; openSettings: [key: SettingKey] }>();

// your own values, so the rules quote your settings rather than the defaults
const cfg = ref<{ dormantHours: number; landedKeep: number; autoLand: "off" | "merged" | "closed" }>({ dormantHours: 72, landedKeep: 20, autoLand: "off" });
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
const AUTO_LAND = { off: "never", merged: "when its PR is merged", closed: "when its session closes" };

const anatomy = [
  { n: 1, t: "Colour", d: "the lane it's in" },
  { n: 2, t: "Where it runs", d: "", hosts: true },
  { n: 3, t: "Title", d: "click for details · age = time in this state" },
  { n: 4, t: "Claude's last words", d: "? asks you · spinner works" },
  { n: 5, t: "Chips", d: "PR · dev server · account" },
  { n: 6, t: "Actions", d: "appear on hover" },
];

const actions = [
  { i: "ti-pin", t: "Note", d: "→ Parked" },
  { i: "ti-building-warehouse", t: "Hangar", d: "until a time" },
  { i: "ti-plane-arrival", t: "Land", d: "→ Landed" },
  { i: "ti-server-2", t: "Dev server", d: "start · logs" },
  { i: "ti-plane-departure", t: "Back", d: "out of the hangar" },
  { i: "ti-arrow-back-up", t: "Undo", d: "un-land" },
];

const keys = [
  { k: ["⌘", "K"], d: "Jump to any session" },
  { k: ["/"], d: "Filter the board" },
  { k: ["⌘", "click"], d: "Terminal in its own tab" },
  { k: ["⇧", "↵"], d: "New line in a terminal" },
  { k: ["esc"], d: "Close" },
];

const header = [
  { i: "ti-plus", t: "New session", d: "Claude in this app, in a fresh worktree" },
  { i: "ti-gauge", t: "PLAN", d: "weekly limit · credits" },
  { i: "ti-receipt", t: "API", d: "token cost today · month" },
  { i: "ti-activity-heartbeat", t: "Status", d: "Claude service health" },
  { i: "ti-sparkles", t: "What's new", d: "changelog" },
  { i: "ti-settings", t: "Settings", d: "view, rules, accounts, updates" },
];
</script>

<template>
  <Teleport to="body">
    <div class="h-overlay" @click.self="emit('close')">
      <div class="h-panel" role="dialog" aria-label="How the board works">
        <div class="h-head">
          <span class="h-title"><i class="ti ti-help-circle"></i> Reading the board</span>
          <button class="icon" aria-label="Close" @click="emit('close')"><i class="ti ti-x"></i></button>
        </div>

        <div class="h-body">
          <p class="h-lead">Every Claude Code session is a <b>strip</b>. It moves to the lane that matches what it's doing.</p>

          <!-- the board in miniature: where strips go, and what sends them there -->
          <div class="mb" aria-label="The board's lanes">
            <div class="mb-rail">
              <div class="mb-lane" style="--c: var(--lane-hangar)">
                <span class="mb-v">HANGAR</span>
                <div class="mb-cap"><i class="ti ti-building-warehouse"></i>put away for later</div>
                <div class="ms dim"></div>
              </div>
              <div class="mb-lane" style="--c: var(--lane-mia)">
                <span class="mb-v">MIA</span>
                <div class="mb-cap">gone quiet</div>
                <div class="ms dim"></div>
                <div class="ms dim"></div>
              </div>
            </div>
            <div class="mb-main">
              <div class="mb-lane wide" style="--c: var(--lane-inflight)">
                <span class="mb-name">IN-FLIGHT</span>
                <div class="mb-cap">Claude works</div>
                <div class="mb-row"><div class="ms"><i class="ti ti-loader-2 spin"></i></div><div class="ms"></div></div>
              </div>
              <div class="mb-mid">
                <div class="mb-lane" style="--c: var(--amber)">
                  <span class="mb-name">HOLDING</span>
                  <div class="mb-cap">waits for you · flashes</div>
                  <div class="ms flash"><i class="ti ti-help-circle"></i></div>
                </div>
                <div class="mb-lane" style="--c: var(--parked)">
                  <span class="mb-name">PARKED</span>
                  <div class="mb-cap"><i class="ti ti-pin"></i>waits, with your note</div>
                  <div class="ms parked"></div>
                </div>
              </div>
              <div class="mb-lane wide" style="--c: var(--lane-landed)">
                <span class="mb-name">LANDED</span>
                <div class="mb-cap"><i class="ti ti-plane-arrival"></i>done</div>
                <div class="mb-row"><div class="ms dim"></div><div class="ms dim"></div><div class="ms dim"></div></div>
              </div>
            </div>
          </div>
          <p class="h-small">
            Nothing vanishes: quiet strips go to MIA, <b>Dormant</b> after {{ duration(cfg.dormantHours) }}.
            The newest {{ cfg.landedKeep }} landed stay. Auto-land: {{ AUTO_LAND[cfg.autoLand] ?? AUTO_LAND.off }}.
            <button class="h-set" @click="emit('openSettings', 'autoLand')">Change <i class="ti ti-arrow-right"></i></button>
          </p>

          <div class="h-sec">A strip</div>
          <div class="an">
            <div class="an-strip">
              <div class="xs">
                <div class="xs-spine"><span class="pin" style="left: -9px; top: 30px">1</span></div>
                <div class="xs-body">
                  <div class="xs-top">
                    <span class="xs-host" v-html="SC_MARK"></span><span class="pin" style="left: -2px; top: -19px">2</span>
                    <span class="xs-title">LOD FIXES</span><span class="pin" style="left: 74px; top: -19px">3</span>
                    <span class="xs-age">4m</span>
                  </div>
                  <div class="xs-msg"><i class="ti ti-help-circle"></i>Should I also update the tests?</div>
                  <span class="pin" style="right: -24px; top: 27px">4</span>
                  <div class="xs-facts">
                    <span class="xs-pr"><i class="ti ti-git-pull-request"></i>#679</span>
                    <span class="xs-dev"><span class="dot"></span>:5173</span>
                    <span class="acct-chip"><i class="ti ti-user"></i>privat</span>
                    <span class="xs-acts"><i class="ti ti-pin"></i><i class="ti ti-building-warehouse"></i><i class="ti ti-plane-arrival"></i></span>
                    <span class="pin" style="left: 70px; bottom: -22px">5</span>
                    <span class="pin" style="right: 22px; bottom: -22px">6</span>
                  </div>
                </div>
              </div>
              <p class="h-small c"><b>Click</b> a strip to open its session.</p>
            </div>
            <ol class="an-list">
              <li v-for="a in anatomy" :key="a.n">
                <span class="pin">{{ a.n }}</span>
                <b>{{ a.t }}</b>
                <span v-if="a.hosts" class="hosts">
                  <span class="host"><span class="hs" v-html="SC_MARK"></span>this app</span>
                  <span class="host"><span class="hs" v-html="CLAUDE_MARK"></span>Claude app</span>
                  <span class="host"><i class="ti ti-terminal-2"></i>iTerm</span>
                </span>
                <span v-else>{{ a.d }}</span>
              </li>
            </ol>
          </div>

          <div class="h-sec">Actions on a strip</div>
          <div class="grid3">
            <div v-for="a in actions" :key="a.t" class="tile">
              <i class="ti" :class="a.i"></i>
              <div><b>{{ a.t }}</b><span>{{ a.d }}</span></div>
            </div>
          </div>

          <div class="h-sec">Sessions in this app</div>
          <div class="term">
            <div class="term-h">
              <span class="tdot"></span><b>LOD FIXES</b><span class="mono dim">kartenliebe · main</span>
              <span class="sp"></span>
              <span class="tb" title="Continue in iTerm"><i class="ti ti-terminal-2"></i></span>
              <span class="tb"><i class="ti ti-external-link"></i></span>
              <span class="tb"><i class="ti ti-x"></i></span>
            </div>
            <div class="term-legend">
              <span><i class="ti ti-terminal-2"></i>continue in iTerm</span>
              <span><i class="ti ti-external-link"></i>own tab</span>
              <span><i class="ti ti-x"></i>close · keeps running</span>
            </div>
          </div>
          <p class="h-small">
            Like chats in the Claude app: they stay until you land them, and open right where you left off, even after a restart.
            Bring an iTerm session in via its details → <b>Move into Session Controller</b>.
          </p>

          <div class="h-sec">Keys</div>
          <div class="keys">
            <div v-for="k in keys" :key="k.d" class="key">
              <span class="kk"><kbd v-for="c in k.k" :key="c">{{ c }}</kbd></span><span>{{ k.d }}</span>
            </div>
          </div>

          <div class="h-sec">Header</div>
          <div class="grid3">
            <div v-for="h in header" :key="h.t" class="tile">
              <i class="ti" :class="h.i"></i>
              <div><b>{{ h.t }}</b><span>{{ h.d }}</span></div>
            </div>
          </div>
          <p class="h-small">
            A second Claude login (<code>CLAUDE_CONFIG_DIR=~/.claude-privat</code>) gets its own tag
            <span class="acct-chip"><i class="ti ti-user"></i>privat</span> and, if you like, its own PLAN and API.
            <button class="h-set" @click="emit('openSettings', 'sections')">Settings <i class="ti ti-arrow-right"></i></button>
          </p>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.h-overlay { position: fixed; inset: 0; z-index: 62; background: rgba(6, 9, 13, 0.66); display: flex; align-items: center; justify-content: center; padding: 32px; }
.h-panel { width: min(720px, 94vw); max-height: 88vh; display: flex; flex-direction: column; background: var(--panel); border: 0.5px solid var(--border); border-radius: 12px; box-shadow: 0 18px 60px rgba(0, 0, 0, 0.5); overflow: hidden; }
.h-head { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 13px 15px; border-bottom: 0.5px solid var(--border-soft); font-size: 13px; font-weight: 600; color: var(--text-hi); }
.h-title { display: inline-flex; align-items: center; gap: 7px; }
.h-head .icon { all: unset; cursor: pointer; display: inline-flex; padding: 4px; border-radius: 6px; color: var(--text-faint); font-size: 15px; }
.h-head .icon:hover { background: rgba(255, 255, 255, 0.08); color: var(--text-dim); }
.h-body { flex: 1; min-height: 0; overflow-y: auto; padding: 6px 18px 20px; }
.h-lead { font-size: 13px; line-height: 1.5; color: var(--text-dim); margin: 12px 0 14px; }
.h-lead b, .h-small b { color: var(--text-hi); font-weight: 600; }
.h-small { font-size: 11.5px; line-height: 1.55; color: var(--text-faint); margin: 10px 0 0; }
.h-small.c { text-align: center; margin-top: 26px; }
.h-small code { font-family: ui-monospace, Menlo, monospace; font-size: 10.5px; color: var(--text-dim); }
.h-sec { font-size: 10px; text-transform: uppercase; letter-spacing: 0.09em; color: var(--text-faint); margin: 24px 0 10px; padding-bottom: 5px; border-bottom: 0.5px solid var(--border-soft); }
.h-set { all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 2px; color: var(--blue); font-size: 11px; white-space: nowrap; }
.h-set:hover { text-decoration: underline; text-underline-offset: 2px; }
.h-set .ti { font-size: 11px; }
.spin { display: inline-block; animation: h-spin 0.9s linear infinite; }
@keyframes h-spin { to { transform: rotate(360deg); } }

/* the board in miniature */
.mb { display: grid; grid-template-columns: 112px 1fr; gap: 8px; padding: 10px; background: var(--bg); border: 0.5px solid var(--border-soft); border-radius: 10px; }
.mb-rail, .mb-main { display: flex; flex-direction: column; gap: 8px; }
.mb-rail .mb-lane { flex: 1; }
.mb-mid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.mb-lane { position: relative; border: 0.5px solid color-mix(in srgb, var(--c) 35%, transparent); background: color-mix(in srgb, var(--c) 6%, transparent); border-radius: 8px; padding: 7px 8px 8px; display: flex; flex-direction: column; gap: 6px; }
.mb-name, .mb-v { font-size: 9.5px; letter-spacing: 0.12em; font-weight: 600; color: var(--c); }
.mb-cap { font-size: 11px; color: var(--text-dim); display: flex; align-items: center; gap: 4px; }
.mb-cap .ti { color: var(--c); font-size: 12px; }
.mb-row { display: flex; gap: 6px; }
.mb-row .ms { flex: 1; }
.ms { height: 22px; border-radius: 4px; background: var(--strip); border: 0.5px solid var(--border); border-left: 3px solid var(--c); display: flex; align-items: center; padding-left: 6px; font-size: 11px; color: var(--c); min-width: 0; }
.ms.dim { opacity: 0.6; }
.ms.parked { background: var(--strip-parked); }
.ms.flash { animation: flash 1s ease-in-out infinite; }

/* a strip, labelled */
.an { display: grid; grid-template-columns: minmax(0, 300px) 1fr; gap: 22px; align-items: center; }
.an-strip { padding: 14px 26px 0 12px; }
.xs { display: flex; background: var(--strip); border: 0.5px solid var(--border); border-radius: 8px; animation: flash 1s ease-in-out infinite; position: relative; }
.xs-spine { width: 4px; flex: none; background: var(--amber); border-radius: 8px 0 0 8px; position: relative; }
.xs-body { flex: 1; min-width: 0; padding: 7px 9px 7px; display: flex; flex-direction: column; gap: 5px; position: relative; }
.xs-top { display: flex; align-items: center; gap: 6px; position: relative; }
.xs-host { width: 12px; height: 12px; color: var(--text-dim); flex: none; }
.xs-title { font-size: 12.5px; font-weight: 600; color: var(--text-hi); }
.xs-age { margin-left: auto; font-size: 10.5px; color: var(--amber); }
.xs-msg { font: 10.5px/1.4 ui-monospace, Menlo, monospace; color: var(--amber); display: flex; gap: 4px; align-items: center; }
.xs-facts { display: flex; align-items: center; gap: 5px; position: relative; white-space: nowrap; }
.xs-pr { display: inline-flex; align-items: center; gap: 2px; font-size: 10.5px; border: 0.5px solid var(--blue); color: var(--blue); border-radius: 6px; padding: 0 4px; }
.xs-dev { display: inline-flex; align-items: center; gap: 3px; font: 10.5px ui-monospace, Menlo, monospace; color: var(--green); border: 0.5px solid color-mix(in srgb, var(--green) 40%, transparent); border-radius: 6px; padding: 0 4px; }
.xs-dev .dot { width: 5px; height: 5px; border-radius: 50%; background: var(--green); }
.xs-acts { margin-left: auto; display: inline-flex; gap: 6px; color: var(--text-dim); font-size: 13px; }
.pin { position: absolute; width: 15px; height: 15px; border-radius: 50%; background: var(--blue); color: #0c1016; font: 700 9.5px/15px Inter, system-ui, sans-serif; text-align: center; flex: none; z-index: 1; }
.an-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 7px; font-size: 12px; }
.an-list li { display: flex; align-items: center; gap: 8px; color: var(--text-faint); flex-wrap: wrap; }
.an-list .pin { position: static; }
.an-list b { color: var(--text-hi); font-weight: 600; }
.hosts { display: inline-flex; gap: 10px; flex-wrap: wrap; }
.host { display: inline-flex; align-items: center; gap: 4px; color: var(--text-dim); }
.hs { width: 12px; height: 12px; display: inline-block; }
.hs :deep(svg), .xs-host :deep(svg) { width: 100%; height: 100%; }

/* icon tiles */
.grid3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
.tile { display: flex; align-items: center; gap: 9px; padding: 8px 10px; border: 0.5px solid var(--border-soft); border-radius: 8px; min-width: 0; }
.tile > .ti { font-size: 17px; color: var(--text-dim); flex: none; }
.tile div { display: flex; flex-direction: column; min-width: 0; font-size: 12px; }
.tile b { color: var(--text-hi); font-weight: 600; }
.tile span { color: var(--text-faint); font-size: 11px; }

/* the terminal header */
.term { border: 0.5px solid var(--border); border-radius: 8px; overflow: hidden; }
.term-h { display: flex; align-items: center; gap: 8px; padding: 8px 10px; background: #0c1016; font-size: 12px; color: var(--text-hi); }
.term-h .dim { color: var(--text-faint); font-size: 11px; }
.tdot { width: 7px; height: 7px; border-radius: 50%; background: var(--amber); }
.sp { flex: 1; }
.tb { width: 22px; height: 22px; display: inline-flex; align-items: center; justify-content: center; color: var(--text-dim); border-radius: 5px; background: rgba(255, 255, 255, 0.05); }
.term-legend { display: flex; justify-content: flex-end; gap: 16px; padding: 6px 10px; font-size: 11px; color: var(--text-faint); border-top: 0.5px solid var(--border-soft); flex-wrap: wrap; }
.term-legend .ti { margin-right: 4px; color: var(--text-dim); }

/* keys */
.keys { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 6px 16px; }
.key { display: flex; align-items: center; gap: 10px; font-size: 12px; color: var(--text-dim); }
.kk { display: inline-flex; gap: 3px; min-width: 64px; }
kbd { font: 11px/1 "SF Mono", Menlo, monospace; color: var(--text-hi); background: rgba(255, 255, 255, 0.05); border: 0.5px solid var(--border); border-bottom-width: 1.5px; border-radius: 4px; padding: 3px 6px; }

@media (max-width: 640px) {
  .an { grid-template-columns: 1fr; }
  .grid3 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .mb { grid-template-columns: 84px 1fr; }
}
@media (prefers-reduced-motion: reduce) {
  .spin, .ms.flash, .xs { animation: none; }
}
</style>
