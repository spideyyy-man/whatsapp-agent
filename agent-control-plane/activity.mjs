// Multi-source agent activity: one normalized view of
//   1. hook-confirmed work  - lifecycle events the AI apps' hooks (and agents' own reports) write to the ledger,
//   2. observed context     - what an optional observer (JARVIS) can see: agent processes, their project, CPU use and
//                             which app's window they run in. Never counted as active work.
//   3. source health        - whether each source is reporting, quiet, failing or unavailable.
// Pure functions (no I/O except readObserver, which takes the file reader), so `node --test` covers them.

import path from "node:path";

export const STALE_MINUTES = 10;          // working session without a signal for this long -> stale
export const IDLE_HOURS = 12;             // open-but-idle or interrupted session without a signal for this long -> expired (hidden)
export const GONE_HOURS = 2;              // working session silent this long -> expired: the app closed without an end event
export const ATTENTION_HOURS = 24;        // waiting / blocked / unknown report older than this -> expired (hidden)
export const OBSERVER_FRESH_SECONDS = 60; // observer file older than this -> the observer is not running
export const PROVIDERS = { Codex: "ChatGPT / Codex", Claude: "Claude Code", Antigravity: "Antigravity", Gemini: "Gemini CLI" };
const WORKING = new Set(["start", "progress", "heartbeat"]);
const CORE_SOURCES = new Set(["Codex", "Claude", "Antigravity"]);  // expected on this device; JARVIS and the browser are optional
const HOOK_ERRORS = new Set(["hook-error", "report-failed", "lock-timeout"]);

export function text(value, limit = 120) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit);
}

export function normalizeKey(value) {
  return String(value ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
}

export function providerOf(row) {
  if (row.provider && PROVIDERS[row.provider]) return row.provider;
  const name = normalizeKey(row.agent);
  if (name.includes("codex") || name.includes("openai") || name.includes("chatgpt")) return "Codex";
  if (name.includes("claude") || name.includes("anthropic")) return "Claude";
  if (name.includes("antigravity")) return "Antigravity";
  if (name.includes("gemini")) return "Gemini";
  return "Other";
}

/** Status of a task/session from its latest ledger event. */
export function statusOf(event, updatedMs, now = Date.now()) {
  const state = String(event || "").toLowerCase();
  const age = now - updatedMs;
  if (age < -120_000) return "unknown";  // a future event must never be counted as active work
  const after = (hours, status) => age > hours * 3_600_000 ? "expired" : status;
  if (WORKING.has(state)) return age > STALE_MINUTES * 60_000 ? after(GONE_HOURS, "stale") : "active";
  if (state === "idle") return after(IDLE_HOURS, "idle");
  if (state === "interrupted") return after(IDLE_HOURS, "interrupted");
  if (state === "blocked") return after(ATTENTION_HOURS, "blocked");
  if (state === "permission") return after(ATTENTION_HOURS, "waiting");
  if (state === "done") return "completed";
  return after(ATTENTION_HOURS, "unknown");
}

/** One ledger line (schema 1 or 2) -> the normalized session/task record. */
export function normalizeTask(row, ms, now = Date.now()) {
  const provider = providerOf(row);
  const source = row.source === "hook" ? "hook" : "manual";
  return {
    taskId: text(row.task_id, 80),
    provider,
    app: text(row.app || PROVIDERS[provider] || row.agent || "Other", 40),
    agent: text(row.agent || "Unknown agent", 80),
    session: text(row.session || "", 40),
    subagent: text(row.subagent || "", 20),
    parentTaskId: text(row.parent_task_id || "", 80),
    project: text(row.project || "Unassigned", 100),
    workspace: text(row.workspace || "", 80),
    task: text(row.task || "Unnamed task", 180),
    event: text(row.event || "", 20),
    status: statusOf(row.event, ms, now),
    source,
    confidence: row.confidence === "inferred" ? "inferred" : "confirmed",
    hookEvent: text(row.hook_event || "", 30),
    updatedAt: row.timestamp
  };
}

/** Latest event per task ID from the ledger text (malformed or half-written lines are skipped). */
export function latestTasks(raw, now = Date.now(), maxLines = 10000) {
  const latest = new Map();
  for (const line of String(raw || "").split(/\r?\n/).slice(-maxLines)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!row.task_id || !row.timestamp) continue;
      const ms = Date.parse(row.timestamp);
      if (!Number.isFinite(ms)) continue;
      const prev = latest.get(String(row.task_id));
      if (!prev || ms >= prev.ms) latest.set(String(row.task_id), { row, ms });
    } catch { /* another writer may be mid-append */ }
  }
  return [...latest.values()].map(({ row, ms }) => normalizeTask(row, ms, now))
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

