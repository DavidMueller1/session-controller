# Changelog

What's new in Session Controller — newest first. Surfaced in-app under **What's new**.
Each entry is tagged with the build it shipped in (the number in the version stamp).

## Build 212 — 2026-12-30
- Settings → Colours: pick your own colours for the background, panels, strips, taxiways, text, every lane and the accents. Changes show right away; each colour resets on its own, or all at once.
- Settings are now sorted into sections (General, Sessions, Park tags, Colours, Accounts, Dev servers, App) instead of one long page. Each account shows its Plan and API switches in its own row, and repos under Dev servers fold open on click, with what they change at a glance.

## Build 211 — 2026-12-30
- "New session" opens its folder list at once instead of "Looking through your folders…" for several seconds; the list refreshes in the background.

## Build 210 — 2026-12-30
- Park tags: when you add a note, tags like Review sit right under the field. Click one and the strip is parked with that tag; or write a note as before. "+ Tag" or typing just #QA makes a new tag. Tags show in colour on the strip and ⌘K finds them. Manage names, colours and order in Settings → Park tags.

## Build 209 — 2026-12-30
- The Landed lane shows the strip you landed last first, instead of sorting by last activity.

## Build 208 — 2026-12-30
- Re-running the installer now also stops a server an older version left running, so the new version actually starts (no more old version number and an update banner that never goes away).

## Build 207 — 2026-12-30
- Installing over an app in /Applications that belongs to another user no longer fails: the installer asks for your password once to take it over, or installs to ~/Applications instead. Updates then keep that copy current.

## Build 206 — 2026-12-29
- A dev server with helper processes (Nuxt with Cloudflare workers, …) counts as one server on its strip instead of one per internal port.

## Build 205 — 2026-12-29
- Dev servers started anywhere (a terminal, Claude's Bash tool) can now be stopped from the strip's dev menu, one by one or all at once.
- Landing a strip whose dev server nobody else uses asks whether to shut it down too.
- Dev servers still running for landed strips show in a quiet line under the Landed lane, with "Stop all".
- Dev servers are now found in project folders that aren't git repos too.

## Build 204 — 2026-12-28
- A new Help (?): the board in miniature shows which lane a strip goes to and why, a labelled strip explains what's on it, and actions, keys and the header are icons with a few words each.

## Build 203 — 2026-12-28
- ⌘K jumps to any session: type part of its name, folder, branch or note and press Enter to open it. Works from inside a terminal too.
- New button in the terminal header: continue a Session Controller session in iTerm. Handy if the terminal here ever misbehaves; it ends the session here first, so it never runs twice.

## Build 202 — 2026-12-28
- Folding or unfolding the left rail no longer closes the open terminal.

## Build 201 — 2026-12-28
- Switching between sessions in the terminal dock is instant again: all terminals of a page share one connection, so the browser no longer holds a switch back for seconds.
- Opening a session whose Claude was closed shows "Resuming the conversation…" until Claude has drawn its screen, instead of an empty terminal.

## Build 200 — 2026-12-28
- A session whose subagent you interrupted no longer stays In-flight with "1 subagent running" after its turn ends: it waits for you in Holding.

## Build 199 — 2026-12-25
- /clear (or /resume of another conversation) in a session running in Session Controller no longer leaves a second strip behind: the conversation it replaced lands. /branch still keeps the original as its own strip.

## Build 198 — 2026-12-22
- The spinner on a working strip spins again.

## Build 197 — 2026-12-22
- A strip that gets a new lane while it's still taxiing no longer jumps to its first destination: heading the same way it simply turns off towards the new one, otherwise it brakes, turns around and taxis back.

## Build 196 — 2026-12-22
- Hangar: besides the presets you can pick your own date and time for a session to come back on the board. When it comes back now reads in full on the strip ("Back at 16:00", "Back Tue 09:00"), where the note goes, or right under the note if it has one.
- Folding and unfolding the left rail (Hangar and MIA) now slides smoothly, with the taxiways and lanes following along.
- Holding strips that need you flash again (broken in build 195).

## Build 195 — 2026-12-22
- Smoother taxiing: a strip changing lanes now fills with its lane colour from its edge and rolls off as a coloured marker, follows the taxiways' curves (slowing into each turn) and pulls the colour back into its edge on arrival. Long trips across the board no longer drag. While Hangar and MIA are folded away, a strip heading there hops off the taxiway into their label like a dive into water (and pops back out of it when it leaves).
- Strips no longer flicker or jump right after changing lanes.

## Build 194 — 2026-12-22
- Hangar: put a session away for later with the warehouse button on its strip, instead of parking it with a "Pause" note. It sits in its own list above MIA and comes back on its own: at the time you picked (in an hour, tomorrow 9:00, Monday 9:00), as soon as it runs again, or with the plane button. A session running in Session Controller closes its terminal while it's in the hangar; opening it picks the conversation back up.

## Build 193 — 2026-12-22
- New session lists only your repos, not each of their worktrees: a repo you worked on in a worktree shows up as the repo itself, and a new session there gets its own fresh worktree. To continue in a particular folder, use Browse….

## Build 192 — 2026-12-22
- A strip changing lanes now fades from its old lane's colour to the new one on its way, instead of switching colour as it leaves.

## Build 191 — 2026-12-22
- Account tags (like "privat") are now filled tags with a person icon, on strips, in the header and in Settings, so they no longer look like a merged PR.
- The MIA rail folds and unfolds with a click anywhere along its height, with arrows right above and below its label; a click on the label itself opens all MIA strips.
- Smaller polish: the note's ✕ has a round hover in the note colour and sits centred.

## Build 190 — 2026-12-22
- Sessions from the Claude desktop app can move into Session Controller: archive one in the Claude app, then choose "Move into Session Controller" in its details. While it's still in the Claude app's list, the button asks you to archive it first.
- The outline of the selected strip is now even all the way round (its corners looked thicker).
- Strips no longer show a dev-server port that is really Claude Code's own (newer Claude versions listen on a local port in the session's folder, so almost every strip showed one).
- On narrow strips the buttons stay inside: PR and port chips fade out instead. Commands in the message line drop their leading `cd …` and show your home folder as ~.

