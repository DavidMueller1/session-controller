<script setup lang="ts">
import { computed, onMounted, watchEffect } from "vue";
import TerminalPanel from "./components/TerminalPanel.vue";
import { useBoard } from "./useBoard";
import { setTermMode } from "./appTerm";

// One session full-page at /s/<id> — what a Cmd-click or middle-click on a strip opens.
const props = defineProps<{ id: string }>();
setTermMode("page");
const { aircraft, start } = useBoard({ notify: false });
onMounted(start);

const a = computed(() => aircraft.value.find((x) => x.id === props.id) ?? null);
watchEffect(() => {
  document.title = `${a.value?.title || "Session"} · Session Controller`;
});
</script>

<template>
  <TerminalPanel :id="id" :aircraft="a" page />
</template>