/** Health of each provider's hooks from the hook diagnostics log (metadata only: no prompts are ever logged). */
export function hookHealth(raw, now = Date.now(), windowHours = 24) {
  const since = now - windowHours * 3_600_000;
  const out = Object.fromEntries(Object.entries(PROVIDERS).map(([provider, app]) => [provider,
    { provider, app, kind: "hooks", lastSignal: null, lastResult: "", signals: 0, written: 0, errors: 0, issues: 0, sessions: new Set(), events: new Set() }]));
  const issueResults = new Set(["empty-payload", "missing-session-id", "no-session-state", "project-unmatched", "end-without-session"]);
  for (const line of String(raw || "").split(/\r?\n/).slice(-5000)) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const h = out[row.provider];
    const at = Date.parse(row.timestamp);
    if (!h || !Number.isFinite(at)) continue;
    if (!h.lastSignal || at > Date.parse(h.lastSignal)) { h.lastSignal = row.timestamp; h.lastResult = text(row.result, 40); }
    if (at < since || at > now + 120_000) continue;
    h.signals++;
    if (String(row.result || "").startsWith("reported-")) h.written++;
    if (HOOK_ERRORS.has(row.result)) h.errors++;
    if (issueResults.has(row.result)) h.issues++;
    if (row.session) h.sessions.add(row.session);
    if (row.event) h.events.add(text(row.event, 30));
  }
  return Object.values(out).map((h) => {
    const age = h.lastSignal ? now - Date.parse(h.lastSignal) : Infinity;
    let state;
    if (!h.lastSignal) state = "never";
    else if (age < -120_000) state = "clock-skew";
    else if (age > windowHours * 3_600_000 || !h.signals) state = "quiet";
    else if (HOOK_ERRORS.has(h.lastResult)) state = "failing";
    else if (issueResults.has(h.lastResult)) state = "degraded";
    else if (String(h.lastResult).startsWith("reported-")) state = "reporting";
    else state = "signals";  // hook ran, but this event did not append a new task event
    return { provider: h.provider, app: h.app, kind: h.kind, state, lastSignal: h.lastSignal, lastResult: h.lastResult,
      signals: h.signals, written: h.written, errors: h.errors, issues: h.issues, sessions: h.sessions.size, events: [...h.events].sort() };
  });
}

const OBSERVER_KINDS = { "Claude Code": "Claude", Codex: "Codex", Antigravity: "Antigravity", "Gemini CLI": "Gemini" };

/** Adapter for an observer file (JARVIS: ~/.jarvis/observer/agents.json). Returns its state and the agents it sees.
 *  Contract (schema 1): {schema, observer, generated_at, capabilities: {...}, agents: [{kind, project, cpu_active,
 *  window_app, window_visible}]}. Anything else -> "unavailable" with the reason; titles or screen text are ignored. */
