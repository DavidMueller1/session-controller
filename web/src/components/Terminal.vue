<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { type PtyView, viewPty } from "../ptySocket";
import { hexMix, theme } from "../theme";

const props = defineProps<{ id: string; autofocus?: boolean }>();
/** live: the process runs; ended: it exited; gone: no terminal of ours for this session */
const emit = defineEmits<{ status: [s: "connecting" | "live" | "ended" | "gone"]; drawn: [] }>();

const el = ref<HTMLElement | null>(null);
let term: Terminal | null = null;
let fit: FitAddon | null = null;
let view: PtyView | null = null;
let ro: ResizeObserver | null = null;
// output seen so far: a freshly started Claude has drawn its screen once there's some
let seen = 0;
let drawn = false;
const DRAWN_BYTES = 1500;
// The pty has one size. The viewer you type in (or last focused) sets it, so another tab
// showing the same session doesn't fight over it.
let owner = false;
let sent = "";


function claimSize(force = false): void {
  if (!term || (!owner && !force)) return;
  const dims = `${term.cols}x${term.rows}`;
  if (dims === sent && !force) return;
  sent = dims;
  view?.resize(term.cols, term.rows);
}

function count(n: number): void {
  seen += n;
  if (!drawn && seen >= DRAWN_BYTES) {
    drawn = true;
    emit("drawn");
  }
}

function connect(): void {
  emit("status", "connecting");
  view = viewPty(props.id, (m) => {
    if (m.t === "s") {
      term?.reset();
      term?.write(m.d ?? "");
      seen = 0;
      count((m.d ?? "").length);
      emit("status", m.live ? "live" : "ended");
      // the viewer that just opened is the one you look at: it takes the size
      if (m.live) {
        owner = true;
        claimSize(true);
      }
    } else if (m.t === "o") {
      term?.write(m.d ?? "");
      count((m.d ?? "").length);
    } else if (m.t === "x") {
      emit("status", "ended");
    } else if (m.t === "gone") {
      emit("status", "gone");
    }
  });
}

onMounted(() => {
  term = new Terminal({
    fontFamily: '"SF Mono", Menlo, Monaco, monospace',
    fontSize: 12.5,
    lineHeight: 1.15,
    cursorBlink: true,
    scrollback: 5000,
    allowProposedApi: false,
    theme: { background: theme.bg, foreground: theme.text, cursor: theme.text, selectionBackground: hexMix(theme.blue, 30, theme.bg) },
  });
  fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon((_e, uri) => window.open(uri, "_blank", "noopener")));
  term.open(el.value!);
  // Shift+Enter inserts a newline in Claude's prompt (what /terminal-setup configures in iTerm)
  term.attachCustomKeyEventHandler((e) => {
    if (e.key === "Enter" && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (e.type === "keydown") view?.input("\x1b\r");
      return false;
    }
    return true;
  });
  term.onData((d) => {
    owner = true;
    claimSize();
    view?.input(d);
  });
  term.textarea?.addEventListener("focus", () => {
    owner = true;
    claimSize(true);
  });
  fit.fit();
  ro = new ResizeObserver(() => {
    fit?.fit();
    claimSize();
  });
  ro.observe(el.value!);
  connect();
  if (props.autofocus) term.focus();
});

onBeforeUnmount(() => {
  ro?.disconnect();
  view?.close();
  term?.dispose();
});

defineExpose({ focus: () => term?.focus() });
</script>

<template>
  <div ref="el" class="term" @mousedown="owner = true"></div>
</template>

<style scoped>
.term { flex: 1; min-height: 0; min-width: 0; padding: 6px 0 0 8px; background: var(--bg); }
.term :deep(.xterm) { height: 100%; }
.term :deep(.xterm-viewport) { background: var(--bg) !important; }
</style>
