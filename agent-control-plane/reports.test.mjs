import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { forgottenWork, gitFacts, workSummary, workSummaryText } from "./reports.mjs";

const T0 = Date.parse("2026-11-28T04:00:00Z");
const ev = (min, task_id, event, extra = {}) => JSON.stringify({ timestamp: new Date(T0 + min * 60_000).toISOString(), task_id, event, project: "Buddy", agent: "Claude", ...extra });

test("work summary: pauses, subagents, hidden projects and finished work", () => {
  const raw = [
    ev(0, "a", "start", { source: "hook" }), ev(4, "a", "heartbeat", { source: "hook" }), ev(8, "a", "heartbeat", { source: "hook" }),
    ev(9, "a", "done", { source: "hook" }),
    ev(60, "a", "progress", { source: "hook" }), ev(63, "a", "heartbeat", { source: "hook" }),  // 51 min pause not counted
    ev(1, "a-sub", "start", { subagent: "1" }), ev(5, "a-sub", "heartbeat", { subagent: "1" }),
    ev(0, "c", "start", { project: "Forge", agent: "Forge AI" }), ev(5, "c", "done", { project: "Forge", agent: "Forge AI", task: "Build report" }),
    // an agent's own reports have no heartbeats: a 90 min start-to-finish span counts
    ev(10, "m", "start", { project: "Forge", agent: "Forge AI" }), ev(100, "m", "done", { project: "Forge", agent: "Forge AI", task: "Build report" }),
    ev(0, "h", "start", { project: "HYATT-erp" }), ev(5, "h", "heartbeat", { project: "HYATT-erp" }),
    ev(-30, "old", "start"), ev(-25, "old", "heartbeat"),
    "not json"
  ].join("\n");
  const s = workSummary(raw, T0, T0 + 86_400_000, { hidden: (name) => /hyatt/i.test(String(name || "")) });
  assert.equal(s.sessions, 3);
  assert.equal(s.total, 107 * 60_000);
  assert.deepEqual(s.projects.map((p) => [p.name, p.ms / 60_000, p.sessions]), [["Forge", 95, 2], ["Buddy", 12, 1]]);
  const text = workSummaryText("TODAY", s);
  assert.match(text, /About \*1 h 47 min\* of agent work in 3 session\(s\)/);
  assert.match(text, /- \*Buddy\* · 12 min · _1 session\(s\)_/);
  const brief = workSummaryText("TODAY", { sessions: 2, total: 301_000, projects: [
    { name: "a-folder-name-that-goes-on-and-on-forever", ms: 300_000, sessions: 1, finished: [] }, { name: "Quick", ms: 1000, sessions: 1, finished: [] }] });
  assert.match(brief, /- \*a-folder-name-that-goes-on-and-…\* · 5 min/);
  assert.match(brief, /_1 more with runs under 1 min_/);
  assert.doesNotMatch(brief, /Quick/);
  assert.match(text, /\*Finished\*\n- Forge · Forge AI: Build report \(2×\)\n/);
  assert.match(workSummaryText("TODAY", workSummary("", 0, 1)), /No agent sessions/);
});

test("git facts and forgotten work, read from a real repository", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "buddy-git-"));
  const plain = await mkdtemp(path.join(os.tmpdir(), "buddy-plain-"));
  try {
    const run = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir });
    run("init", "-q", "-b", "main");
    await writeFile(path.join(dir, "a.txt"), "one");
    run("add", "a.txt");
    run("commit", "-q", "-m", "first commit");
    await writeFile(path.join(dir, "a.txt"), "two");
    const old = new Date(Date.now() - 5 * 86_400_000);
    await utimes(path.join(dir, "a.txt"), old, old);
    const facts = await gitFacts(dir);
    assert.equal(facts.branch, "main");
    assert.equal(facts.lastCommit.subject, "first commit");
    assert.equal(facts.changed, 1);
    assert.ok(Math.abs(facts.lastTouched - old.getTime()) < 2000);
    assert.equal(await gitFacts(plain), null);
    const found = await forgottenWork([{ name: "Repo", path: dir }, { name: "Plain", path: plain }, { name: "No path" }], 3);
    assert.deepEqual(found.map((f) => [f.name, f.changed]), [["Repo", 1]]);
    assert.deepEqual(await forgottenWork([{ name: "Repo", path: dir }], 7), []);
    assert.deepEqual(await forgottenWork([{ name: "Repo", path: dir }], 1, Date.now() + 60 * 86_400_000), []);  // dormant, not forgotten
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(plain, { recursive: true, force: true });
  }
});
