# Run Claude sessions inside Session Controller — design

**Date:** 2026-12-21
**Status:** approved concept, pre-implementation
**Author:** David Müller (with Claude)

## Goal

Work with Claude sessions directly in Session Controller, the way the Claude Desktop app does,
but with our board around it: click a strip and the session opens right there. Cmd-click or
middle-click a strip and it opens in a new browser tab.

## Non-goals (for now)

- **No custom chat UI.** We run the real `claude` CLI in a terminal. A custom UI built on the
  Agent SDK would mean rebuilding rendering, permissions, slash commands and plan mode. Agent SDK
  products are also not allowed to use the claude.ai subscription login without approval.
- **No attaching to sessions already running in iTerm/PhpStorm.** Their TTY belongs to another
  app. We can only hand a session over by resuming it here once it has ended there.

## Architecture

```
browser tab / popover ──ws /pty/<sid>──▶ backend (Fastify) ──unix socket──▶ pty-host ──node-pty──▶ claude
       xterm.js                           auth, routing                     long-lived,          (real CLI)
                                                                            owns the PTYs
```

### pty-host: a separate, long-lived process

Every push to `main` restarts the backend through the self-update. If the backend owned the
PTYs, every update would kill everyone's running sessions. So the PTYs live in their own small
Node process, `src/ptyHost.ts`:

- **Start:** the backend starts it detached when it is not already running. It talks over
  `$SUPPORT/pty.sock`, which is mode 0600.
- **Survives restarts:** it keeps running through backend restarts and app updates. It only quits
  when the last session has ended and no backend has been connected for a while.
- **Per session:** it keeps a node-pty, a scrollback ring buffer (about 2 MB) and its list of
  subscribers. A new viewer gets the buffer replayed first, then live output.
- **Updates:** after an update the backend checks the pty-host's protocol version. If it is
  outdated and still holds sessions, the backend keeps using it and swaps it once it is empty.
  The protocol stays minimal: spawn, attach, input, resize, kill and list.
- **Crash fallback:** if the pty-host dies anyway, the sessions are only stopped, not lost. The
  strip offers "Resume here", which runs `claude --resume <id>` because the transcript is intact.

tmux would solve persistence too, but it isn't installed and would become a new install
dependency for colleagues.

### Spawning

- Command: `$SHELL -l -c 'exec claude --session-id <uuid> [--name <callsign>]'`. A login shell
  gives the user's real PATH, because the app's GUI PATH lacks it (see the self-update PATH
  issue). We pick `--session-id` ourselves, so the PTY maps to the session without any guessing.
- Resume: `claude --resume <id>`. It runs in the registry cwd (the process start dir), as the
  iTerm layout restore already does.
- Env: the same scrub as `src/open.ts` (`CLAUDE_CODE_*` and `CLAUDECODE` removed) plus
  `TERM=xterm-256color` and `COLORTERM=truecolor`. If the account has its own
  `CLAUDE_CONFIG_DIR`, we pass that too.
- Hooks, the registry and transcripts keep working unchanged, because this is plain Claude Code.
  The engine only learns one new fact: `host: "app"` for sessions whose pid the pty-host owns.
  That fact decides click behaviour and the "Focus window" action.
- When Claude exits, the PTY ends. The tab shows "Session ended" with Resume and Close buttons.

### Security (must have)

A WebSocket that runs commands on the user's Mac must not be reachable by other websites.
Browsers do not apply CORS to WebSockets: any page could open `ws://127.0.0.1:4317/pty/...`.

- `/pty/*` only accepts our own origin (`127.0.0.1`/`localhost` on the app port or the Vite dev
  port) and rejects a missing `Origin`. Browsers can't forge that header.
- The `Host` header must be ours too, which stops DNS rebinding (`evil.example` resolving to
  `127.0.0.1`).
- The REST calls that start sessions require JSON bodies, which a cross-site form can't send
  without a CORS preflight that we never answer. They also reject foreign origins.
- The server stays bound to `127.0.0.1`, as it is today.

## Web UI

### Route `/s/<sessionId>`

