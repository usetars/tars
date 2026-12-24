# Tars 1.5.0: surface inventory

Every surface the app can render today. A frame must exist for each line here;
`npm run e2e:guard` checks the routed ones are covered by the visual suite too.

The app's pages live in two Pencil documents, the second a fork of the first
rather than a companion to it; the Chat, the site and the shared pieces have
theirs, named below. `design/tars-redesign.pen` holds 495 root frames, among them every page in NewShell (32, `Shell · …`) and the note of the retired classic frames, 83 of them drawn and not built yet: the 72 listed at the end, and the 11 of the Usage activity grid in their own section. Every frame but the app icon, the launch pictures, the library sheet and the two of 2.1.0 (the window's own page and the macOS menu, below: direction B's dark values written as plain colours, and macOS's own menu colours) uses the tokens, so each has its light version.
`design/chat-design.pen` holds 72 of those, the other two hundred and eighty-seven being newer than the
fork; the two panel history frames this document dropped with the history view;
and the eleven frames of the Chat
room listed on the `/chat` line below: 85 in all. 71 share their ids
and names across the two. The 72nd, `Agent error · reason`, was drawn after the
fork by one script run against both documents, so it has the same name and the
same content in each but different ids. The room frames were drawn in the fork
and exist nowhere else. They describe the Chat before its redesign: the Chat as
it ships is specified in the third document below.

Reconciling them means one document again, and it is deliberately not done here:
a headless Pen session and the Pen desktop app writing the same `.pen` end with
the last save erasing the other, so it waits for a moment when Pen is closed.
Until then, draw anything for the Chat in `chat-redesign-a.pen` and anything
else in `tars-redesign.pen`.

A third document, `design/chat-redesign-a.pen`, holds the Chat page's redesign:
direction A, which JeanBrasse chose on 2026-09-17 (the thread first, the team folded
into the left column), with its composer, modeled on Claude's and ChatGPT's. The
Chat implements it since #165 (merged 2026-09-24): the room and Hermes pages in
every state a user can meet, sheets for the team, the thread, Hermes, the
composer and the room head, each dark and light, and two notes frames. Hermes is the global room.
Draw anything for the Chat in `chat-redesign-a.pen`.

A fourth document, `design/landing.pen`, holds the site in `landing/`:
`Landing · desktop` (its `Preview` section shows projects and chats, the preview of 2.0.0
and the only interface since 3.0.0, with a picture of a chat's page that
e2e/new-interface-pictures.mjs takes; its screenshot, and the social image's, are to show
the Dashboard in the new shell, `Landing · notes (3.0.0)`), `Landing · 404`, `Landing · privacy and terms` (the two
legal pages, drawn once: they share one layout), and `Landing · social image`,
the picture link previews show. It was forked from `tars-redesign.pen` on 2026-09-23 with
only the landing kept, and the landing frame left the first two documents in the
same change. Draw anything for the site in `landing.pen`.

A fifth, `design/b/components.pen`, is direction B's component library (3.0.0): the 36
shared pieces of `src/components/ui/`, every state of each, on four frames, `C · The pieces,
every state` and `C · More pieces, every state`, dark and light. **For a shared piece it is
the document that decides**, over `B · pieces` in `modern-a.pen` it was made from and over
any page's frame that draws the piece differently. It draws pieces the app does not have yet
(the tooltip, the menu with its keys, the toast, the banner, the ask band, the empty state),
each built with its own change. A page's layout stays its page's frame.

`design/b/first-launch.pen` holds the installation and the setup assistant of 3.0.0, in direction B: 75 states numbered 1.10 to 1.86,
then A1 to A15 for the first project, 450 root frames. `design/b/settings.pen` holds its Settings, a whole page with seven tabs and a
search at their right: 37 states numbered 15.159 to 15.199, 214 root frames. 15.179 to 15.181, the answers Tars keeps for you, are in
`design/b/protections.pen`, and 15.186 is gone: its number stays empty. 15.194 to 15.199 are the detail of a coding agent, the same page
for each: Claude Code's holds its accounts, its co-author line and its rules, with one account in 15.198 and accounts that need you in
15.199; Codex's has two rows. Every state is dark and light, at
1200 x 800, 1600 x 1000 and 2560 x 1440, a few at one size only. A state whose code
has not landed describes no surface the app renders: the tables below say which are built.

`design/modern-a.pen` is a proposal, not a specification: a modern direction for the
whole app, desktop and phone alike, square as before, with Geist, taller controls and
tinted selection. Its first 24 root frames, each dark and light, describe no surface the
app renders until JeanBrasse chooses it: on the desktop the Dashboard, a chat at work,
Kanban, Settings, New agent and the pieces (type, colour, controls and their states,
empty and loading, motion); on the phone the pairing, its confirmation, the chats, a
thread at work, an approval and the app's settings (the screens of `mobile.pen`).
Under them, three bolder directions, 18 frames, each with its own palette written as
plain colours: `B Editorial` (large type, air), `C Dense` (a pro tool: rail, explorer,
inspector) and `D Colour` (the orange as fills and blocks), each with Home, a chat at
work, Settings and the phone's thread in dark, and Home and the phone in light.

JeanBrasse chose `B Editorial` on 2026-12-04, with #719's navigation. It is drawn in full
below the others, still as a proposal, in 27 frames whose colours are the variables
`b-*` (dark and light): on the desktop Home, a chat at work, Projects, Kanban, Settings
(General and Remote access), New agent and the inbox, each dark and light (rows at y 7600
and 8600); on the phone the chats, a thread at work, an approval and the pairing (y 9700
and 10650); then its pieces, dark and light, and its notes. They describe no surface the
app renders until the tokens change in `src/`.

Under them, from y 18400, the boards JeanBrasse validated on 2026-12-07, frozen from the
option boards, each page dark and light (the light one a row below), 110 frames in five
bands: the Kanban with its teams column on Linear (the board, the list, two issues,
the filters, a cycle, a project, a new issue, empty, loading, an error, not connected), the
same on Plane (two work items, a module and a new work item), all projects at once (the board, the list,
a work item, empty, loading, Plane not read, Plane not connected), Settings, Integrations,
Dictation in its nine states (a model active, nothing installed, downloading, installed and
not active, a failed download, not enough space, Hex not running, a cloud key active, the
microphone denied), and composer 9b in its fifteen (writing, empty, at work, the plus, the
microphone, the model, the effort, the permission mode, the kind, @, /, a drop, listening,
transcribing, the microphone denied). They replace the Kanban frames with Hermes's columns
and the composer's strips. Dictation is a new section of Settings, Connected apps: it goes into
`e2e/surfaces.mjs` with the code that builds it.

Under them, from y 30100, the four animations JeanBrasse picked on 2026-12-08, each at one
moment, dark and light, 28 frames named `B · Anim`: the fast startup S1b (the mark forming,
"Tars" set in at 0.8 s, the app taking over), the sidebar's mark M2a (0, 1 and 3 agents, an
agent asking), the loading of six pages L2 (Home, Chats, Kanban, Usage, Vault, Settings), and
composer 9b listening, its line carrying the voice (D3). The motion itself is not drawn: these
are still moments of surfaces listed above, and add none.