export async function readObserver(file, readFileFn, now = Date.now(), isExcluded = () => false) {
  const base = { name: "Jarvis", kind: "observer", file, state: "unavailable", reason: "", at: null, capabilities: {}, openApps: [], agents: [] };
  let data;
  try { data = JSON.parse(String(await readFileFn(file, "utf8")).replace(/^\uFEFF/, "")); }  // Windows tools may add a BOM
  catch (error) { return { ...base, reason: error?.code === "ENOENT" ? "JARVIS has not published an observation yet" : "observation file unreadable" }; }
  if (!data || data.schema !== 1 || !Array.isArray(data.agents)) return { ...base, reason: "unknown observation format" };
  const at = Date.parse(data.generated_at);
  if (!Number.isFinite(at)) return { ...base, reason: "observation has no time" };
  const ageMs = now - at;
  if (ageMs < -120_000) return { ...base, reason: "observation clock is ahead of this device" };
  const fresh = ageMs <= OBSERVER_FRESH_SECONDS * 1000;
  const caps = data.capabilities && typeof data.capabilities === "object" ? data.capabilities : {};
  const knownApps = new Set(["ChatGPT", "Claude", "Antigravity", "Gemini"]);
  const openApps = [...new Set((Array.isArray(data.open_apps) ? data.open_apps : [])
    .map((app) => text(app, 30)).filter((app) => knownApps.has(app)))];
  const placeholders = new Set(["", "no folder", "no project folder", "unassigned", "unknown", "unknown project"]);
  const agents = data.agents.filter((a) => a && typeof a === "object").slice(0, 500).map((a) => {
    const kind = text(a.kind, 40);
    const rawProject = text(a.project || "", 100);
    const project = placeholders.has(normalizeKey(rawProject)) ? "" : rawProject;
    return {
      provider: OBSERVER_KINDS[kind] || "Other",
      app: PROVIDERS[OBSERVER_KINDS[kind]] || kind || "Unknown",
      project,
      projectKnown: Boolean(project),
      cpuActive: Boolean(a.cpu_active),
      windowApp: text(a.window_app || "", 40),
      windowVisible: Boolean(a.window_visible)
    };
  }).filter((a) => !a.projectKnown || !isExcluded(a.project));
  return {
    ...base,
    state: fresh ? "available" : "stale",
    reason: fresh ? "" : "JARVIS is not running (last observation " + Math.max(0, Math.round(ageMs / 60000)) + " min ago)",
    at: data.generated_at,
    capabilities: { processes: Boolean(caps.process_scan), windows: Boolean(caps.window_presence), screenText: false },
    openApps: fresh ? openApps : [],
    agents: fresh ? agents : []
  };
}

export function sameProject(a, b) {
  const x = normalizeKey(a), y = normalizeKey(b);
  if (!x || !y) return false;
  return x === y || normalizeKey(path.basename(String(a).replace(/\\/g, "/"))) === y || x === normalizeKey(path.basename(String(b).replace(/\\/g, "/")));
}

/** Everything the dashboard and WhatsApp need, with confirmed work and observed context kept apart. */
export function buildActivity({ tasks, observer, hooks, browser, now = Date.now() }) {
  const live = tasks.filter((t) => t.status !== "expired");
  const confirmed = live.filter((t) => t.status === "active");
  const idle = live.filter((t) => t.status === "idle");
  const attention = live.filter((t) => ["stale", "interrupted", "waiting", "blocked", "unknown"].includes(t.status));
  const sessionsFor = (provider, project) => [...confirmed, ...idle].filter((t) =>
    t.provider === provider && (sameProject(t.project, project) || (t.workspace && sameProject(t.workspace, project))));
  const observed = (observer?.agents || []).map((a) => {
    const matches = sessionsFor(a.provider, a.project);
    return { ...a, hookConfirmed: matches.some((t) => t.status === "active"), hookSession: matches[0]?.taskId || "" };
  });
  const manualRecent = tasks.filter((t) => t.source === "manual" && now - Date.parse(t.updatedAt) < 24 * 3_600_000);
  const sources = [
    ...(hooks || []),
    { provider: "Manual", app: "Agent reports", kind: "reports", state: manualRecent.length ? "reporting" : "quiet",
      lastSignal: manualRecent[0]?.updatedAt || null, written: manualRecent.length },
    observer ? { provider: "Jarvis", app: "JARVIS observer", kind: "observer", state: observer.state, lastSignal: observer.at, reason: observer.reason,
      capabilities: observer.capabilities, openApps: observer.openApps || [] } :
      { provider: "Jarvis", app: "JARVIS observer", kind: "observer", state: "unavailable", reason: "not configured", openApps: [] },
    browserSource(browser)
  ];
  const b = browser || { instances: [], connected: 0, tabs: 0, generating: 0 };
  return {
    confirmed, idle, attention, observed, sources, browser: b, openApps: observer?.openApps || [],
    counts: {
      confirmedSessions: confirmed.length,
      confirmedAgents: new Set(confirmed.map((t) => t.agent)).size,
      idle: idle.length,
      stale: attention.filter((t) => t.status === "stale").length,
      interrupted: attention.filter((t) => t.status === "interrupted").length,
      waiting: attention.filter((t) => t.status === "waiting").length,
      blocked: attention.filter((t) => t.status === "blocked").length,
      unknown: attention.filter((t) => t.status === "unknown").length,
      attentionItems: attentionGroups(attention).length,  // what buddy attention numbers; repeats of one problem are one item
      observed: observed.length,
      observedOnly: observed.filter((a) => !a.hookConfirmed).length,
      browserTabs: b.tabs,
      browserGenerating: b.generating
    }
  };
}