A full-page terminal (xterm.js with the fit, web-links and unicode11 addons) under a slim strip
header: callsign, state badge, context ring, and the actions Land, Detach and Open in iTerm. The
SPA fallback already serves `index.html` for unknown paths. `main.ts` picks the view based on
`location.pathname`, with no router dependency.

What the page shows depends on where the session is:

| Session is… | `/s/<id>` shows |
|---|---|
| running in the app | live terminal |
| ended / closed | the transcript tail plus a "Resume here" button |
| running in iTerm/PhpStorm | "Running in iTerm" with a "Focus there" button. Takeover is in phase 2. |

### Click behaviour (the Cmd-click requirement)

Only strips whose session runs in the app become links. A strip qualifies when the session was
started here or moved here. Its root becomes `<a class="strip" href="/s/<id>">`. iTerm and
PhpStorm strips stay exactly as they are today. For a link strip, the browser's native
behaviour comes for free:

- **Cmd-click, middle-click, or right-click → "Open in New Tab":** the browser opens `/s/<id>`
  in a new tab. We do not interfere: no `preventDefault` when `metaKey`, `ctrlKey` or `shiftKey`
  is set or `button === 1`.
- **Plain click:** `preventDefault`, then the session opens in the terminal panel next to the
  board (see below).
- **Inside the menu-bar popover/overlay (WKWebView):** a Cmd-click or middle-click there
  already lands in `createWebViewWith`, which opens the URL in the default browser. That means a
  new browser tab, the same result.

Buttons and inputs inside the strip keep `@click.stop`. Nested `<a>` elements are not allowed,
so the PR link and similar ones become buttons.

### Terminal panel next to the board

A plain click on an in-app strip opens a resizable panel on the right with the same terminal
component. The board stays visible next to it. To make room, the board gets narrower: the
Holding lane can shrink, and the default screen size has spare width beside the board.
Cmd+1…9 or arrow keys switch between sessions (phase 2).

### Multiple viewers

The same session can be open in several tabs at once. All of them see the output and all of
them can type. The terminal size follows the viewer that last typed or focused, as VS Code does.
The other tabs render with that size and may look cropped until they get focus.

### Terminal details to get right

- Shift+Enter sends `ESC CR`, which Claude treats as a newline. This matches what
  `/terminal-setup` configures in iTerm.
- Browser shortcuts: Cmd+W, Cmd+T and Cmd+L stay with the browser, Ctrl+… goes to the terminal.
  In the app's own window we can catch Cmd+W.
- Pasting images: Claude reads the clipboard itself (Ctrl+V), and that works because the
  process runs locally. Dropping a file onto the terminal inserts its path.
- Links: web-links handles URLs. A Cmd-click on a `path:line` opens PhpStorm through the
  existing opener.
- Fonts and colours come from our theme, with a monospace font that has good box-drawing glyphs.

## Starting sessions

The board gets a "New session" button with a picker. It offers the known projects from the
registry and transcripts, and an optional callsign and account. That gives a new UUID, a spawn,
a strip, and the terminal opens. Resuming works from any ended strip and from the iTerm layout
banner, which can offer "reopen in app" as a second target.

## Phases

1. **Core:** the pty-host, `/pty/<sid>` with the security checks, the `/s/<id>` page, strip
   links with Cmd-click and middle-click, the terminal panel next to a narrower board, Resume
   here, and New session.
2. **Board integration:** keyboard switching, the "Move into app" handoff from iTerm (end there,
   resume here) and `host: "app"` across the engine.
3. **Our own layers on top:** for example an approval bar driven by the `needs-input` hook
   state, a diff viewer for the session's changes, and quick replies.

Effort: phase 1 takes about 3–5 days, phase 2 about 2 days. Phase 3 is open-ended.

## Decisions (2026-12-21)

1. The terminal lives in browser tabs (`/s/<id>`), not in a native window.
2. A plain click on an in-app strip opens the terminal panel next to the board. The board gets
   narrower to make room, starting with the Holding lane.
3. iTerm→app handoff ("Move into app") comes in phase 2.
4. The feature is on for everyone, with no setting. Only strips of sessions started in or moved
   into the app become links; everything else behaves as it does today.
