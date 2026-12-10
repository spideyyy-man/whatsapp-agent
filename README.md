# Spideyy WhatsApp Agent

This is the single workspace entry point for the local WhatsApp status assistant.

## Components

- `openwa-control\` is a directory junction to the existing `D:\spideyy\openwa-control` OpenWA runtime.
- `agent-control-plane\` is a directory junction to the existing `D:\spideyy\agent-control-plane` bot, dashboard, and local model code.
- `start-whatsapp-agent.ps1` starts the existing device services using their current startup logic.

The source remains in the original folders so the live startup task, OpenWA pairing, and local API configuration keep using the same paths. The junctions let you browse both codebases from this folder without creating divergent copies.

## Start

Open PowerShell and run:

```powershell
& 'D:\spideyy\whatsapp agent\start-whatsapp-agent.ps1'
```

The desktop shortcut first checks Ollama at `127.0.0.1:11434`. If it is not ready, it starts Ollama quietly, waits up to 45 seconds for its API, and reports how many models are available. It then checks/reuses the existing OpenWA and control-plane services. If Ollama is missing or fails to start, WhatsApp and the dashboard still start and the launcher shows a warning. All services stay on loopback. Open the local control-plane dashboard at `http://127.0.0.1:8790`; OpenWA's local dashboard is at `http://127.0.0.1:8080/dashboard/`.

## WhatsApp use

Use the linked account's direct self-chat:

- `buddy status` — overview of projects and agent activity.
- `buddy projects` or `buddy find <words>` — search the curated project list.
- `buddy project <name>` — view a project card.
- `buddy active`, `buddy agents`, `buddy history <project>` — activity and progress.
- `buddy proposals` — review proposed project-catalog changes.
- `buddy ask <question>` — ask the installed local model about the curated system/project context.

Only approve catalog proposals after reviewing them with `buddy approve <ID>`. The WhatsApp assistant is status and catalog focused; it cannot edit project source or perform Git pushes.

## Privacy and maintenance

- Keep OpenWA bound to `127.0.0.1`. The API key and paired session data stay in the existing ignored/private locations.
- Never read, copy, commit, or send `.env`, session files, QR codes, API keys, message bodies, or phone numbers.
- Maintain the OpenWA runtime through `openwa-control\` and the agent behavior through `agent-control-plane\`; do not edit a second copy.
- Read this folder's `AGENTS.md` and `D:\spideyy\agent_instruction.md` before making changes.
