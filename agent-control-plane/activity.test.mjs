// node --test   (from D:\spideyy\agent-control-plane)
import assert from "node:assert/strict";
import test from "node:test";

import { activeText, activityText, attentionGroups, attentionText, buildActivity, hookHealth, latestTasks, readObserver, reportersText, sourcesText, statusOf } from "./activity.mjs";
import { BrowserRegistry } from "./browser-registry.mjs";

const NOW = Date.parse("2026-11-28T10:00:00Z");
const at = (min) => new Date(NOW - min * 60_000).toISOString();
const line = (o) => JSON.stringify(o);

test("statuses: working, stale, idle, expired, interrupted, done", () => {
  assert.equal(statusOf("heartbeat", NOW - 5 * 60_000, NOW), "active");
  assert.equal(statusOf("progress", NOW - 11 * 60_000, NOW), "stale");
  assert.equal(statusOf("idle", NOW - 3 * 3_600_000, NOW), "idle");
  assert.equal(statusOf("idle", NOW - 13 * 3_600_000, NOW), "expired");
  assert.equal(statusOf("interrupted", NOW, NOW), "interrupted");
  assert.equal(statusOf("done", NOW, NOW), "completed");
  assert.equal(statusOf("permission", NOW, NOW), "waiting");
  assert.equal(statusOf("start", NOW + 5 * 60_000, NOW), "unknown");  // clock skew never becomes false active work
});

test("finished, abandoned and old reports expire from the current view", () => {
  assert.equal(statusOf("heartbeat", NOW - 3 * 3_600_000, NOW), "expired");   // app closed without an end event
  assert.equal(statusOf("interrupted", NOW - 13 * 3_600_000, NOW), "expired");
  assert.equal(statusOf("blocked", NOW - 3_600_000, NOW), "blocked");
  assert.equal(statusOf("blocked", NOW - 25 * 3_600_000, NOW), "expired");
  assert.equal(statusOf("permission", NOW - 25 * 3_600_000, NOW), "expired");
  assert.equal(statusOf("whatever", NOW - 25 * 3_600_000, NOW), "expired");
});

const LEDGER = [
  // a hand report (schema 1) still works
  line({ schema: 1, timestamp: at(30), event: "start", task_id: "m1", agent: "ChatGPT", project: "Spideyy Engineering OS", task: "Upgrade skills", detail: "" }),
  // two Claude sessions on different projects, one Codex session whose start was inferred, one Antigravity idle
  line({ schema: 2, timestamp: at(9), event: "start", task_id: "hook-a", agent: "Claude (aaaa)", project: "Jarvis", task: "Claude Code session", provider: "Claude", app: "Claude Code", session: "aaaa", source: "hook", confidence: "confirmed" }),
  line({ schema: 2, timestamp: at(2), event: "heartbeat", task_id: "hook-a", agent: "Claude (aaaa)", project: "Jarvis", task: "Claude Code session", provider: "Claude", app: "Claude Code", session: "aaaa", source: "hook", confidence: "confirmed" }),
  line({ schema: 2, timestamp: at(1), event: "progress", task_id: "hook-b", agent: "Claude (bbbb)", project: "WhatsApp Agent", task: "Claude Code session", provider: "Claude", app: "Claude Code", session: "bbbb", source: "hook", confidence: "confirmed" }),
  line({ schema: 2, timestamp: at(3), event: "start", task_id: "hook-c", agent: "Codex (cccc)", project: "Unassigned", workspace: "scratch", task: "ChatGPT / Codex session", provider: "Codex", app: "ChatGPT / Codex", session: "cccc", source: "hook", confidence: "inferred" }),
  line({ schema: 2, timestamp: at(40), event: "idle", task_id: "hook-d", agent: "Antigravity (dddd)", project: "forge-ai", task: "Antigravity session", provider: "Antigravity", app: "Antigravity", session: "dddd", source: "hook", confidence: "confirmed" }),
  line({ schema: 2, timestamp: at(25), event: "heartbeat", task_id: "hook-e", agent: "Codex (eeee)", project: "Jarvis", task: "ChatGPT / Codex session", provider: "Codex", app: "ChatGPT / Codex", session: "eeee", source: "hook" }),
  line({ schema: 2, timestamp: at(60 * 20), event: "idle", task_id: "hook-f", agent: "Claude (ffff)", project: "Old", task: "x", provider: "Claude", source: "hook" }),
  "{half a line", ""
].join("\n");

test("one row per session; repeated events update it; hand reports still read", () => {
  const tasks = latestTasks(LEDGER, NOW);
  assert.equal(tasks.filter((t) => t.taskId === "hook-a").length, 1);
  const a = tasks.find((t) => t.taskId === "hook-a");
  assert.equal(a.event, "heartbeat");
  assert.equal(a.status, "active");
  assert.equal(tasks.find((t) => t.taskId === "m1").source, "manual");
  assert.equal(tasks.find((t) => t.taskId === "m1").provider, "Codex");  // "ChatGPT" reports count as ChatGPT / Codex
  assert.equal(tasks.find((t) => t.taskId === "hook-c").confidence, "inferred");
});

