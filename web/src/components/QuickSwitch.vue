<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import type { Aircraft } from "../types";
import { accountTag, laneOf, projectName } from "../format";
import { laneColors, theme } from "../theme";

const props = defineProps<{ aircraft: Aircraft[] }>();
const emit = defineEmits<{ open: [id: string]; close: [] }>();

const LANES: Record<string, { label: string; color: string; rank: number }> = {
  holding: { label: "Holding", get color() { return laneColors.holding; }, rank: 0 },
  inflight: { label: "In-flight", get color() { return laneColors.inflight; }, rank: 1 },
  parked: { label: "Parked", get color() { return laneColors.parked; }, rank: 2 },
  approach: { label: "Approach", get color() { return theme.blue; }, rank: 3 },
  hangar: { label: "Hangar", get color() { return laneColors.hangar; }, rank: 4 },
  mia: { label: "MIA", get color() { return laneColors.mia; }, rank: 5 },
  landed: { label: "Landed", get color() { return laneColors.landed; }, rank: 6 },
};
const lane = (a: Aircraft) => LANES[laneOf(a)] ?? LANES.mia;

const q = ref("");
const sel = ref(0);
const input = ref<HTMLInputElement | null>(null);
const list = ref<HTMLElement | null>(null);

// every word must appear somewhere in title, folder, branch, account or note
const items = computed(() => {
  const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
  return props.aircraft
    .map((a) => ({ a, hay: [a.title, projectName(a.project), a.branch, accountTag(a.account), a.note, a.noteTag?.name].filter(Boolean).join(" ").toLowerCase() }))
    .filter((x) => words.every((w) => x.hay.includes(w)))
    .sort((x, y) => lane(x.a).rank - lane(y.a).rank || (y.a.lastActivityAt ?? 0) - (x.a.lastActivityAt ?? 0))
    .slice(0, 50)
    .map((x) => x.a);
});
watch(q, () => (sel.value = 0));

function move(d: number) {
  const n = items.value.length;
  if (!n) return;
  sel.value = (sel.value + d + n) % n;
  void nextTick(() => list.value?.querySelector(".qs-item.on")?.scrollIntoView({ block: "nearest" }));
}
function pick(a: Aircraft | undefined) {
  if (a) emit("open", a.id);
}
function onKey(e: KeyboardEvent) {
  if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) move(1);
  else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) move(-1);
  else if (e.key === "Enter") pick(items.value[sel.value]);
  else if (e.key === "Escape") emit("close");
  else return;
  e.preventDefault();
}
onMounted(() => input.value?.focus());
</script>

<template>
  <div class="qs-back" @mousedown.self="emit('close')">
    <div class="qs" role="dialog" aria-label="Jump to a session">
      <label class="qs-in">
        <i class="ti ti-search" aria-hidden="true"></i>
        <input
          ref="input"
          v-model="q"
          type="text"
          spellcheck="false"
          autocomplete="off"
          placeholder="Jump to a session…"
          role="combobox"
          aria-expanded="true"
          aria-controls="qs-list"
          :aria-activedescendant="items[sel] ? 'qs-' + items[sel].id : undefined"
          @keydown="onKey"
        />
        <kbd>esc</kbd>
      </label>
      <ul id="qs-list" ref="list" class="qs-list" role="listbox">
        <li
          v-for="(a, i) in items"
          :id="'qs-' + a.id"
          :key="a.id"
          class="qs-item"
          :class="{ on: i === sel }"
          role="option"
          :aria-selected="i === sel"
          @mousemove="sel = i"
          @click="pick(a)"
        >
          <span class="qs-dot" :style="{ background: lane(a).color }"></span>
          <span class="qs-title">{{ a.title || "Untitled" }}</span>
          <span class="qs-meta mono">{{ [projectName(a.project), a.branch].filter(Boolean).join(" · ") }}</span>
          <span class="qs-lane" :style="{ color: lane(a).color }">{{ lane(a).label }}</span>
        </li>
        <li v-if="!items.length" class="qs-none">No session matches.</li>
      </ul>
      <div class="qs-foot"><span><kbd>↑</kbd><kbd>↓</kbd> choose</span><span><kbd>↵</kbd> open</span></div>
    </div>
  </div>
</template>

<style scoped>
.qs-back { position: fixed; inset: 0; z-index: 60; background: rgba(5, 8, 12, 0.55); display: flex; justify-content: center; align-items: flex-start; padding-top: 14vh; }
.qs { width: min(620px, calc(100vw - 32px)); background: var(--panel); border: 0.5px solid var(--border); border-radius: 12px; box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5); overflow: hidden; display: flex; flex-direction: column; max-height: 70vh; }
.qs-in { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-bottom: 0.5px solid var(--border); color: var(--text-faint); }
.qs-in input { flex: 1; min-width: 0; background: none; border: none; outline: none; color: var(--text-hi); font: inherit; font-size: 15px; }
.qs-in input::placeholder { color: var(--text-faint); }
kbd { font: 11px/1 "SF Mono", Menlo, monospace; color: var(--text-dim); border: 0.5px solid var(--border); border-radius: 4px; padding: 2px 5px; margin-left: 3px; }
.qs-list { list-style: none; margin: 0; padding: 6px; overflow-y: auto; }
.qs-item { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 8px; cursor: pointer; min-width: 0; }
.qs-item.on { background: rgba(255, 255, 255, 0.06); }
.qs-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.qs-title { color: var(--text-hi); font-size: 13px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 0 1 auto; }
.qs-meta { color: var(--text-faint); font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1 1 0; min-width: 0; }
.qs-lane { font-size: 11.5px; flex: none; }
.qs-none { padding: 14px 10px; color: var(--text-faint); font-size: 13px; }
.qs-foot { display: flex; gap: 16px; padding: 8px 14px; border-top: 0.5px solid var(--border); color: var(--text-faint); font-size: 11.5px; }
</style>