## Build 189 — 2026-12-21
- Strips redesigned: every strip has the same three lines. The first shows where it runs, its name and how long it has been in its state. The second shows what Claude is doing right now, or the last thing it told or asked you (a note, if you added one, comes first). The third shows its PR, dev server and account. The buttons (note, dev, land, undo) appear when you hover a strip. A merged PR keeps "land" visible instead of an extra Approach badge.
- An update that can't replace the menu-bar app (for example because it was once installed with sudo) still updates everything else instead of rolling back.

## Build 188 — 2026-12-21
- Run Claude right inside Session Controller: **+** in the header opens the setup next to the board. Search your repos and worktrees, or browse for any folder. A repo gets a fresh worktree and branch automatically (name the branch or leave it to wt-MMDD-HHMMSS); an existing worktree is continued in. The session's terminal then opens in the same place. ⌘-click or middle-click its strip to open it in its own browser tab. The right side stays reserved for it; turn that off in Settings ("Run sessions in Session Controller").
- Sessions running here work like conversations in the Claude desktop app: they stay on the board until you land them, even after Claude, the app or your Mac was closed, and opening one picks it right back up. They keep running while Session Controller updates or restarts; quitting it closes the ones waiting for you, while ones still working finish in the background.
- Move a session into Session Controller: open its details and choose "Move into Session Controller". A running iTerm session is ended there (its pane closes) and continues here, as long as Claude is waiting for you. A closed one simply continues here.
- A small icon on each strip shows where its session runs: Session Controller, iTerm, the Claude desktop app or your IDE.
- Tidier strips: no more "Parked" and "Needs you" badges (the lane says so) and no context ring. Repo and branch moved into the session's panel, the note sits right above the buttons, and status badges like Approach or Dormant moved to the bottom right. Strips are shorter, so more fit in each lane.
- The MIA rail folds away with the arrow at its top.
- Claude's service status moved from the banner into an icon in the header: its colour shows the state (green, amber, red), a dot marks news you haven't opened, and a click shows the details. "Buy me a coffee" moved to the bottom of Settings.
- Settings lists your Claude accounts with who each is logged in as. "Add account" creates a new one (its own ~/.claude-<name>), wires the hooks and opens Claude next to the board for the login; it's tracked right away, no restart. "Switch login…" opens the same for an existing account.