/** The opt-in browser extension as a source: per browser profile, connected or disconnected (see browser-registry.mjs). */
function browserSource(browser) {
  const instances = browser?.instances || [];
  const last = instances.map((i) => i.lastReport).sort().at(-1) || null;
  return { provider: "Browser", app: "Browser extension (ChatGPT tabs)", kind: "browser", instances, lastSignal: last,
    state: browser?.connected ? "reporting" : instances.length ? "disconnected" : "never",
    reason: browser?.connected ? "" : instances.length ? "no report for over a minute: browser closed or Buddy unreachable" : "optional; no browser connected" };
}

function browserLines(view, now = Date.now()) {
  const b = view.browser || { instances: [] };
  if (!b.instances.length) return ["- no browser connected (optional)"];
  return b.instances.slice(0, 6).map((i) => "- " + i.browser + (i.profile ? " · " + i.profile : "") + ": " + (!i.connected ? "disconnected" :
    (i.generating ? "generating in " + i.generating + " of " + i.tabs + " ChatGPT tab(s)" + (i.generatingSince ? " for " + lasting(i.generatingSince, now) : "")
      : i.tabs + " ChatGPT tab(s), none generating") + (i.unreadable ? ", " + i.unreadable + " not readable (loading or asleep)" : "")));
}

function lasting(iso, now) {
  const min = Math.floor((now - Date.parse(iso)) / 60000);
  return !(min >= 1) ? "under a minute" : min < 60 ? min + " min" : Math.floor(min / 60) + " h " + (min % 60) + " min";
}

export function ago(iso, now = Date.now()) {
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "unknown";
  const min = Math.round(ms / 60000);
  if (min < 1) return "just now";
  if (min < 60) return min + " min ago";
  const h = Math.round(min / 60);
  return h < 48 ? h + " h ago" : Math.round(h / 24) + " d ago";
}

export function projectLabel(t) {
  return t.project === "Unassigned" && t.workspace ? "Unassigned (folder " + t.workspace + ")" : t.project;
}

const SOURCE_STATES = {
  reporting: "reporting", signals: "running, nothing new", degraded: "partly reporting", "clock-skew": "clock mismatch",
  failing: "failing", quiet: "no signal in 24 h", never: "no signal recorded", available: "available",
  stale: "not running", unavailable: "unavailable", disconnected: "disconnected"
};

export function sourceLine(s, now = Date.now()) {
  const name = s.kind === "hooks" ? s.app + " hooks" : s.app;
  let line = name + ": " + (SOURCE_STATES[s.state] || s.state);
  if (s.lastSignal && s.state !== "available") line += ", last " + ago(s.lastSignal, now);
  if (s.kind === "hooks" && s.errors) line += ", " + s.errors + " error(s) in 24 h";
  if (s.kind === "hooks" && s.issues) line += ", " + s.issues + " tracking issue(s) in 24 h";
  if (s.reason && s.state !== "available") line += " (" + s.reason + ")";
  return line;
}

