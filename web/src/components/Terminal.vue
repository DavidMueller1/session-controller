<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";

const props = defineProps<{ id: string; autofocus?: boolean }>();
/** live: the process runs; ended: it exited; gone: no terminal of ours for this session */
const emit = defineEmits<{ status: [s: "connecting" | "live" | "ended" | "gone"] }>();

const el = ref<HTMLElement | null>(null);
let term: Terminal | null = null;
let fit: FitAddon | null = null;
let ws: WebSocket | null = null;
let ro: ResizeObserver | null = null;
let retry: ReturnType<typeof setTimeout> | null = null;
let closed = false;
let final = false;
// The pty has one size. The viewer you type in (or last focused) sets it, so another tab
// showing the same session doesn't fight over it.
let owner = false;
let sent = "";

const send = (m: unknown) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));

function claimSize(force = false): void {
  if (!term || (!owner && !force)) return;
  const dims = `${term.cols}x${term.rows}`;
  if (dims === sent && !force) return;
  sent = dims;
  send({ t: "r", cols: term.cols, rows: term.rows });
}

function connect(): void {
  if (closed) return;
  emit("status", "connecting");
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const sock = new WebSocket(`${proto}://${location.host}/pty/${encodeURIComponent(props.id)}`);
  ws = sock;
  sock.onmessage = (e) => {
    const m = JSON.parse(e.data as string) as { t: string; d?: string; live?: boolean; code?: number | null };
    if (m.t === "s") {
      term?.reset();
      term?.write(m.d ?? "");
      final = !m.live;
      emit("status", m.live ? "live" : "ended");
      // the viewer that just opened is the one you look at: it takes the size
      if (m.live) {
        owner = true;
        claimSize(true);
      }
    } else if (m.t === "o") {
      term?.write(m.d ?? "");
    } else if (m.t === "x") {
      final = true;
      emit("status", "ended");
    } else if (m.t === "gone") {
      final = true;
      emit("status", "gone");
    }
  };
  // the backend restarts on every update; the terminal itself lives on in the pty-host
  sock.onclose = () => {
    if (ws === sock && !closed && !final) retry = setTimeout(connect, 1000);
  };
}

onMounted(() => {
  term = new Terminal({
    fontFamily: '"SF Mono", Menlo, Monaco, monospace',
    fontSize: 12.5,
    lineHeight: 1.15,
    cursorBlink: true,
    scrollback: 5000,
    allowProposedApi: false,
    theme: { background: "#0c1016", foreground: "#d7dde5", cursor: "#d7dde5", selectionBackground: "#2c3a4d" },
  });
  fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon((_e, uri) => window.open(uri, "_blank", "noopener")));
  term.open(el.value!);
  // Shift+Enter inserts a newline in Claude's prompt (what /terminal-setup configures in iTerm)
  term.attachCustomKeyEventHandler((e) => {
    if (e.key === "Enter" && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      if (e.type === "keydown") send({ t: "i", d: "\x1b\r" });
      return false;
    }
    return true;
  });
  term.onData((d) => {
    owner = true;
    claimSize();
    send({ t: "i", d });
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
  closed = true;
  if (retry) clearTimeout(retry);
  ro?.disconnect();
  ws?.close();
  term?.dispose();
});

defineExpose({ focus: () => term?.focus() });
</script>

<template>
  <div ref="el" class="term" @mousedown="owner = true"></div>
</template>

<style scoped>
.term { flex: 1; min-height: 0; min-width: 0; padding: 6px 0 0 8px; background: #0c1016; }
.term :deep(.xterm) { height: 100%; }
.term :deep(.xterm-viewport) { background: #0c1016 !important; }
</style>