## Build 187 — 2026-12-04
- A server Claude starts in the background after a build (like a local BFF) no longer keeps its strip In-flight.

## Build 186 — 2026-11-19
- Sessions reopened together (like restoring the iTerm layout) show up right away instead of staying closed until you type in them.

## Build 185 — 2026-11-10
- **iTerm layout** (Settings, on by default): the board remembers your iTerm windows, tabs and splits. After iTerm or your Mac restarts, a banner offers to reopen them the same way — Claude tabs resume their session, other tabs open a shell in their folder. Preview lets you pick which tabs come back.

## Build 184 — 2026-11-10
- Terminals and apps the board opens no longer inherit Claude Code's session environment, so sessions started there keep saving their transcripts.

## Build 183 — 2026-11-09
- Since Claude Code 2.1.319, strips no longer stay In-flight for up to 15 minutes after a turn ends.

## Build 182 — 2026-11-09
- **Reopen after /branch** (Settings, off by default): when you branch a session in iTerm or Terminal, the original reopens in a new tab next to the fork.
- Clicking a strip whose session runs in iTerm jumps to its exact tab again, and a closed iTerm tab reopens.

## Build 181 — 2026-11-09
- Strips no longer flash In-flight on their own while a session waits on you: the recap Claude writes after a while and its compaction while idle no longer count as activity.

## Build 180 — 2026-11-02
- A session waiting on background work after its turn (a CI check it polls, a test run, a slow tool call, a subagent) stays **In-flight** until that work reports back, instead of flashing "Needs you". A dev server or watcher left running in the background doesn't count (thanks, Max).
- **Auto-land** can now also land strips once their session is closed (terminal exited, or archived in the desktop app): Settings → Auto-land when → Never / PR merged / Session closed.
- A scheduled-task run from the desktop app wraps up when it ends instead of waiting on you.

## Build 173 — 2026-11-02
- Easier on the battery: desktop-app sessions are found without walking their whole folder tree every few seconds (thanks, Tim). If Claude changes where it keeps them, the board falls back to a full scan and shows a banner.

## Build 172 — 2026-11-02
- Much lighter on the Mac: the dev-server scan no longer starts a `git` process every few seconds for each folder that isn't a git repository (Cowork folders, your home folder), and it skips older landings that aren't shown.

## Build 171 — 2026-10-19
- A session you split with `/branch` keeps its own strip; the branch no longer replaces it.

## Build 170 — 2026-10-19
- **Strips no longer drop off after 5 days.** Only landed strips leave the board: the newest 20 landings stay (10–100 in Settings). Sessions that had already dropped off are marked landed once, so the board looks the same after the update.
- Strips now go **Dormant** after 3 days without activity (was 1 day); pick 8 hours to 1 week in Settings.
- **Help** quotes your own settings and links straight to them.

## Build 169 — 2026-10-19
- Clicking a strip now jumps straight to its session; click the strip's title for the details.

## Build 168 — 2026-10-19
- Renamed sessions keep their `/rename` title after they go quiet, instead of falling back to the auto-generated one.

## Build 167 — 2026-10-09
- **A second Claude login** (a `~/.claude-<name>` config dir, e.g. run via `CLAUDE_CONFIG_DIR` in its own terminal profile) is tracked too: its strips carry a tag with its name, and Settings can show its own PLAN and API in the header.

## Build 166 — 2026-10-06
- Renaming a session while Claude is working no longer leaves its strip stuck In-flight after the turn ends.

## Build 165 — 2026-10-06
- **Auto-land** (Settings): strips land on their own once their PR is merged. Unlanding still works as before: by hand, or automatically when the session starts working again.