test("observer adapter: fresh, stale, missing, wrong format, HYATT excluded", async () => {
  const obs = (o) => async () => JSON.stringify(o);
  const good = { schema: 1, observer: "jarvis", generated_at: at(0.2), capabilities: { process_scan: true, window_presence: true },
    open_apps: ["ChatGPT", "Antigravity", "D:\\private\\window-title"],
    agents: [{ kind: "Claude Code", project: "Jarvis", cpu_active: true, window_app: "Claude", window_visible: true },
      { kind: "Gemini CLI", project: "spideyy", cpu_active: false, window_app: "WindowsTerminal", window_visible: true },
      { kind: "Codex", project: "HYATT-erp", cpu_active: true, window_title: "secret.docx - Word" }] };
  const fresh = await readObserver("f", obs(good), NOW, (p) => /hyatt/i.test(p));
  assert.equal(fresh.state, "available");
  assert.equal(fresh.agents.length, 2);
  assert.deepEqual(fresh.openApps, ["ChatGPT", "Antigravity"]);
  assert.ok(!JSON.stringify(fresh).includes("secret.docx"));  // window titles are never taken over
  const stale = await readObserver("f", obs({ ...good, generated_at: at(5) }), NOW);
  assert.equal(stale.state, "stale");
  assert.equal(stale.agents.length, 0);
  const missing = await readObserver("f", async () => { const e = new Error("x"); e.code = "ENOENT"; throw e; }, NOW);
  assert.equal(missing.state, "unavailable");
  assert.equal((await readObserver("f", obs({ hello: 1 }), NOW)).state, "unavailable");
});

test("observer hides placeholder projects, rejects future clocks, and never trusts app names", async () => {
  const payload = { schema: 1, generated_at: at(0), open_apps: ["Antigravity", "C:\\\\private\\\\screen-title"],
    agents: [{ kind: "Codex", project: "no project folder", window_app: "ChatGPT" },
      { kind: "Claude Code", project: "HYATT-erp", window_app: "Claude" }] };
  const read = await readObserver("f", async () => JSON.stringify(payload), NOW, (p) => /hyatt/i.test(p));
  assert.equal(read.state, "available");
  assert.equal(read.agents.length, 1);
  assert.equal(read.agents[0].project, "");
  assert.equal(read.agents[0].projectKnown, false);
  assert.deepEqual(read.openApps, ["Antigravity"]);
  const future = await readObserver("f", async () => JSON.stringify({ ...payload, generated_at: at(-5) }), NOW);
  assert.equal(future.state, "unavailable");
  assert.match(future.reason, /clock is ahead/);
});

test("confirmed work and observed context stay apart", async () => {
  const tasks = latestTasks(LEDGER, NOW);
  const observer = await readObserver("f", async () => JSON.stringify({ schema: 1, generated_at: at(0.1), capabilities: {},
    open_apps: ["ChatGPT", "Antigravity"],
    agents: [{ kind: "Claude Code", project: "Jarvis", cpu_active: true, window_app: "Claude" },
      { kind: "Gemini CLI", project: "spideyy", cpu_active: true }] }), NOW);
  const view = buildActivity({ tasks, observer, hooks: hookHealth("", NOW), now: NOW });
  assert.deepEqual(view.confirmed.map((t) => t.taskId).sort(), ["hook-a", "hook-b", "hook-c"]);  // m1 went stale (30 min)
  assert.equal(view.counts.confirmedSessions, 3);
  assert.equal(view.counts.idle, 1);                       // hook-d; hook-f expired after 20 h
  assert.equal(view.counts.stale, 2);                      // m1 and hook-e
  assert.equal(view.counts.observed, 2);
  assert.equal(view.counts.observedOnly, 1);               // Gemini seen, no hook signal: not counted
  assert.deepEqual(view.openApps, ["ChatGPT", "Antigravity"]);
  assert.ok(view.observed.find((a) => a.provider === "Claude").hookConfirmed);
  const msg = activityText(view, NOW);
  assert.match(msg, /Confirmed working: 3/);
  assert.match(msg, /Seen by Jarvis \(not counted\): 2 process/);
  assert.match(msg, /Open AI app windows \(not work\)/);
  assert.match(msg, /start not seen/);
  assert.match(msg, /Unassigned \(folder scratch\)/);
  assert.ok(msg.length < 2400);
  assert.doesNotMatch(msg, /\p{Extended_Pictographic}/u);
});

