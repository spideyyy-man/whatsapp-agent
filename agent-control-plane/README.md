# Spideyy Agent Control Plane

A local-first status view and WhatsApp self-chat helper for the development device.

## What it connects

- The device repository index at `D:\spideyy\PROJECT_REGISTRY.json`; dashboard and lookups combine reviewed catalog entries with detected repositories not yet reviewed.
- Agent lifecycle reports in `D:\spideyy\.agent-control\agent-events.jsonl`, written by `D:\spideyy\agent-report.ps1`.
- OpenWA Easy API at `127.0.0.1:8080`.
- Ollama at `127.0.0.1:11434`.
- JARVIS approved shared memory through a narrow, local read-only search endpoint.

The app listens only on `127.0.0.1:8790`. It has no third-party packages and does not expose an internet-facing endpoint.

## Start

From PowerShell:

```powershell
& 'D:\spideyy\agent-control-plane\start-control-plane.ps1'
```

Open `http://127.0.0.1:8790`. At Windows sign-in, a hidden watchdog runs the startup check and monitors Ollama, OpenWA, and the dashboard. It restarts a service after repeated health failures and writes short status notes to `D:\spideyy\.agent-control\watchdog.log`. OpenWA's WhatsApp page can freeze while its health check still says ready: Buddy asks it every minute, reports in `/api/health` since when it has not answered, and the watchdog restarts the bridge (with its Chrome) after 10 minutes, at most once per 30 minutes. Buddy then tells you on WhatsApp the time window in which commands may have been missed. If OpenWA responds but its WhatsApp session needs pairing, check the dashboard; restarting the bridge cannot replace a required QR scan. A bridge that stays in its starting state for 15 minutes without a QR code is stuck, and the watchdog restarts it (at most once per 30 minutes). While a bridge started in the last 30 minutes is still coming up, the watchdog does not start a second one beside it. The startup task also re-checks every 5 minutes and starts the watchdog again if it was closed. When WhatsApp needs pairing or its bridge stops, the watchdog shows a Windows notification (Buddy cannot warn you on WhatsApp then). If the dashboard service crashes it writes one line (error type and code location only) to `D:\spideyy\.agent-control\control-plane-errors.log`. To restart services, use the scheduled task (`Start-ScheduledTask 'Spideyy Agent Control Plane'`) rather than a terminal: processes started from a terminal can end with it. To start the system manually, double-click `D:\spideyy\whatsapp agent\Start WhatsApp Agent.cmd` or run `start-device-control.ps1`.

## WhatsApp self-chat

Use the existing self-chat for the linked WhatsApp account. Commands may begin with `buddy` or `/agent`; the dashboard recommends `buddy`:

- `buddy status` (device, agents and projects on one screen)
- `buddy device` (CPU, memory, disks, uptime, services, the apps using the most memory; read-only)
- `buddy run [tonight] <project> [haiku|sonnet|opus]: <task>`, `buddy start <code>`, `buddy allow <code>`, `buddy deny <code>`, `buddy runs`, `buddy stop <number>`, `buddy changes <number>`, `buddy continue <number>: <more>`, `buddy clean <number>` + `buddy confirm <code>` (Claude Code agent runs; see Safety below)
- A voice note in the self-chat that starts with "Buddy" (up to 60 s) is handled as that typed command; the reply starts with what Buddy heard. OpenWA decrypts the audio, `transcribe.py` writes it out with faster-whisper (`base`, English, offline from the local model cache; Python from `BUDDY_WHISPER_PYTHON`, by default EDIT2's `.venv-whisper`; needs `ffmpeg` on PATH), and the audio file is deleted at once. Other voice notes are memos and are ignored. On this PC a note takes about a minute and a half to write out when memory is short.
- `buddy agents`
- `buddy active` (only work in progress now; ChatGPT browser generation indicators in a separate section)
- `buddy reporters` (each source, its connection state and the tasks it is reporting now)
- `buddy attention` (what needs a look; repeats of the same problem are one numbered item) and `buddy ack <number>` / `buddy ack all` (hide it from Buddy's views and counts until that task reports again; kept in `.private/acknowledged.json`)
- `buddy sources` (or `buddy hooks`: whether each AI app's hooks, agent reports and the Jarvis observer are reporting)
- `buddy projects`
- `buddy projects <search>`
- `buddy project <name>`
- `buddy ask <question>`; `buddy more` continues an answer that was cut short; `buddy forget` clears the conversation. Short questions that live data answers exactly (what needs a look, what is running, how the PC is doing, what agents did today or this week, an overview) get that data instead of the model, marked "Answered from live data". A question naming one project also gets its git state and the start of its README. The model answers one question at a time; others wait their turn while every other command keeps answering at once. When Ollama is down or too slow, Buddy says so and answers what it can without the model.
- `buddy today`, `buddy week` (agent work per project: about how long, sessions, finished tasks; estimated from agent reports)
- `buddy note <text>` (a new note in `D:\spideyy\second-brain\Inbox`, or `BUDDY_NOTES_DIR`; never overwrites)
- `buddy remind 30m <text>` (also `2h15m`, `2d`, or a time like `17:30`), `buddy reminders`, `buddy reminders cancel <number>` / `all`
- `buddy quiet hours 23:00-08:00` / `off`: alerts during those hours wait for the morning digest
- `buddy help` lists every command; a mistyped command gets "Did you mean…" at once instead of going to the model.
- `buddy proposals`, `buddy approve <ID>`, `buddy reject <ID>` — owner review of project-catalog proposals only.

Automatic messages: session start/end, blocked or waiting tasks, memory under 1 GB or a disk under 10 GB free (when it lasts 5 minutes; then at most every 3 hours for memory, daily per disk), a reminder when an agent has waited for permission over 10 minutes (once per wait), and "ChatGPT finished" when a browser answer of 2 minutes or more ends. The morning digest adds alerts held during quiet hours and projects whose uncommitted changes have sat for 3 to 30 days (older ones count as dormant); on Mondays a 7-day work report follows. Times use `Asia/Kolkata` unless `BUDDY_TIME_ZONE` is set.

The bridge only responds to `buddy` or `/agent` commands sent by the linked account to its own direct self-chat; it ignores other people and groups. It uses the private self-chat `@lid` verified from an outgoing message addressed to the linked account itself, and stores that alias under the ignored `.private` folder. The listener still requires an outgoing, non-group event whose chat destination matches the verified self-chat ID. The dashboard shows count-only diagnostics for messages seen, commands handled, and replies accepted. It sends compact formatted updates when a session starts or ends, or a task blocks or waits for permission (not for every turn or subagent; nothing while `buddy quiet on`). HYATT project activity is excluded by default.

## Agent activity: hooks, reports and the Jarvis observer

Four kinds of source, kept apart everywhere (`activity.mjs`):

- **Hook-confirmed work.** Claude Code, ChatGPT / Codex, Antigravity and Gemini CLI hooks run `D:\spideyy\agent-hook.ps1`. Each session (and subagent) keeps one task ID for its life, so repeated events update one row and parallel sessions stay separate. States: working, open-idle, stale (no signal for 10 min while working), interrupted, ended. A session whose start was missed is shown with "start not seen".
- **Agent reports.** Agents' own `agent-report.ps1` calls (schema 1), unchanged. Forge AI reports run start and final done/blocked status through the same script; detailed run records stay in Forge.
- **Observed context.** JARVIS publishes the AI agent processes it sees (`%USERPROFILE%\.jarvis\observer\agents.json`: kind, project, CPU yes/no, which app's window). Shown as "Seen by Jarvis (not counted)" and never added to the active counts. Set `JARVIS_OBSERVER_FILE` to move it, or to an empty value to turn it off.
- **Browser extension (optional).** `buddy-browser` (load unpacked in each Chrome/Edge/Brave profile) reports, per ChatGPT tab, only the tab id, whether ChatGPT's stop control is showing (`generation-indicator`, `idle`, or `unknown` when the tab is loading or asleep) and since when: no conversation text, titles or addresses. Detection uses ChatGPT's own `data-stop-generating` / `data-stop-label` markers, so it works in any UI language, and ignores gaps under 1.5 s (thinking, tool use) so one answer is one generation. Each report re-reads every tab and re-installs the detector where it is missing (after an update or reload). The toolbar icon shows how many tabs are generating, or `!` when Buddy is unreachable or the code was rejected; the popup lists the tabs (titles shown there stay in the browser). Both site permissions are opt-in from its popup; it pairs with the code on the dashboard's Agents page (`.private/browser-reporter.token`, never in `/api/status`). It reports to `POST /api/browser/report` every 30 s and within about a second when generation starts or stops (retrying after 5 s when Buddy is down); the receiver refuses web-page origins and requests without the code. A profile silent for 65 s shows as disconnected and leaves the current view; after 30 min it is forgotten. Browser indicators are never counted as agent work. **Unpair all browsers** on the dashboard issues a new code.

`GET /api/status` has `activity` (`confirmed`, `idle`, `attention`, `observed`, `sources`, `counts`) next to the earlier fields. Every hook call is logged with its result in `D:\spideyy\.agent-control\hook-diagnostics.jsonl`; prompts are never recorded. Past 2 MB that log moves to `.agent-control\archive\` (kept) and a new one starts with its last 3000 lines. Codex requires review/trust for its hooks in **Settings -> Hooks**; Antigravity's hooks live in `%USERPROFILE%\.gemini\config\hooks.json` (**Customizations -> Hooks**, restart once after a change).

**WhatsApp gateway for JARVIS** (`whatsapp-gateway.mjs`): send-only, token-protected, the owner's existing one-to-one chats only, rate-limited, logged without message text; JARVIS asks the owner before each message. Details in `SETUP-AND-RECOVERY.md`.

The current view drops finished work and anything abandoned: working sessions silent for 2 h, idle or interrupted ones after 12 h, waiting/blocked/unknown reports after 24 h. Buddy works fully without JARVIS; the observer is optional context. `GET /api/activity` serves the activity view alone (the dashboard refreshes it every 3 s).

Check everything with `D:\spideyy\check-agent-sources.ps1`; recovery steps are in `SETUP-AND-RECOVERY.md`. Tests: `npm test` (the WhatsApp commands are tested on a temporary copy of the app, never the real `.private` state).

## Local model

The selected local model is read from the saved dashboard preference. Only installed Ollama models are selectable. Each question sends about 4,500 tokens of reference; the model's window is 8,192, so the project list is compact (name, category, status; a short description for reviewed projects). On this PC the first question after 5 idle minutes takes about 2.5 minutes (4 when the PC is busy) while the model reads that reference; follow-ups reuse Ollama's cache and take under a minute. Buddy waits up to 6 minutes, and its waiting message says when the model has to start first. The model also gets the `buddy attention` list, so it can answer what needs a look. Each answer receives `SYSTEM_CONTEXT.md` plus the live non-HYATT repository registry and visible task summary. This is curated system/project metadata, not a scan of project source code. The model cannot access tools or change files.

The current selected model is shown in the dashboard and can be changed there when desired.

## Creation Studio

Open `http://127.0.0.1:8790/creation` to hold separate saved conversations for Claude skills, shared agent skills, and project documents. It can prepare project plans, feature specifications, decision records, and project briefs. For selected project work, it uses the catalog entry and a bounded README.md excerpt when available; it does not scan the rest of the project.

Review drafts in the page, edit them, save draft edits, or download them. A file is written only after the owner selects **Approve & Save new file**. Existing files are never overwritten. Skills go to the owner’s `.claude/skills` or `.agents/skills` folders; project documents go into the matching `docs/plans`, `docs/specs`, `docs/decisions`, or `docs/briefs` folder under an eligible reviewed non-HYATT project. Chat data stays in the ignored `agent-control-plane/.private/creation-studio.json`; at most 30 chats are retained. Conversation export is initiated by the owner in the local dashboard.

## Safety and current limits

- Normal WhatsApp status/search/ask commands are read-only. The project catalog changes only on the owner's explicit approval or rejection of a pending, validated proposal. The other writes are the owner's own: `buddy note` files in the notes Inbox, and reminders, dismissed items, alert settings and the last few `buddy ask` turns (cleared by `buddy forget` or after a day) in the ignored `.private` folder.
- Git facts are read with `GIT_OPTIONAL_LOCKS=0`, so looking never rewrites a repository's index.
- No general-purpose approval gateway exists: Git pushes, JARVIS memory approvals and task assignment are unavailable from WhatsApp. Code edits and shell commands happen only inside an agent run (below).
- Agent runs (`buddy run <project>: <task>`): Buddy answers with the plan and a 4-digit code; `buddy start <code>` (within 10 minutes) creates a git worktree on a new branch `buddy/<task>-<n>` under `D:\spideyy\_worktrees\buddy` from the project's last commit, and starts Claude Code there headless (`claude -p`), signed in to the spideyy account as `spideyy.cmd` does, with the account's default model. Uncommitted work in the project folder is not copied and never touched. A PreToolUse hook (`run-hook.mjs`, fail-closed) decides every tool call:
  - allowed: reading and editing files inside the worktree (not its `.git` or `.claude`), `git status/diff/log/show`, `git branch`, `ls`, `pwd`;
  - your call on WhatsApp: any other shell command, web pages and web searches. The message shows the command exactly; reply `buddy allow <code>` or `buddy deny <code>`. No answer in 10 minutes, or WhatsApp unreachable, denies it. Allowing a command runs code in the worktree, which the agent may have changed;
  - always denied: `git push`, the GitHub CLI, MCP tools and connectors, cloud agents, files outside the worktree, private places (`.account`, `openwa-control`, `.private`, `.env`, `.ssh`), commands with hidden characters or over 600 characters.
  One run at a time; it stops after 60 minutes or on `buddy stop <n>`. The finish message has Claude's summary, the change count, the branch and the folder; when Claude's usage limit stopped it, which limit and when it resets. Review and merge on the PC. Runs use your Claude plan's usage. Run records are in `.private\agent-runs.json`; a Buddy restart marks a running run as lost.
  - `buddy run forge sonnet: …` picks the model (haiku, sonnet or opus); without one the account's default is used.
  - `buddy runs` shows a running run's steps and its last one ("14 steps · last: editing parser.ts"), read from Claude's `stream-json` output.
  - `buddy changes <n>` lists the files a run changed (from its worktree, read-only).
  - `buddy continue <n>: <more>` plans more work for a finished run: after `buddy start <code>` the same Claude session (`--resume`) goes on in the same worktree and branch, under the same rules.
  - `buddy run tonight <project>: …` waits after `buddy start <code>`: it starts between 23:00 and 07:00 once 1.5 GB of memory is free and no other run is working, and gives up (with a message) when the night passes. One waiting run at a time; `buddy stop <n>` cancels it. What it asks while you sleep is denied after 10 minutes.
  - `buddy clean <n>` then `buddy confirm <code>` removes a run's worktree with `git worktree remove` (never `--force`), only when nothing in it is uncommitted and only under `D:\spideyy\_worktrees\buddy`; the branch and its commits stay.
- Agents must read `D:\spideyy\agent_instruction.md` and use `D:\spideyy\agent-report.ps1`; unreported work will not appear as active.
- Activity is based on hooks and agent reports. Installed runtimes, open windows and Jarvis observations are not counted as active agents.
- Projects discovered in the device repository index appear as `Needs review` until the curated catalog recognizes them. Discovery does not alter the catalog or guess a project category.
- The app does not log message bodies or send replies outside the linked account's self-chat. Message text is stored only where the owner asked for it: notes, reminders, and the short `buddy ask` memory.

See `SYSTEM_CONTEXT.md` for the compact runtime reference, `D:\spideyy\SYSTEM-ARCHITECTURE.md` for canonical component boundaries, and `D:\spideyy\PROJECT_MAP.md` plus `D:\spideyy\agent_instruction.md` for device-wide instructions.

## Shared memory integration

The buddy ask command retrieves approved global memory and, when exactly one catalog project is named, that project's approved memory from JARVIS. This is read-only; proposals and review remain in JARVIS. The bridge uses a separate local token at %USERPROFILE%\.jarvis\integrations\control-plane.token. If JARVIS is offline, the WhatsApp assistant continues with its existing curated context.