`design/b/machines.pen` holds the machines a user links to run agents on them (3.0.0, BAC-968), in direction B:
44 states numbered 18.01 to 18.48 and 18.55 to 18.63 (18.49 to 18.54 are kept for questions not answered yet), each at 1200 x 800, 1600 x 1000 and 2560 x 1440, dark and light, 264 root frames.
They are drawn and not built: they describe no surface the app renders until its code lands, which adds the routed
ones to `e2e/surfaces.mjs`. Draw anything for the machines there.

| Frames | What they hold |
|---|---|
| 18.01 to 18.13 | Settings, Remote access, its Machines above the paired devices: none, one, three (connected, reconnecting, offline), the row's menu, renaming and a name not saved, revoking with and without agents, the agents stopping, revoked while it was off, another machine answering, loading, unreadable |
| 18.20 to 18.28 | Link a machine: the command and the time left, reaching it, its name and the code to compare, linked, not reached, expired, another machine, already used, not a Linux machine |
| 18.30 to 18.34 | New agent with its Machine line, the menu open and a machine picked; the machine and its link on the Agents page, in the sidebar and at the head of the chat |
| 18.40 to 18.46 | The lost connection: reconnecting, connected again, the machine off, the agent stopped on it with Restart, the Agents page in both cases, a message waiting |
| 18.48 | Settings, Remote access: revoking, an agent could not be stopped, so nothing is revoked yet |
| 18.55 | The same, revoked anyway: the dialog stays open, says the machine is revoked, and which agent may still run there |
| 18.56, 18.57 | A name with a space, in the row and while linking: `No spaces` at the right of the field, before anything is sent |
| 18.58, 18.59 | A name another machine has, in the same two places: `Already used` |
| 18.60 to 18.63 | After a machine is revoked: its agents on the Agents page, `not linked`, Start off; Edit agent with its Machine line, the machines to choose from, this computer picked. Nothing brings an agent back by itself |

Settings has seven tabs and a search at their right (the owner, 23 December), never an eighth: the machines are in Remote access,
above the paired devices. 18.47, the first drawing of that place, is gone and its number stays empty.

Generated against the code, not from memory. Anything removed from the app
(ClaudeMon, Support, the 3D view, Obsidian, Automations, Scheduled Tasks,
custom dashboard boards) is deliberately absent.

## The shell (3.0.0): NewShell, the only one

JeanBrasse's decision of 2026-11-26: the new interface, a preview behind Settings,
Preferences, "New interface" since 2.0.0, is the only one, and the classic shell (the
216 sidebar listing every page) is gone, with its switch. Every page is drawn in it,
dark and light (`· light` beside each): the pages of the main menu in the main column,
`Shell · Dashboard`, `Shell · Kanban`, `Shell · Schedules`, `Shell · Projects`, and Agents
(7.35 of `design/b/agents.pen`); the pages of More as a card above the app, `Shell · Review card`,
`Shell · Logs card`, `Shell · Vault card`, `Shell · Extensions card`, `Shell · Usage card`,
`Shell · Resources card`, `Shell · Brain card`, `Shell · What's New card`. Settings is a page
in the main column (the owner, 23 December), `design/b/settings.pen`: its card frames,
`Shell · chats · Settings card` and `Shell · Settings card · Preferences, appearance`, are history.
The 156 frames that still draw the 216 sidebar were moved, not deleted, to the retired
area left of the canvas, under `Retired · the classic shell (3.0.0) · notes`, their ids
and names kept: the ones listed further down are cited for what their content specifies
(a state, a tab, a settings section, a sheet), never for their sidebar, which is not the
app's anymore, nor for their words: the app says Workspace for "Dashboard" and session for "terminal", and shows
neither Telegram nor "hermes ✓". A state drawn again is drawn in NewShell, and its classic frame dropped.

| Surface | Frames |
|---|---|
| Every page in the main column: the sidebar 264 wide (under 900 wide a drawer, opened by the button above the page), its page's icon current at the foot, the page under its own header | `tars-redesign.pen`: Shell · Dashboard, Shell · Kanban, Shell · Schedules, Shell · Projects |
| The sidebar folded to 72 wide by Cmd+B (Ctrl+Shift+S on Windows and Linux) or from the search: icons, a square per chat and agent, each name in a tip | `b/shell-home.pen`: 4.92 |
| Every page of More as a card: its icon and name in the card's head, the page's subtitle and actions under it, then the page; the card is what Cmd and a digit open (Ctrl on Windows) for Review, Logs, Vault, Extensions and Usage, the digits of the main menu, of Agents and of Projects navigating | `tars-redesign.pen`: Shell · Review card, Shell · Logs card, Shell · Vault card, Shell · Extensions card, Shell · Usage card, Shell · Resources card, Shell · Brain card, Shell · What's New card |
| The theme, in Settings, General, Appearance: Window colors, Dark or Light (the terminals keep their own, Session colors) | `settings-1812/c5-general.pen`: 5.02 · Settings, General |
| Windows: the caption buttons over the shell's top right, over a page and over a card | `tars-redesign.pen`: Shell · Windows caption · project page, Shell · Windows caption · a card open |