test("hook health: reporting, failing, never", () => {
  const diag = [
    line({ timestamp: at(3), provider: "Claude", lifecycle: "Start", event: "UserPromptSubmit", session: "s1", result: "reported-start" }),
    line({ timestamp: at(2), provider: "Codex", lifecycle: "Start", event: "UserPromptSubmit", session: "s2", result: "hook-error" }),
    line({ timestamp: at(60 * 30), provider: "Antigravity", lifecycle: "Start", event: "SessionStart", session: "s3", result: "reported-idle" }),
    line({ timestamp: at(1), provider: "Antigravity", lifecycle: "Heartbeat", event: "PostToolUse", session: "s3", result: "no-session-state" }),
    line({ timestamp: at(-5), provider: "Gemini", lifecycle: "Start", event: "SessionStart", session: "s4", result: "reported-start" })
  ].join("\n");
  const h = Object.fromEntries(hookHealth(diag, NOW).map((x) => [x.provider, x]));
  assert.equal(h.Claude.state, "reporting");
  assert.equal(h.Codex.state, "failing");
  assert.equal(h.Antigravity.state, "degraded"); // recent state-loss beats older successful writes
  assert.equal(h.Antigravity.issues, 1);
  assert.equal(h.Gemini.state, "clock-skew");
  const text = sourcesText(buildActivity({ tasks: [], observer: null, hooks: hookHealth(diag, NOW), now: NOW }), NOW);
  assert.match(text, /ChatGPT \/ Codex hooks\*\nfailing/);
  assert.match(text, /JARVIS observer \(optional\)\*\nunavailable/);
});

test("buddy active and buddy reporters: current work only, browser indicators apart, JARVIS optional", () => {
  const tasks = latestTasks(LEDGER, NOW);
  let clock = NOW;
  const reg = new BrowserRegistry({ clock: () => clock });
  reg.update("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", { browser: "Chrome", profile: "Work", tabs: [{ tabId: 1, state: "generation-indicator" }, { tabId: 2, state: "unknown" }] });
  reg.update("bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", { browser: "Edge", tabs: [{ tabId: 9, state: "generation-indicator" }] });
  clock = NOW + 70_000;  // Edge closed: no report for over a minute
  reg.update("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", { browser: "Chrome", profile: "Work", tabs: [{ tabId: 1, state: "generation-indicator", since: NOW - 200_000 }, { tabId: 2, state: "unknown" }] });
  const view = buildActivity({ tasks, observer: null, hooks: hookHealth("", NOW), browser: reg.snapshot(), now: NOW });
  assert.equal(view.counts.confirmedSessions, 3);           // browser tabs never join the agent counts
  assert.equal(view.counts.browserGenerating, 1);
  const active = activeText(view, NOW);
  assert.match(active, /Agent tasks working now: 3/);
  assert.match(active, /Browser generation indicators \(ChatGPT, not agent tasks\): 1/);
  assert.match(active, /Chrome · Work: generating in 1 of 2 ChatGPT tab\(s\) for 3 min, 1 not readable/);
  assert.match(active, /Edge: disconnected/);
  assert.doesNotMatch(active, /Antigravity|stale|idle/i);  // idle and stale sessions are not current work
  const reporters = reportersText(view, NOW);
  assert.match(reporters, /\*Claude Code hooks\*: no signal recorded\n- \*WhatsApp Agent\* · Claude Code · _1 min ago_\n- \*Jarvis\* · Claude Code/);
  assert.match(reporters, /\*Browser extension \(ChatGPT tabs\)\*: reporting/);
  assert.match(reporters, /JARVIS observer \(optional\)\*: unavailable/);
  const agents = activityText(view, NOW);
  assert.doesNotMatch(agents, /Sources not reporting[\s\S]*JARVIS/);  // Buddy works without JARVIS
  assert.match(agents, /ChatGPT in the browser \(not agent tasks\)/);
  for (const msg of [active, reporters, agents]) assert.doesNotMatch(msg, /\p{Extended_Pictographic}/u);
});

test("needs a look: repeats are one numbered item, newest first", () => {
  const t = (taskId, status, app, project, task, min) => ({ taskId, status, app, project, workspace: "", task, updatedAt: new Date(NOW - min * 60_000).toISOString() });
  const attention = [
    t("a1", "blocked", "Forge AI", "CanonicalFS", "Forge AI engineering run", 120),
    t("a2", "blocked", "Forge AI", "CanonicalFS", "Forge AI engineering run", 30),
    t("b1", "stale", "ChatGPT / Codex", "Unassigned", "ChatGPT / Codex session", 5)
  ];
  const groups = attentionGroups(attention);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].app, "ChatGPT / Codex");
  assert.equal(groups[1].count, 2);
  assert.deepEqual(groups[1].tasks.map((x) => x.taskId).sort(), ["a1", "a2"]);  // buddy ack 2 dismisses both runs
  assert.match(attentionText({ attention }, NOW), /\*NEEDS A LOOK\* \(2\)\n\n1\. \*Unassigned\* · stale\n    _ChatGPT \/ Codex · 5 min ago_\n2\. \*CanonicalFS\* · blocked\n    _Forge AI · 2 reports · 30 min ago_/);
  assert.match(attentionText({ attention: [] }, NOW), /Nothing needs a look/);
});
