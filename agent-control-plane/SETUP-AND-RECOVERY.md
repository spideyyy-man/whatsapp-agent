# Agent activity: setup and recovery

How the device's AI activity reaches the dashboard (`http://127.0.0.1:8790/?view=agents`) and WhatsApp (`buddy agents`,
`buddy sources`), and what to do after a restart or when a source goes quiet.

## Sources

| Source | What it proves | Where it comes from |
|---|---|---|
| **Hooks** (Claude Code, ChatGPT / Codex, Antigravity, Gemini CLI) | Confirmed work: one row per session, updated on every event | The apps run `D:\spideyy\agent-hook.ps1` -> `agent-report.ps1` -> `.agent-control\agent-events.jsonl` |
| **Agent reports** | Confirmed work described by the agent itself | Agents run `agent-report.ps1` by hand (`agent_instruction.md`) |
| **Jarvis observer** | Context only: which AI processes are running, on which project, in which app's window | JARVIS writes `%USERPROFILE%\.jarvis\observer\agents.json` every 10 s |

Only hooks and agent reports count as work. A Jarvis observation is shown as "Seen by Jarvis (not counted)", even when
the app is open and busy. If a source stops, the dashboard and `buddy sources` say so instead of guessing.

Session states: **Working** (signal in the last 10 min) · **Open, idle** (its last turn finished; hidden after 12 h) ·
**Stale** (was working, no signal for 10 min - closed, crashed or lost hooks) · **Interrupted** · **Waiting** /
**Blocked** (agent reports) · **Complete** (session ended). "Start not seen" means the first signal was not the start
(an untrusted start hook, or JARVIS/the app restarted mid-session).

## After a Windows restart

1. **Services:** the scheduled task "Spideyy Agent Control Plane" starts Ollama, OpenWA and the dashboard at sign-in. If
   not: double-click `D:\spideyy\whatsapp agent\Start WhatsApp Agent.cmd` (or run
   `D:\spideyy\agent-control-plane\start-device-control.ps1`).
2. **WhatsApp:** if the dashboard shows the WhatsApp bridge offline or not ready, open the OpenWA dashboard and re-pair
   with a QR scan if it asks. Restarting the bridge cannot replace a required scan.
3. **JARVIS:** starts with Windows (`JARVIS.vbs` in the Startup folder) or from its desktop shortcut. The observer appears
   within ~10 s of JARVIS starting.
4. **Check every source** (read-only, prints no secrets):

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File D:\spideyy\check-agent-sources.ps1
   ```

5. Send one prompt in each AI app, then `buddy sources` (WhatsApp) or the Agents page: each app should show
   "Reporting" and a row for its session.

## Hooks: install, reload, trust

- Install or repair (merges into existing settings, keeps other hooks):
  `D:\spideyy\install-agent-hooks.ps1` (Claude Code, Gemini CLI, Codex) and `D:\spideyy\install-antigravity-hooks.ps1`.
- **Never edit the hook command lines by hand.** Codex trusts each hook by a hash of its definition; behaviour changes
  belong in `agent-hook.ps1`, which needs no new trust.
- **Codex:** Settings > Hooks (or `/hooks` in the CLI) - review and trust every `agent-hook.ps1` entry. The check script
  lists the ones without a trust entry (on 2026-11-28: SessionStart and Interrupt). Without SessionStart a new thread
  appears at its first prompt or tool call ("start not seen"); without Interrupt an interrupted turn shows as idle or stale.
- **Claude Code / Gemini CLI:** read settings at start - restart open sessions after a hook change.
- **Antigravity:** Customizations > Hooks shows them; restart Antigravity once after a change.

## Troubleshooting

| Symptom | Look at | Fix |
|---|---|---|
| An app never appears | `check-agent-sources.ps1` "Hook signals"; `.agent-control\hook-diagnostics.jsonl` | Missing hooks: run the installer. Codex: trust the hooks. Restart the app. |
| Diagnostics show `hook-error` | the `error` field (exception type and line) | Fix `agent-hook.ps1`; test with a copy as in "Testing" below |
| `report-failed` | `agent-report.ps1` runs? the ledger file writable? | Run `agent-report.ps1` by hand once to see the error |
| Rows say `Unassigned (folder X)` | the folder is not in the project catalog or `PROJECT_REGISTRY.json` | Propose the project (`agent-catalog-proposal.ps1`) or refresh the registry |
| A session stays "Stale" | the app was closed or crashed without SessionEnd | Nothing to do; it stays listed as stale until a new signal or the next session |
| Hooks are slow or time out | CPU and memory load (each hook starts PowerShell; 2-3 s on a quiet machine, 20+ s at 100% CPU) | Close heavy apps; the apps kill a hook after its timeout, and that signal is lost |
| Jarvis observer "not running" | JARVIS is closed | Start JARVIS; nothing else depends on it |
| Dashboard stuck on "Connecting" | browser console | Fixed 2026-11-28 (the page's `$()` helper); reload the page |

## WhatsApp messages from JARVIS

JARVIS sends WhatsApp messages to people you already chat with through this server's send-only gateway
(`/api/gateway/whatsapp/contacts`, `/api/gateway/whatsapp/send`). The OpenWA key stays here; JARVIS holds a separate
token (`.private\jarvis-gateway.token`, created at first start). Every message is shown to you first in JARVIS - the exact
contact and text - and needs its own "yes". The gateway allows your existing one-to-one chats only, named as your contacts show them (no groups, no new numbers,
no reading chat contents), 2000 characters, 10 messages per 10 minutes and 60 per day, and logs each attempt without its text in
`D:\spideyy\.agent-control\whatsapp-gateway.jsonl`. OpenWA can only start chats with people who already have a chat with
you (a new chat needs a paid OpenWA licence).

If JARVIS says WhatsApp is not connected, Buddy stops answering commands, or the gateway log shows `detached Frame`:
OpenWA's WhatsApp Web page broke (its health check can still say ready). Buddy notices within a minute (the dashboard
shows "Not answering") and the watchdog restarts the bridge after 10 minutes. To restart it by hand, stop the process on
port 8080 together with its Chrome (`taskkill /PID <pid> /T /F`; `Stop-Process` alone leaves Chrome holding the
session); the watchdog starts it again within about 2 minutes. Re-pair with a QR scan only if it asks.

## Privacy

Hooks store provider, app, a hashed session ID, project, folder name (only when unassigned) and lifecycle. Never
prompts, transcripts, tool input/output, credentials or window text. The Jarvis observer holds agent kind, project, CPU
yes/no and the window's app name - no window titles, screen text, screenshots, paths or command lines. HYATT projects
are excluded at every step (hook, ledger reader, observer, dashboard).

## Testing changes safely

Never test against the live ledger: copy `agent-hook.ps1`, `agent-report.ps1` and `PROJECT_REGISTRY.json` into an empty
folder, point the copy's `$root` at that folder, and pipe sample payloads into it. Run a copy of the control plane with
`CONTROL_PORT=8799`, `WA_API_KEY=` (empty: it cannot reach WhatsApp) and `JARVIS_OBSERVER_FILE` pointing at a test file.
Unit tests: `node --test` in `D:\spideyy\agent-control-plane` (activity.test.mjs).
