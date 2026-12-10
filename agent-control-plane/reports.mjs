// Work reports from the agent activity ledger, and read-only git facts about project folders.
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";

// Hook tool activity sends a heartbeat at most every 4 minutes, so a longer silence inside a session is a pause.
// Agents' own reports (agent-report.ps1) have no heartbeats: their start-to-finish span counts, up to 4 hours.
const PAUSE_MS = 10 * 60_000, REPORT_SPAN_MS = 4 * 3_600_000;

export function duration(ms) {
  const min = Math.round(ms / 60_000);
  if (min < 1) return "under 1 min";
  if (min < 60) return min + " min";
  return Math.floor(min / 60) + " h" + (min % 60 ? " " + (min % 60) + " min" : "");
}

/**
 * Per project between `from` and `to`: about how long agents worked (gaps up to 10 min between one session's
 * reports; parallel sessions add up), how many sessions, and which reported tasks finished.
 * Subagents are left out: their parent session already covers that time.
 */
export function workSummary(raw, from, to, { hidden = () => false } = {}) {
  const byTask = new Map();
  for (const line of String(raw || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    const at = Date.parse(e?.timestamp);
    if (!e?.task_id || e.subagent || !(at >= from && at < to) || hidden(e.project) || hidden(e.workspace)) continue;
    if (!byTask.has(e.task_id)) byTask.set(e.task_id, []);
    byTask.get(e.task_id).push({ ...e, at });
  }
  const projects = new Map();
  let total = 0, sessions = 0;
  for (const events of byTask.values()) {
    events.sort((a, b) => a.at - b.at);
    const first = events[0];
    const name = first.project && first.project !== "Unassigned" ? String(first.project) : first.workspace ? "folder " + first.workspace : "Unassigned";
    const p = projects.get(name) || { name, ms: 0, sessions: 0, finished: [] };
    p.sessions++; sessions++;
    for (let i = 1; i < events.length; i++) {
      const prev = events[i - 1], gap = events[i].at - prev.at;
      if (gap <= (prev.source === "hook" ? PAUSE_MS : REPORT_SPAN_MS) && prev.event !== "done" && prev.event !== "blocked") { p.ms += gap; total += gap; }
    }
    // a hook "done" only means a session ended; an agent's own report names the work it finished
    for (const e of events) if (e.event === "done" && e.source !== "hook") p.finished.push(String(e.agent || "Agent").slice(0, 40) + ": " + String(e.task || "task").slice(0, 120));
    projects.set(name, p);
  }
  return { total, sessions, projects: [...projects.values()].sort((a, b) => b.ms - a.ms || b.sessions - a.sessions) };
}

export function workSummaryText(title, summary) {
  if (!summary.sessions) return "Spideyy, *" + title + "*\n\nNo agent sessions reported in this period.";
  const lines = ["Spideyy, *" + title + "*", "", "About *" + duration(summary.total) + "* of agent work in " + summary.sessions + " session(s).", "", "*By project*"];
  // runs that blocked or ended within a minute are one line, so the real work stays readable
  const shown = summary.projects.filter((p) => p.ms >= 60_000);
  const brief = summary.projects.length - shown.length;
  const clip = (name) => name.length > 32 ? name.slice(0, 31) + "…" : name;
  for (const p of shown.slice(0, 10)) lines.push("- *" + clip(p.name) + "* · " + duration(p.ms) + " · _" + p.sessions + " session(s)_");
  if (shown.length > 10) lines.push("_and " + (shown.length - 10) + " more_");
  if (brief) lines.push("_" + brief + " more with runs under 1 min_");
  const finished = new Map();  // the same task finished several times is one line with a count
  for (const p of summary.projects) for (const f of p.finished) finished.set(p.name + " · " + f, (finished.get(p.name + " · " + f) || 0) + 1);
  if (finished.size) lines.push("", "*Finished*", ...[...finished].slice(0, 8).map(([f, n]) => "- " + f + (n > 1 ? " (" + n + "×)" : "")));
  lines.push("", "_Time is estimated from agent reports; sessions running side by side add up._");
  return lines.join("\n");
}

// Read-only git: GIT_OPTIONAL_LOCKS=0 stops `git status` from rewriting the index while it looks.
function git(cwd, args) {
  return new Promise((resolve) => execFile("git", ["-C", cwd, ...args],
    { timeout: 8000, windowsHide: true, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
    (error, stdout) => resolve(error ? null : stdout)));
}

/** Branch, last commit, uncommitted file count and when those files were last changed; null outside a repository. */
export async function gitFacts(dir) {
  if (!dir || (await git(dir, ["rev-parse", "--is-inside-work-tree"]))?.trim() !== "true") return null;
  const [branch, last, status] = await Promise.all([
    git(dir, ["branch", "--show-current"]),
    git(dir, ["log", "-1", "--format=%cI%x09%s"]),
    git(dir, ["status", "--porcelain=v1"])
  ]);
  // shortcut: PROJECT_AUDIT.html is the device audit's output in every project folder, not work; extend if others appear
  const files = (status || "").split("\n").filter(Boolean).map((l) => l.slice(3).split(" -> ").pop().replace(/^"|"$/g, ""))
    .filter((f) => path.basename(f) !== "PROJECT_AUDIT.html");
  let lastTouched = 0;
  for (const file of files.slice(0, 200)) {
    try { lastTouched = Math.max(lastTouched, (await stat(path.join(dir, file))).mtimeMs); } catch { /* deleted files have no time */ }
  }
  const [when, ...subject] = (last || "").trim().split("\t");
  return {
    branch: (branch || "").trim() || "detached",
    lastCommit: when ? { at: Date.parse(when), subject: subject.join("\t").slice(0, 100) } : null,
    changed: files.length,
    lastTouched: lastTouched || null
  };
}

/**
 * Projects whose uncommitted changes were last touched between `days` and `maxDays` ago, oldest first. Older ones are
 * dormant folders, not forgotten work (on this PC most repositories hold months-old uncommitted files).
 */
export async function forgottenWork(projects, days, now = Date.now(), maxDays = 30, parallel = 4) {
  const queue = projects.filter((p) => p?.path), found = [];
  await Promise.all(Array.from({ length: parallel }, async () => {
    for (let p = queue.shift(); p; p = queue.shift()) {
      const facts = await gitFacts(p.path);
      const age = facts?.lastTouched ? now - facts.lastTouched : 0;
      if (facts?.changed && age > days * 86_400_000 && age <= maxDays * 86_400_000) found.push({ name: p.name, changed: facts.changed, lastTouched: facts.lastTouched });
    }
  }));
  return found.sort((a, b) => a.lastTouched - b.lastTouched);
}
