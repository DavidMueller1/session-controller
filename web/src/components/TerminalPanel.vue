<script setup lang="ts">
import { computed, ref, watch } from "vue";
import Terminal from "./Terminal.vue";
import type { Aircraft } from "../types";
import { STATE, projectName } from "../format";
import { moveHere, openInIterm, resumeHere, sessionUrl } from "../appTerm";

const props = defineProps<{ id: string; aircraft?: Aircraft | null; page?: boolean }>();
const emit = defineEmits<{ close: [] }>();

const status = ref<"connecting" | "live" | "ended" | "gone">("connecting");
// bumped to remount the terminal once the session was started again
const gen = ref(0);
const busy = ref(false);
// Claude was just started again and hasn't drawn its screen yet: resuming a long conversation takes a while
const starting = ref(false);
const error = ref<string | null>(null);
// An app session is a conversation, not a process: opening one whose process is gone (closed,
// app quit, restart) resumes it right away. One you close while watching it waits for "Continue".
let sawLive = false;
let autoTried = false;
watch(
  () => props.id,
  () => {
    error.value = null;
    status.value = "connecting";
    sawLive = false;
    autoTried = false;
    starting.value = false;
  },
);
function onStatus(s: typeof status.value) {
  status.value = s;
  if (s === "live") sawLive = true;
  if (s === "ended" || s === "gone") starting.value = false;
}
watch(
  [status, () => props.aircraft?.inApp],
  ([s, inApp]) => {
    if ((s === "ended" || s === "gone") && inApp && !sawLive && !autoTried) {
      autoTried = true;
      void resume();
    }
  },
);

// a session that ended before its first prompt drops off the board: keep showing its name
const lastTitle = ref<string | null>(null);
watch(
  () => props.aircraft?.title,
  (t) => t && (lastTitle.value = t),
  { immediate: true },
);
const title = computed(() => props.aircraft?.title || lastTitle.value || "Session");
const meta = computed(() => (props.aircraft ? STATE[props.aircraft.state] : null));

const moving = ref(false);
async function toIterm() {
  moving.value = true;
  error.value = await openInIterm(props.id);
  moving.value = false;
  if (!error.value) emit("close");
}

async function resume() {
  busy.value = true;
  error.value = await (props.aircraft?.runsElsewhere ? moveHere(props.id, false) : resumeHere(props.id, false));
  busy.value = false;
  if (!error.value) {
    starting.value = true;
    gen.value++;
  }
}
</script>

<template>
  <section class="tp" :class="{ page }">
    <header class="tp-h">
      <span class="tp-dot" :style="{ background: meta?.color ?? 'var(--text-faint)' }"></span>
      <span class="tp-title">{{ title }}</span>
      <span v-if="aircraft?.project" class="tp-proj mono" :title="aircraft.project">{{ projectName(aircraft.project) }}</span>
      <span v-if="aircraft?.branch" class="tp-proj mono" :title="aircraft.branch"><i class="ti ti-git-branch"></i> {{ aircraft.branch }}</span>
      <span v-if="meta" class="tp-state" :style="{ color: meta.color }">{{ meta.label }}</span>
      <span class="tp-sp"></span>
      <button v-if="aircraft?.inApp" class="tp-btn" :disabled="moving || aircraft.state === 'working'" :title="aircraft.state === 'working' ? 'Continue in iTerm (once Claude waits for you)' : 'Continue in iTerm (ends it here)'" aria-label="Continue in iTerm" @click="toIterm"><i :class="moving ? 'ti ti-loader-2 spin' : 'ti ti-terminal-2'"></i></button>
      <a v-if="!page" class="tp-btn" :href="sessionUrl(id)" target="_blank" title="Open in a new tab"><i class="ti ti-external-link"></i></a>
      <a v-else class="tp-btn" href="/" title="Back to the board"><i class="ti ti-layout-board"></i></a>
      <button v-if="!page" class="tp-btn" aria-label="Close terminal" title="Close (the session keeps running)" @click="emit('close')"><i class="ti ti-x"></i></button>
    </header>
    <div class="tp-body">
      <Terminal :id="id" :key="id + ':' + gen" autofocus @status="onStatus" @drawn="starting = false" />
      <div v-if="starting" class="tp-starting" role="status"><i class="ti ti-loader-2 spin"></i>Resuming the conversation…</div>
    </div>
    <div v-if="status === 'ended' || status === 'gone'" class="tp-end">
      <span v-if="busy && aircraft?.inApp">Picking the conversation back up…</span>
      <span v-else-if="aircraft?.inApp">Claude was closed. The conversation stays here.</span>
      <span v-else>{{ status === "ended" ? "Session ended." : "This session isn't running in Session Controller." }}</span>
      <button class="tp-resume" :disabled="busy" @click="resume">
        <i class="ti ti-player-play"></i>{{ busy ? "Starting…" : aircraft?.inApp ? "Continue" : aircraft?.runsElsewhere ? "Move here" : "Resume here" }}
      </button>
      <span v-if="error" class="tp-err">{{ error }}</span>
    </div>
    <div v-else-if="error" class="tp-end"><span class="tp-err">{{ error }}</span></div>
  </section>
</template>

<style scoped>
.tp { display: flex; flex-direction: column; min-height: 0; min-width: 0; background: var(--bg); border: 0.5px solid var(--border); border-radius: 10px; overflow: hidden; }
.tp.page { border: none; border-radius: 0; height: 100dvh; }
.tp-h { flex: none; display: flex; align-items: center; gap: 8px; padding: 7px 10px; background: var(--panel); border-bottom: 0.5px solid var(--border); font-size: 12px; }
.tp-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.tp-title { font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tp-proj { color: var(--text-faint); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.tp-state { font-size: 11px; white-space: nowrap; }
.tp-sp { flex: 1; }
.tp-btn { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 6px; border: none; background: none; color: var(--text-faint); cursor: pointer; text-decoration: none; font-size: 14px; }
.tp-btn:disabled { opacity: 0.4; cursor: default; }
.tp-btn .spin { display: inline-block; animation: tp-spin 0.9s linear infinite; }
.tp-btn:hover { background: rgba(255, 255, 255, 0.06); color: var(--text); }
.tp-body { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
.tp-body > :deep(.term) { flex: 1; min-height: 0; }
.tp-starting { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; gap: 8px; background: var(--bg); color: var(--text-faint); font-size: 13px; }
.tp-starting .spin { display: inline-block; animation: tp-spin 0.9s linear infinite; }
@keyframes tp-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .tp-starting .spin { animation: none; } }
.tp-end { flex: none; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 12px; border-top: 0.5px solid var(--border); background: var(--panel); font-size: 12px; color: var(--text-faint); }
.tp-resume { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: 6px; border: 0.5px solid var(--green); background: none; color: var(--green); cursor: pointer; font-size: 12px; }
.tp-resume:disabled { opacity: 0.6; cursor: default; }
.tp-err { color: var(--red); }
</style>