## Build 164 — 2026-10-05
- Clicking a desktop-app session now opens exactly that session in the Claude app, instead of just bringing the app to the front.

## Build 163 — 2026-10-05
- The header clock is now a split-flap display, in 24-hour time.

## Build 162 — 2026-10-01
- **Plan usage** in the header: see how much of your Claude plan's weekly limit is used, next to any extra credits, and the cost displays are now labelled **API**. Without a plan, the section gets a NO PLAN sticker. Either section can be hidden in Settings.
- Lane counts moved from the header onto the lane names.

## Build 161 — 2026-09-28
- Sturdier session tracking: a turn that fails on a rate limit or API error now shows **Needs you** instead of staying In-flight, login and quota notifications no longer make a strip flash, and resumed sessions come back right away.

## Build 160 — 2026-09-28
- Approving a permission prompt now moves a strip back to In-flight right away, instead of it flashing until Claude's next step.

## Build 155 — 2026-09-28
- **Costs now include Claude Opus 5.5 sessions**, which were previously counted as $0 and marked with `*`.

## Build 154 — 2026-09-28
- **Search** — type in the header's scratchpad (or press `/`) to show only the strips whose title, branch, or folder matches.

## Build 153 — 2026-09-17
- **Board lanes scroll now** — every lane holds any number of strips (In-flight/Landed scroll sideways, the rest vertically), with a soft edge-fade where there's more; click a lane's name to see everything in it as a grid.

## Build 151 — 2026-09-16
- **Reopen a closed session** — click a strip whose terminal tab you've closed and it comes back, resuming right where it left off.

## Build 147 — 2026-09-14
- **Cost tracking** — the header shows what you've spent **today** and **this month**, and each strip's detail view breaks down that session's cost and tokens. It's the API-equivalent value of the tokens (on a subscription, what the work *would* have cost — not billed); a `*` marks a figure that's still a lower bound.
- Strips now show the **model** the session ran on.

## Build 146 — 2026-09-08
- Performance: lighter board updates (unchanged strips no longer re-render) and less idle CPU.

## Build 141 — 2026-09-04
- Overlay rail: hovering now reveals **all** strips at once, and a new **pin** keeps the rail open after your cursor leaves.
- Fixed: the overlay rail no longer needs toggling off/on after an update — it restores itself once the server is back.

## Build 140 — 2026-09-04
- ✋ Give the logo a high five and keep an eye on the sky.

## Build 132 — 2026-09-03
- The menu-bar menu is now minimal — just **Restart** and **Quit** on right-click (so Quit is always one click away). Its old controls moved into the app under **Settings → App**.
- The app keeps the dashboard **always up** while running: it restarts the server automatically if it crashes or wedges.

## Build 131 — 2026-09-03
- Header icons now show a small **MCDU-style tooltip** on hover telling you what each one is.

## Build 130 — 2026-09-03
- **What's new** panel — this changelog, opened from the header; a dot on the icon marks new entries after an update.
- Tidied the header: the board/list switch and notification toggle moved into **Settings**.

## Build 129 — 2026-09-03
- Dormant sessions now go cold after **24 hours** of no activity (was 2 hours).

## Build 128 — 2026-09-03
- New **overlay**: a slim rail of your In-flight and Holding sessions docked to the right screen edge. Only the colour-coded spines show until you hover one — then that strip flies in so you can read it. It floats over everything, across Spaces. Turn it on from the menu → **Show Overlay**.

## Build 122 — 2026-08-28
- The strip detail view is now a **ring binder** that folds open when you click a strip, and folds shut when you close it.
- **Dev servers** in the detail view are clickable links now — up to three shown at once.
- Parked and Landed strips show their correct labels and colours in the detail view.

## Build 120 — 2026-08-27
- The board **auto-reloads after an update**, so an open window always ends up on the latest version.
- **Help** now explains the MIA states (MIA / Dormant / Wrapped up / Unknown), and how strips drop off (5 days) or are kept for good (add a note).

## Build 116 — 2026-08-26
- A subtle **hover highlight** on strips you can click to open.
- **Buy me a coffee** ☕ in the header.