**Chats per project.** JeanBrasse's direction of 2026-10-07: a project keeps its team (the
orchestrator and its agents), and you open several chats in it, each a conversation with
the orchestrator on one topic, all served by the same team, several at once. The Chat
stays as the super orchestrator's space, "Tars, all projects", and the chats are beside it:

| Surface | Frames |
|---|---|
| The sidebar: Add a project and New chat beside the mark, the search, Tars, all projects (today's room, /chat), the pinned chats, each project's agents and chats, the snoozed and settled ones, the pages as icons at the foot (Home, Workspace, Kanban, Schedules, More, Settings) | `b/shell-home.pen`: 4.01 to 4.08 |
| The sidebar's update line, only while there is one, and no window: Update to x (a click starts it), Downloading with its percentage and bar, Stopped with its reason and Retry, x is ready with Restart, Restarting, the restart failed with Retry | `b/shell-home.pen`: 4.10 to 4.14, 4.59 |
| The machine's band, above every page while its disk, memory or swap is at an alert level: what is short, how much is left, who was told; two at once on one line, the worst first; Today opens the day's alerts, the latest first, with whom each reached and why not; Open Resources. Its words are cut, its buttons never. No band with nothing said | `b/shell-home.pen`: 4.76 to 4.82 |
| More open, its icon lit on Agents, which has none of its own: Projects, Agents, Review, Logs, Vault, Extensions, Usage, Traces, Resources, Brain, What's New | `b/shell-home.pen`: 4.08 |
| A page of More, opened as a card above the app, over a scrim, the page under it not moving | `tars-redesign.pen`: Shell · Usage card |
| Tars, all projects: the current Chat page, unchanged, in the new shell | `chat-redesign-a.pen`: Chat · chats · Tars, all projects |
| The chat list, read from the chats' records (#361): Pinned, Active, Working, Snoozed and Settled, the last two folded; each row with its title, project and number, and its runner's state; the search; "No chats yet" before a project has an orchestrator | `tars-redesign.pen`: Shell · chats · list, a chat open, Shell · chats · empty |
| A chat's actions, behind the dots on its row: pin, rename in place, snooze until a chosen time, settle, make it the project's inbox, delete. Delete asks first; a refusal says why in the store's words and names the work out; a deletion that leaves its runner's worktree on disk, or its uncommitted work on a wip/ branch, says what stays and where above the list until ok puts it away | `tars-redesign.pen`: Shell · chats · a chat's actions · states |
| New chat: its record, a project with an orchestrator (one without cannot be chosen) and a title | `tars-redesign.pen`: Shell · chats · new chat, its record |
| A chat with a runner (Main, today) open on its conversation, `/chats` (listed with the pages below): its lines read from its runner's transcripts (#371) and followed live, the last 200 and Show earlier for the ones before, each line as what it is, one speaker's lines under one head; its runner working at the end of the thread, with its last tool call; its permission ask above the composer, the one its window shows; the Chat's composer, sending through chat:send: while the orchestrator works the words go in when its turn ends, a held or a refused send says so in the strip, the words kept, and a full limit names who works, with a Stop for each; the panel saying when what the chat delegates shows there | `chat-redesign-a.pen`: Chat · chats · from its transcripts, working, Chat · chats · from its transcripts, waiting on you, Chat · chats · the composer, sending, Chat · chats · every slot working |
| A chat without a runner yet (a new chat): its head, and its first message, which starts its orchestrator in a worktree of its own | `chat-redesign-a.pen`: Chat · chats · a new chat, its first message; the list beside it, `tars-redesign.pen`: Shell · chats · list, a chat open |
| How many chats work against the Mac's limit, above the list ("N of M chats working", from system:chatLimit) | `chat-redesign-a.pen`: Chat · chats · a new chat, its first message, Chat · chats · every slot working |
| A project's page, `/project` (listed with the pages below): its chats by number, Main named as its inbox, its team with what each agent is on, its Workspace and its room | `tars-redesign.pen`: Shell · chats · project page, from the records |

The specs that walk them are `e2e/new-interface-shell.spec.ts`,
`e2e/new-interface-chats.spec.ts`, `e2e/new-interface-chat-page.spec.ts` and
`e2e/new-interface-chat-send.spec.ts`.

**Drawn only** (from the Backend's orchestrator per chat design, v2.2): what a chat
delegated waits for a task to name the chat it came from, and a new chat is made from
its record rather than its first message. The first column names no route, so
`npm run e2e:guard` does not read this table.

| Surface | Frames |
|---|---|
| What a chat delegated, with its state and result, once a task names the chat it came from | `chat-redesign-a.pen`: Chat · chats · orchestrator working, · a worker on another chat, · a result back, · waiting on you, · a task given up |
| New chat from its first message: the title taken from it | `chat-redesign-a.pen`: Chat · chats · new chat |

Each frame has its `· light` copy beside it. A notes frame says what each frame
shows: Chats · shell · notes, Chats · the list from the records · notes, Chats · chat
page from the transcripts · notes, and Chats · chat page · notes, which also says how
the room relates to the chats and what follows the Backend's v2.2.

## Pages (21)

| Route | Name | Frame |
|---|---|---|
| `/home` | Home: one project's agents, who asks first and answered there, the conversation with its orchestrator, the others beside it, and the other projects that ask | `b/shell-home.pen`: 5.01 to 5.12, 5.18, 5.20, 5.21, 5.26, 5.27, and 4.60 for the column under the conversation |
| `/` | Workspace (the terminal grid, Dashboard until 3.0.0) | Shell · Dashboard (and its light copy); its states: Panel header · fullscreen, Agent error · reason, Message waiting · notice, Agent stopped · who and why, Agent asleep · and how it wakes, Permission asked of Tars (each with its light copy); the orchestrator layout: Dashboard · orchestrator layout · 2 agents, · 3 agents, · 6 agents, · 7 agents, the column scrolled, · equal grid, · narrowest window, · new interface, · a board with no orchestrator (6 agents, equal grid and new interface each with its light copy), and its rules in · notes; since 2.0.5: Checkpoint (2.0.5) · the line in the Dashboard terminal header (and its light copy), Dashboard header (2.0.5) · start, wake and stop in the ··· menu (and its light copy), Blocked (2.0.5) · an agent blocked, its reason (and its light copy), and Dashboard (2.0.5) · twelve agents, three columns, scrolled (and its light copy); since 2.0.6, an agent that cannot start for lack of a terminal, its pane's line main's sentence: Agent cannot start · no terminal left (2.0.6) (and its light copy); since 2.0.7, with no project that has an agent, the first run in place of the empty grid: First run (2.0.7) · states (and its light copy); since 2.1.0, the first run's setup as one list applied at deploy, its team in one click: First run (2.1.0), First run (2.1.0) · states (each with its light copy) |
| `/chat` | Chat (Hermes overseer + one room per project) | Chat · Overseer (`tars-redesign.pen`). The room, all eleven in `chat-design.pen`: Chat · Hermes · with rooms, Chat · Room · agents at work, Chat · Room · you step in, Chat · Room · limit reached, Chat · Room · all stopped, Chat · Room · no agents, Chat · Room · add an agent, Chat · Room · stop an agent, Chat · Room · edit an agent, Chat · Room · the rows a room is made of, Chat · Room · at rest or stopped. The redesign, in `chat-redesign-a.pen`, which the page implements since #165: Chat · A · Room · agents at work, · at rest, · one agent busy, · one agent stopped, · everyone stopped, · an agent errors, · a long thread, scrolled up, · delivery states, · team folded, · members join and leave, · nothing said yet, how it runs open, · no agents yet, · the bus does not answer; Chat · A · Hermes, · answering, · paused, a write sent, · not connected, · nothing said yet; Chat · A · first run, nothing to watch; the sheets Chat · A · Team rows · states, · Thread rows · states, · Hermes · states, · Composer · states and · Room head · states (a long path, a long name); each with its `· light`; A · notes and A · every state · notes |
| `/chats` | Chats (the new shell's chats page: the chat open, on its conversation, or a new chat on its first message, or a new chat's record, read from the chats' records) | Shell · chats · list, a chat open, Shell · chats · new chat, its record, Shell · chats · empty (`tars-redesign.pen`), Chat · chats · from its transcripts, working, Chat · chats · from its transcripts, waiting on you, Chat · chats · a new chat, its first message, Chat · chats · the composer, sending, Chat · chats · every slot working (`chat-redesign-a.pen`), each with its light copy; since 2.0.7, with no project that has an agent, the first run: sign in to Claude, add a project folder, deploy its team and give the orchestrator its first task: First run (2.0.7), First run (2.0.7) · states (each with its light copy); since 2.1.0, the folder's setup as one list, every line ticked and written when the team is deployed, GitHub from Tars, no Sign in while Claude is checked, the team in one click: First run (2.1.0), First run (2.1.0) · states (each with its light copy) |
| `/project` | A project's page (the new shell's, under Projects; `?path=` names the project) | Shell · chats · project page, from the records (and its light copy) |
| `/agents` | Agents: every agent by project, a page of its own since 3.0.0, reached from More; a row opens the agent's detail beside the list, with its tabs (Git, Memory, Skills and Approvals; an orchestrator's Team, Git, Memory and Approvals) | `b/agents.pen`: 7.35, the detail open (1200, 1600 and 2560 wide, dark and light); the states below were drawn on the cards the page had before, and are cited for what they say: Agents · one project, Agents · project picker open, Agent error · reason, Agent stopped · who and why, Agent asleep · and how it wakes (each with its light copy), Permission asked of Tars (an agent's card, and its window; and its light copy), Agents · an agent deleted, what stays and where (its worktree kept, why and where, and its work on a wip/ branch, above the grid until ok; and its light copy); since 2.0.6, the card of an agent that cannot start for lack of a terminal, or asleep with its wake refused, saying main's sentence: Agent cannot start · no terminal left (2.0.6) (and its light copy) |
| `/kanban` | Kanban | Shell · Kanban (and its light copy); since 2.0.7, with no Hermes gateway set up, what the board is and how to get it: First run (2.0.7) · states (its row `kanban without hermes`, and its light copy) |
| `/crons` | Schedules | Shell · Schedules (and its light copy) |
| `/review` | Review (a card of More) | Shell · Review card (and its light copy); its states: Review · states (a patch that could not be read, a patch cut short) and its light copy; every repository of every project since 2.0.4: Review · projects and their repositories, · search, · a folder with no git (the first and the last with their light copies, the first at the narrowest window), · states (and its light copy), · notes for the Backend; their old-shop row, a project added by hand whose folder is gone, with its removal, is drawn for 2.0.5 (listed at the end) |
| `/logs` | Logs (a card of More) | Shell · Logs card (and its light copy) |
| `/vault` | Vault (a card of More) | Shell · Vault card (and its light copy); each project's reports and tools since 2.0.4: Vault · project folders · a report, · a report, editing, · a tool (the first two with their light copies, editing at the narrowest window), · states (and its light copy), · notes for the Backend; every folder of each project's folder as a tree since 2.0.5: Vault (2.0.5) · project folders as a tree (its light copy, the narrowest window), · project folder tree · states (and its light copy), · notes for the Backend, drawn in #526 |
| `/projects` | Projects | Shell · Projects (and its light copy); its states: Agent stopped · who and why (a stopped agent's row), Agent asleep · and how it wakes (an asleep agent's row); since 2.0.7, a project's panel offers its CI and AGENTS.md and one permission level for its team, and opens on a project once added: First run (2.0.7) · states, its rows `what a project is offered`, `after yes, and what is not offered`, `see it` and `a project's panel, its team there` (and its light copy) |
| `/skills` | Extensions (Skills + Plugins, a card of More) | Shell · Extensions card (Skills; and its light copy), Extensions · Plugins |
| `/usage` | Usage (a card of More) | Shell · Usage card (and its light copy); its states: Usage · daily messages, Usage · last 24 hours, Usage · limits per account, Usage · cost per task, Usage · cost per agent, Usage · pages (five rows a card, states, narrowest window; notes), Usage · cards while they read (each with its light copy; the agent table's headers, figures highest first, words A to Z, and focused, are its col header states) |
| `/traces` | Traces (the sessions recorded for agents on an inference endpoint that allows it, a session's turns and requests, Export, and a General button to Settings, General, Session recording; ?session= a session; a card of More) | Traces · sessions, · a session's turns, · storage and reader access, · who may be traced, · upload (each with its light copy), · states, · who may be traced · states, · upload · states (each with its light copy); a back-office that no longer knows this Tars, and a deletion in progress: Traces · upload · forgotten, and a deletion in progress (and its light copy); the back-office address before its settings are read and after a save that failed: Traces · upload · the address while settings load, and a save that failed (and its light copy) |
| `/resources` | Resources (this computer: the heavy-run slot and its queue, what each agent and project holds, the disk janitor; ?view= names the view; a card of More) | Shell · Resources card (heavy runs; and its light copy); its views and states: Resources (2.0.5) · heavy runs, · agents and projects, · disk (each with its light copy and at the narrowest window), · heavy runs · states, · agents and projects · states, · disk · states (each with its light copy), · notes; since 2.0.6, the machine's terminals as a fifth figure of Heavy runs, in main's words: Resources (2.0.6) · heavy runs, terminals left (its light copy, the narrowest window), · terminals left · states (and its light copy) |
| `/memory` | Brain (Projects / Agents / Backends, a card of More) | Shell · Brain card (Projects; and its light copy), Brain · Agents, Brain · Backends; a project's row naming the older copy of its memory: Brain · Projects · a row with an older copy · states (and its light copy); fifty agents and a thousand memory files fitted to the canvas, a project's memory one box, with the zoom controls: Brain · Agents · fifty agents, fitted; a project opened, the list of its memory files and one of them open: Brain · Agents · a project's memory files, Brain · Agents · a project's memory file, open (panel); since 2.0.6, a project's MEMORY.md close to or past what Claude Code reads, in guard.notice's words on its row and above the file: Brain · Projects · MEMORY.md past what Claude Code reads (2.0.6) · states (and its light copy); since 2.1.2, a project's AGENTS.md or CLAUDE.md, its box named after the file and its project: Brain · Agents · a project's instructions file · states (and its light copy) |
| `/whats-new` | What's new (a card of More) | Shell · What's New card (and its light copy) |
| `/setup` | The setup assistant (3.0.0, over the whole window, no sidebar) | `design/b/first-launch.pen`: 1.19 Welcome, 1.20 the list reopened from Settings, 1.86 Ready, 1.28 to 1.30 the agents, the programs of Settings, Agents alone, A1 to A15 First project. The Tars account (1.21 to 1.27) and Dictation (1.83 to 1.85) come with their engines, and setting an agent up from here (1.31 to 1.78) with its own |
| `/settings` | Settings, a page of its own, from its icon at the sidebar's foot | `b/settings.pen`: 15.159; its pages below |
| `/tray-panel` | Tray panel (menu-bar popover) | Tray panel |
| `/gallery` | Gallery (every shared piece in every state; a development build only, a 404 in a packaged app) | `design/b/components.pen`, the rows of `C · The pieces, every state` and `C · More pieces, every state`, under the same numbers |

## Usage: the activity grid, drawn only

Drawn on 2026-10-18 for the maintainer's approval and not built: no data channel gives
a day's tokens per model yet. The first column names no route, so `npm run e2e:guard`
does not read this table.

| Surface | Frames |
|---|---|
| The Usage page's activity card, under the four tiles: one square per local day over the last 53 weeks, Monday to Sunday, in five steps of the accent; the period's totals above the grid (tokens, cost, active days, longest streak, most used model); a day's tooltip with its tokens per model (the six largest, then +N others) and its cost | `tars-redesign.pen`: Usage · activity |
| Its states: no usage yet, loading, the narrowest window (1200 by 800), where the squares keep 16 px and the grid scrolls inside its card while the page does not, and a wide window (1920 by 1080), where the squares stop at 22 px and the grid sits centred in its card; in between, the squares grow with the card so the grid ends at its right edge | `tars-redesign.pen`: Usage · activity · no usage yet, Usage · activity · loading, Usage · activity · narrowest window, Usage · activity · wide window |

Each frame has its `· light` copy below it. Usage · activity · notes says what each
part shows and what the Backend would provide.

## Settings (7 tabs, and a search at their right)

Frames: `design/b/settings.pen`, 15.159 to 15.178 and 15.182 to 15.197, dark and light. Agents' list and When an agent asks
are drawn as their frames; every other row is still that of `design/settings-1812/` until its frame is applied. At 200 % the search is at the right of the title
(15.192, 15.193). « Your answers », the last row of When an agent asks (15.185), opens nothing yet: its page is 15.179 of
`design/b/protections.pen`.

| Tab | Its blocks |
|---|---|
| General | Updates, Startup, Appearance with the window's colors, Session recording with its two switches, This computer; Privacy only for whoever already sends error reports |
| Chats | Text size in sessions |
| Notifications | Notifications, Tell me when |
| Agents | One list, each agent opening its own page: Claude Code's with its defaults, its accounts, what is always and never allowed and Git (15.194 to 15.196), any other program's with its key and Program location (15.197), Hermes's with where it runs and the page of its connections (15.171 to 15.176, the new key in a dialog of the main process), Custom (OpenAI-compatible) with the model servers, Tasmania; then When an agent asks, with the supervisor's switches |
| Integrations | X, Google, Slack, Discord |
| Extensions | Skills & plugins, Tool servers, Memory |
| Remote access | Nothing yet |

Custom (OpenAI-compatible) lists the model servers an open harness (Codex, Pi, Qwen Code, opencode) can run on,
through Tars, which keeps the key. New agent and Edit agent then offer what the agent runs as one list and its
model as one list, a model server's models under its name, with no Record traces switch and no working folder.

Claude Code's page shows the one Claude account it is signed in with. Adding a
second one turns several accounts on: it then lists up to five Claude
subscriptions, each with its 5 h and weekly use, and the two thresholds that
move agents between them; the account an agent runs on then shows, with a menu
that pins it, in its row's menu in Agents, its pane header on the Dashboard and its
window. A move by Tars is one grey line in the agent's pane and window, and the
control's title says where the agent came from. Frames: 15.194, 15.196,
15.198 and 15.199 of `design/b/settings.pen`, and
Agent · Claude account (and their light copies).

## Overlays and dialogs (18)

- The search, opened by Cmd+K (Ctrl+K on Windows and Linux, but in a terminal): chats, agents, pages and
  actions under Everything, chats and agents under Chats, the projects' files under Files.
  Frames: `b/shell-home.pen`, 4.43 to 4.45, and the tabs of 4.75
- More: Projects, Agents, Review, Logs, Vault, Extensions, Usage, Resources, Brain and
  What's New, opened above the sidebar's foot. Frames: Shell · chats · More open (and its
  light copy)
- A page of More as a card above the app: the page its own route shows, under a head
  with its icon and name, Escape or the cross to close it; Cmd and a digit (Ctrl on
  Windows) open the card of Review (5), Logs (6), Vault (7), Extensions (9)
  and Usage (0), and go to Workspace (1), Agents (2), Kanban (3), Schedules (4) and Projects (8).
  Frames: one per page, Shell · Review card to
  Shell · What's New card (each with its light copy)
- Add a Claude account, Sign in <account>, Remove <account>? (Settings >
  Claude accounts): adding names the account, then a terminal on its new
  folder runs Claude Code's own sign-in, which Tars never sees; the account
  reads signed in once Claude Code says so. Remove asks first. Frames:
  Settings · Claude accounts · states (and its light copy)
- New agent / New team (`NewChatModal`): one screen, a "One agent | A team"
  switch in the header. One agent: project, provider tiles + model, task
  textarea, one collapsed Options row (skills, effort, permissions, worktree,
  orchestrator, CLI binary). A team: project + start-from-preset, a member
  table (role/provider/model/effort/branch), a shared brief, the same
  Options pattern. Replaces the old four-step wizard and `DeployTeamDialog`.
  The Orchestrator row is the role: what it gives, one per project, and in
  the edit dialog that saving restarts the agent once it is free.
  Frames: Overlay · New agent (one screen), Overlay · New team (one screen),
  Overlay · New agent · Options open, Overlay · Edit agent · Orchestrator
  (and its light copy), Orchestrator role · states. Permissions offers plan,
  manual, auto and bypass; plan only for Claude Code, dimmed with its reason
  for another CLI: Permissions · plan mode · states (and its light copy).
  An edit the main process refuses (a worktree git cannot make) keeps the
  dialog open with the changes made, and says why beside its buttons:
  Overlay · Edit agent · not saved (and its light copy). A create it refuses
  does the same in New agent, Not created and git's reason beside the
  buttons: Overlay · New agent · not created; and New team lists the member
  it could not make with that reason above the form, Electron's own words
  taken off: Overlay · New team · a member not made. Since 2.0.7, Claude
  signed out with sign in beside it in New agent, a new agent in auto, and
  New team on a folder that is not a git repository: First run (2.0.7) ·
  states (its rows `plain folder` and `new agent`, and its light copy)
- The first project, on one screen, once Claude Code is signed in (3.0.0): the
  folders of the last 30 days of conversations, ticked, and one click. Frames
  A1 to A11 · First project (`design/b/first-launch.pen`): found, reading,
  nothing found, a source not read, another account, many, added, refused,
  adding, a filter without result, nothing read: a step of the setup
  assistant (`/setup`). Photographed state by state by
  `e2e/first-project.spec.ts`
- Replace the orchestrator of <project>?: asked before a save would give the
  role to an agent while another agent of the same project holds it (the
  toggle, a new agent, a move to another project, a team with an orchestrator
  member). It names the agent that loses the role; Cancel goes back to the
  dialog. Frames: Overlay · Replace the orchestrator (and its light copy),
  Orchestrator role · states
- Templates manager (the Templates button on the Agents page), with the
  Template form, Instantiate and Import it opens. Import reviews a file before
  saving anything: each template's permission mode, the folders it adds, its
  skills and its whole prompt, with the characters that do not show written
  out, and it refuses a file it cannot show as it will be used. Instantiate
  shows the same facts and the prompt, and sends the prompt only while
  "Start it with this prompt" is on (on for a built-in template, off for any
  other). Frames: Overlay · Templates manager, Overlay · Template form,
  Overlay · Instantiate template, Overlay · Import template, and the two drawn
  for that review, Overlay · Instantiate template · prompt and Overlay · Import
  template · review, each with its light copy
- Agent terminal dialog, opened from a chat's page: header, panel header, footer, sidebar, secondary project,
  super-agent sidebar; a stopped agent's header, second row and the rail's
  stopped group in Agent stopped · who and why; an asleep agent's, and the
  rail's asleep group, in Agent asleep · and how it wakes; the Skills tab's
  permissions, plan first, in Permissions · plan mode · states
- Start prompt (`StartPromptModal`)
- Kanban (the Hermes board): new task, a task's detail
- Plugin install, Install terminal (settings)

## Menus, dropdowns and controls

- `ui/Dropdown`: the themed replacement for `<select>`
- Add agent dropdown (dashboard)
- Terminal context menu (right-click)
- Global toolbar, terminal panel header menu, layout preset selector
- The panel's `session` label and its fullscreen button (the arrows, turned inward in fullscreen), in the terminal panel header
- Project tab bar (dashboard)
- Toggle, StatusBadge/StatusDot, Field (label/input/select/textarea), Button
- The application menu, Tars's own since 2.1.0, on macOS only: Tars (About Tars, Settings… on Cmd+comma, Services,
  Hide Tars, Hide Others, Show All, Quit Tars), Edit, View, Window and Help, with no Reload nor Developer Tools in a
  published build; no menu on Windows and Linux, in any build. Frame: App menu · macOS (2.1.0). The system draws it:
  `e2e/app-menu.spec.ts` reads its items rather than a picture

## The window's own page

- Its page did not load (2.1.0): the mark, "Tars could not open its window.", the address and Chromium's error on one
  line, and Reload, in place of a blank window. Frame: Window · its page did not load (2.1.0), dark only (the window's
  theme is the renderer's, out of reach when the renderer is what failed). Not a route: a data: page the main process
  loads (`electron/core/load-failure.ts`), so `e2e/surfaces.mjs` cannot open it; `e2e/window-load-failure.spec.ts`
  makes a test build's page fail and photographs it

## Terminal panel

A terminal panel shows its agent's session: the pty as it is, which its header
names `session`. A full-screen CLI holds the alternate screen, so the panel
does not scroll it and is not meant to. The arrows after start or stop put the
panel in fullscreen, and turn inward to take it back; the panel's menu keeps
clear, and hide from this board outside fullscreen. The history view, which
read the transcript instead, is gone since 1.9.2.

| Frame | What it holds |
|---|---|
| Panel header · fullscreen | The header at rest and in fullscreen, and its menu in both; no word names the panel's view (and its light copy) |
| Message waiting · notice | The line a panel shows while a message waits for a field somebody is typing in, with the two ways out |
| Left fullscreen · notice | The line a panel shows when its claude left fullscreen and the wheel can no longer scroll it, with restart (and its light copy) |
| Restart pending · notice | The line a panel shows while a changed setting waits to restart its agent: which settings, and what the restart waits on (and its light copy) |
| Data folder · notice | The line across the top of the main column when Tars could not settle on ~/.tars: two data folders and the one it runs on, or a move refused and the old folder it goes on from, with show folder and dismiss (and its light copy) |
| Model servers · notice | The line across the top of the main column while agents on a model server cannot start: Tars keeps trying, the same with an agent refused meanwhile on the Dashboard's line, and Tars stopped trying (and its light copy) |
| Permission asked of Tars | The question Claude Code would put to its permission dialog, asked of Tars by the state mod instead: the line a panel shows, with allow, deny with a reason and answer in the chat; a call too long for that line, shown whole in the panel before allow; the same question in full in the agent's window, with why Claude Code asks and the rule that asked under the call, and on its card; too late, when the question went back first; from a chat of the new interface, answer in the chat opening the orchestrator's window on Claude Code's own dialog; since 2.0.7, every question approved from the window: each field by name and whole, a long one with its size above it, allow first and answer in the chat the ghost after deny (`approve a file, shown whole`), a view main cut read whole before allow (`a cut view, and while it is read`), and an allow refused because the question changed, said and the new one shown (`the question changed`); the chat's card in chat-redesign-a.pen, Chat · chats · from its transcripts, waiting on you (and their light copies); since 2.1.0, a worker's question its orchestrator answers first (Claude Code, Qwen Code and Codex workers, an orchestrator in bypass), the agent that handed the task, else the project's orchestrator: the panel line, the card and the agent window while the orchestrator holds it, with take it back, then taken back with the three answers, and the window's Decisions tab, newest first, who decided, and whether it reached the CLI, or none yet (`Permission asked of Tars · its orchestrator answers`); in the new interface, the project page's team row holding the question with its orchestrator, and the project's decisions under the team (`Permission asked of Tars · new interface, its orchestrator answers`) (and their light copies) |

## The task banner above an agent's terminal

A task someone gives an agent (delegate_task, a chat, Tars, a channel) goes into the
agent's own terminal, the permanent one, and runs there as one of its turns. While the
agent works on such a task, a banner above its terminal says who gave it, since when,
its first line, how many tasks wait and from whom, and offers stop task. Built in 2.0.4
(`src/components/TaskBanner.tsx`) on the Dashboard's panel and in the agent's window;
the new interface's project page row is drawn and not built yet (listed at the end).
The first column names no route, so `npm run e2e:guard` does not read this table.

| Surface | Frames |
|---|---|
| The banner on the Dashboard's panel, in both shells: a task in hand with nothing waiting; two waiting, and the list the count opens; 660, 582 and 420 wide; the smallest pane, 3x3 in a 1200 by 800 window | `tars-redesign.pen`: Task banner · above the agent's terminal, Task banner · Dashboard, a panel on a given task |
| The agent's window: the banner over its terminal column | `tars-redesign.pen`: Task banner · above the agent's terminal |
| The agent's queue in the list the count opens: Pause and Resume, Move to the head, Take back (a question of its own, naming the task and who is told), drag before another; a move refused, its reason above the list. With nothing in hand and the queue kept paused (after a stop, after a restart), a strip in the band's place, with Resume and, after a stop, Drop them (a question that says how many and who is told). Without the queue's channel the list has no control. It opens over the thread. A waiting task's words cannot be changed: take it back and ask again | `b/shell-home.pen`: 4.28 to 4.34, in an agent's page; drawn narrower in a panel |
| The new interface's project page, which shows no terminal: the agent's row in the team carries the banner, with the senders of what waits on a third line (not built yet) | `tars-redesign.pen`: Task banner · new interface, the project page's team |

Each frame has its `· light` copy beside it. Task banner · notes, what the Backend
sends lists the fields, the push and the call the window needs from the main process.

## States every data surface must show

Loading (three stages: nothing under 400ms, skeleton, then a named slow
operation), empty, error, needs-sign-in, permission-denied.

## Motion

- Launch: mark, wordmark, boot steps
- Page load: skeleton in the real shape of the content

## Drawn, not built yet

Frames of `design/tars-redesign.pen` for what the app does not render yet, in tokens only. Each has its main frames
dark and light, the narrowest window (1200 by 800), its states, and a notes frame saying what the Backend must
provide. Once a feature is built, its frames join the line of its page above, and a new section joins
`e2e/surfaces.mjs`.

For 2.0.4:
- Memory, one picture (Brain links to the Vault): Memory · one picture · Settings, Memory Backends, · Brain, Backends
  (each with its light copy, Settings at the narrowest window), · states (and its light copy), · notes for the Backend.
- Relay, one switch for every gateway Hermes has, a section under Settings, Hermes: Relay · Settings, Hermes · off,
  · turning on, · on, · could not turn on (off, on and could not turn on with their light copies, turning on at the
  narrowest window), · states (and its light copy), · notes for the Backend.
- Providers, one panel per CLI: Providers · one panel per CLI · Codex, · Claude Code (Codex with its light copy and at
  the narrowest window), · states (and its light copy), · notes for the Backend.
- The task banner on the new interface's project page, in the agent's row of the team: Task banner · new interface,
  the project page's team (and its light copy).

For 2.0.5:
- Review, a project added by hand whose folder is gone, said once with its removal asking once (the orchestrator's
  decision of 19/10): the old-shop row of Review · projects and their repositories (each of its copies) and the state
  "a project whose folder is gone: remove asks once" of Review · projects and their repositories · states (and its
  light copy). A state within frames built in 2.0.4, so the counts above stay as they are. Not built: the window is
  not told of such a project (fs:list-projects leaves it out), and the removal of a project known only from its
  agents' paths is not decided yet.
- File panel, opened from anywhere (a terminal, Brain, Review, the Vault): File panel (2.0.5) · opened from an agent's
  terminal (its light copy, the narrowest window), · states (and its light copy), · notes for the Backend.
- Connectors and Decisions, approved on 17/10: Decisions · waiting, rules and decided, Decisions · nothing waits,
  Connectors · in use, Connectors · a fresh install (each with its light copy), and the add flow: Connectors · add a
  server · a command (and its light copy), · the catalogue, · states (and its light copy), · notes for the Backend.
- Browser beside an agent's terminal: Browser (2.0.5) · beside an agent's terminal (its light copy, the narrowest
  window), · states (and its light copy), · notes for the Backend.
- The app's language: Language (2.0.5) · Settings, General, Preferences (and its light copy), · notes.
- Design Mode and the project's profiles in the browser beside an agent's terminal: Browser (2.0.5) · Design Mode, an
  element sent to the agent (its light copy, the narrowest window), · profiles and what Design Mode sends (and its
  light copy).
- The file panel's explorer with git colours, its editor that saves as you type, quick open and a file or picture
  dropped into a prompt: File panel (2.0.5) · explorer with git colours and the editor (its light copy, the narrowest
  window), · quick open and a file dropped into a prompt (and its light copy).
- Terminal splits and a search through the scrollback: Terminal splits (2.0.5) · free splits and a search through the
  scrollback (its light copy, the narrowest window).

For 2.0.6 (the terminals, the agent that cannot start and the MEMORY.md notice are built, on their pages above):
- What the window shows of a note, the waiting digest, both zones and the owner's words: nothing new, said in Messages
  (2.0.6) · a note, the waiting digest, both zones · what the window shows (and its light copy). PR 561 gives the window
  no mark of a note, which never goes through a Chat room.

For 3.0.0, the older frames it keeps say session, agent or Workspace where they said terminal (15 frames, each with its light
copy): the page is the Workspace in the menu and in its title, its line and its `+ Agent`, the project page behind a card, the Resources tile `SESSIONS` and its notices, an
agent that cannot start, one signed out, one that left fullscreen, the task banner's window, the notice of the model servers and
the Claude accounts. Main writes some of these sentences itself (the machine's limit, `terminals.notice` and the 503's words): 3.0.0
changes them there, 2.1.x keeps its own. The notes to the code still name the terminal, which is what the code opens.

For the load window (C3 of the trace work, 27/11; new interface only, the engine is the Backend's; drawn first in PR 672, built
by #896, frames brought into this document on 14/12). **Not in 2.1.0**: there is no Load window page (JeanBrasse's
decision of 01/12). Nothing in the window leads to it or shows it, in any state: no entry in More, no row in the sidebar,
no Load agents card on a project's page (its load agents are in the team), and its address goes to the Dashboard. Its
code and these frames stay, without a way in, until they go:
- Where it shows: a 32 px row above More in the sidebar, from any page, while a window waits for the owner or runs;
  it opens the window as a card: Shell · Load window · a window waits,
  in the sidebar (and its light copy).
- The approval, the only place a window is approved (a click of the owner; no agent, token or message can): Shell ·
  Load window card · approval, · approval, refused lines, · approval, a private repo refused, · nothing to approve
  (each with its light copy).
- The approval when its pool moves or main refuses it: Shell · Load window card · approval, the pool written again,
  · approval, shown again after a stale approval, · approval, an error at its foot (each with its light copy).
- The window at work and after it: Shell · Load window card · running, · ended, · ended, no task started (each with its
  light copy).
- Shell · Load window · notes: where it shows and why, every state, and the four stop reasons (window end, the
  switch, the disk floor, an error), each in its sentence.
- Where the owner allows a project for load windows, the card's second view (a Window | Projects switch in its head,
  on every Load window card frame): Shell · Load window card · projects (and its light copy), one project per state:
  allowed (public), allowed by name (private), not allowed, no endpoint yet, refused because its traces are off. Each
  sets the endpoint, the model and the harnesses its load agents use. The approval links each refused project there.
  A folder that is not a git work tree, its row without controls: Shell · Load window card · projects, a folder that
  is not a git work tree (and its light copy).
- The load agents in the fleet: Shell · Load window · load agents on the project page (and its light copy), a Load
  agents card under the team, each marked, with its endpoint and model, and the memory line.