/** WhatsApp "buddy agents": concise, sections in a fixed order, observed context never mixed into the counts. */
export function activityText(view, now = Date.now()) {
  const row = (t) => "- *" + projectLabel(t) + "* · " + t.app + (t.subagent ? " · subagent" : "") +
    (t.confidence === "inferred" ? " · start not seen" : "") + " · _" + ago(t.updatedAt, now) + "_";
  const lines = ["Spideyy, *AGENT ACTIVITY*", ""];
  lines.push("*Confirmed working: " + view.counts.confirmedSessions + "*");
  for (const t of view.confirmed.slice(0, 6)) lines.push(row(t));
  if (!view.confirmed.length) lines.push("- none (only hooks and agent reports count)");
  if (view.idle.length) {
    lines.push("", "*Open, idle: " + view.idle.length + "*");
    for (const t of view.idle.slice(0, 4)) lines.push(row(t));
  }
  const groups = attentionGroups(view.attention);
  if (groups.length) {
    lines.push("", "*Needs a look: " + groups.length + "*" + (view.attention.length > groups.length ? " (" + view.attention.length + " reports)" : ""));
    groups.slice(0, 4).forEach((g, i) => lines.push(attentionLine(g, i, now)));
    lines.push("_Dismiss one with buddy ack <number>; buddy attention lists all._");
  }
  if (view.browser?.connected) lines.push("", "*ChatGPT in the browser (not agent tasks)*", ...browserLines(view, now));
  if (view.openApps?.length) {
    lines.push("", "*Open AI app windows (not work)*", "- " + view.openApps.join(", "));
  }
  if (view.observed.length) {
    lines.push("", "*Seen by Jarvis (not counted): " + view.observed.length + " process(es)*");
    for (const a of view.observed.slice(0, 5)) {
      const project = a.projectKnown ? a.project : "project not identified";
      lines.push("- " + a.app + " in " + project + (a.windowApp ? " · window " + a.windowApp : "") +
        " · " + (a.hookConfirmed ? "hook-confirmed" : a.cpuActive ? "busy, no hook signal" : "no hook signal"));
    }
  }
  // hand reports are optional, and a tool that has never been used is not "down" (buddy sources lists everything)
  const down = view.sources.filter((s) => s.kind === "hooks" && ["failing", "degraded", "clock-skew", "stale", "unavailable", "never", "quiet"].includes(s.state) &&
    !(s.state === "never" && !CORE_SOURCES.has(s.provider)));
  if (down.length) {
    lines.push("", "*Sources not reporting*");
    for (const s of down.slice(0, 6)) lines.push("- " + sourceLine(s, now));
  }
  return lines.join("\n").trim().slice(0, 2400);
}

// WhatsApp layout: the project in bold first (what the owner scans for), then who, then the time in italics.
function taskLine(t, now) {
  const named = t.task && t.task !== t.app + " session" ? " · " + text(t.task, 80) : "";
  return "- *" + projectLabel(t) + "* · " + (t.source === "hook" ? t.app : t.agent) + named + (t.subagent ? " · subagent" : "") +
    (t.confidence === "inferred" ? " · start not seen" : "") + " · _" + ago(t.updatedAt, now) + "_";
}

/** Repeats of one problem (same status, app, project and task) are one item, newest first; buddy ack <n> uses this order. */
export function attentionGroups(attention = []) {
  const groups = new Map();
  for (const t of attention) {
    const key = JSON.stringify([t.status, t.app, t.project, t.task]);
    const g = groups.get(key) || { status: t.status, app: t.app, project: t.project, workspace: t.workspace, task: t.task, count: 0, latest: t.updatedAt, tasks: [] };
    g.count++;
    if (Date.parse(t.updatedAt) > Date.parse(g.latest)) g.latest = t.updatedAt;
    g.tasks.push({ taskId: t.taskId, updatedAt: t.updatedAt });
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => Date.parse(b.latest) - Date.parse(a.latest));
}

/** Two lines per item: "1. *Project* · status", then who, how often and when in italics. */
export function attentionLine(g, i, now = Date.now()) {
  return (i + 1) + ". *" + projectLabel(g) + "* · " + g.status + "\n    _" + g.app + (g.count > 1 ? " · " + g.count + " reports" : "") + " · " + ago(g.latest, now) + "_";
}

/** WhatsApp "buddy attention": everything that needs a look, numbered for buddy ack. */
export function attentionText(view, now = Date.now()) {
  const groups = attentionGroups(view.attention);
  if (!groups.length) return "Spideyy, *NEEDS A LOOK*\n\nNothing needs a look.";
  const lines = ["Spideyy, *NEEDS A LOOK* (" + groups.length + ")", "", ...groups.slice(0, 15).map((g, i) => attentionLine(g, i, now))];
  if (groups.length > 15) lines.push("_and " + (groups.length - 15) + " more_");
  lines.push("", "_Dismiss: buddy ack <number>, or buddy ack all. It comes back if it reports again._");
  return lines.join("\n").slice(0, 3000);
}

/** WhatsApp "buddy active": only work in progress now; browser generation indicators are a separate section. */
export function activeText(view, now = Date.now()) {
  const lines = ["Spideyy, *CURRENT WORK*", "", "*Agent tasks working now: " + view.confirmed.length + "*"];
  lines.push(...(view.confirmed.length ? view.confirmed.slice(0, 10).map((t) => taskLine(t, now)) : ["- none (only hooks and agent reports count)"]));
  if (view.confirmed.length > 10) lines.push("- and " + (view.confirmed.length - 10) + " more");
  lines.push("", "*Browser generation indicators (ChatGPT, not agent tasks): " + (view.counts.browserGenerating || 0) + "*", ...browserLines(view, now));
  return lines.join("\n").trim().slice(0, 2400);
}

/** WhatsApp "buddy reporters": every source, its connection state and the work it is reporting now. */
export function reportersText(view, now = Date.now()) {
  const lines = ["Spideyy, *REPORTERS*", ""];
  for (const s of view.sources) {
    const name = s.kind === "hooks" ? s.app + " hooks" : s.app + (s.kind === "observer" ? " (optional)" : "");
    lines.push("*" + name + "*: " + (SOURCE_STATES[s.state] || s.state) + (s.lastSignal && s.state !== "available" ? ", last " + ago(s.lastSignal, now) : ""));
    const work = s.kind === "hooks" ? view.confirmed.filter((t) => t.source === "hook" && t.provider === s.provider) :
      s.kind === "reports" ? view.confirmed.filter((t) => t.source === "manual") : [];
    for (const t of work.slice(0, 3)) lines.push(taskLine(t, now));
    if (work.length > 3) lines.push("- and " + (work.length - 3) + " more");
    if (s.kind === "observer" && s.state === "available") lines.push("- " + view.observed.length + " AI process(es) seen, not counted as work");
    if (s.kind === "browser") lines.push(...browserLines(view, now));
    if (s.reason && !["available", "reporting"].includes(s.state) && s.kind !== "browser") lines.push("- " + s.reason);
    lines.push("");
  }
  lines.push("Hooks and agent reports count as work. JARVIS and the browser extension are context only.");
  return lines.join("\n").trim().slice(0, 3000);
}

/** WhatsApp "buddy hooks" / "buddy sources". */
export function sourcesText(view, now = Date.now()) {
  const lines = ["Spideyy, *ACTIVITY SOURCES*", ""];
  for (const s of view.sources) {
    lines.push("*" + (s.kind === "hooks" ? s.app + " hooks" : s.app + (s.kind === "observer" ? " (optional)" : "")) + "*", SOURCE_STATES[s.state] || s.state);
    if (s.lastSignal) lines.push("Last signal " + ago(s.lastSignal, now));
    if (s.kind === "hooks" && s.signals) lines.push(s.sessions + " session(s), " + s.written + " event(s) written, " + s.errors + " error(s), " + (s.issues || 0) + " tracking issue(s) in 24 h");
    if (s.kind === "observer" && s.openApps?.length) lines.push("Open AI app windows (context only): " + s.openApps.join(", "));
    if (s.reason) lines.push(s.reason);
    lines.push("");
  }
  lines.push("Hooks confirm work. Jarvis reports process and app-window presence only; neither is counted as work.");
  return lines.join("\n").trim().slice(0, 2400);
}
