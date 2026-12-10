// Claude Code tasks the owner starts from WhatsApp ("buddy run <project>: <task>").
// Each run works in its own git worktree on a new branch, so the owner's folder and uncommitted work are never touched
// and nothing is pushed. Inside that worktree the agent may read and edit files; shell commands and web access wait for
// the owner's one-time code on WhatsApp; everything else (pushing, the GitHub CLI, MCP tools, private files, other
// folders) is denied. run-hook.mjs applies toolDecision() before every tool call, with onFailure "block".
// A finished run can go on in the same worktree and Claude session (buddy continue), a run can wait for the night
// (buddy run tonight), and a worktree with nothing uncommitted can be removed (buddy clean); each is confirmed by a code.
import { execFile, spawn } from "node:child_process";
import { randomInt, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TIME_ZONE, inQuietHours, localClock } from "./personal.mjs";
import { newToken, tokenMatches } from "./whatsapp-gateway.mjs";

export const ANSWER_MS = 10 * 60_000;      // a start code or an approval waits this long, then it is void / denied
export const RUN_LIMIT_MS = 60 * 60_000;   // a run still working after this is stopped
const MAX_SHOWN = 600;                      // longer commands are denied: the owner must see all of what they approve
export const NIGHT = "23:00-07:00";         // when a "tonight" run may start, in the owner's time zone
export const NIGHT_FREE = 1.5 * 1024 ** 3;  // ...and only with this much memory free
const NIGHT_GIVE_UP_MS = 24 * 60 * 60_000;

const decide = (decision, reason = "", detail = "") => ({ decision, reason, detail });
const deny = (reason) => decide("deny", reason);

/** "run [tonight] <project> [haiku|sonnet|opus]: <task>" -> { project, task, model, tonight } */
export function parseRun(command) {
  const m = String(command).trim().match(/^run\s+([^:\n]{1,80}?)\s*:\s*([\s\S]+)$/i);
  const task = m ? m[2].trim() : "";
  if (task.length < 3) return null;
  let project = m[1].trim(), model = "", tonight = false;
  const night = project.match(/^tonight\s+(.+)$/i);
  if (night) [tonight, project] = [true, night[1]];
  const named = project.match(/^(.+?)\s+(haiku|sonnet|opus)$/i);
  if (named) [project, model] = [named[1], named[2].toLowerCase()];
  return { project, task: task.slice(0, 2000), model, tonight };
}

/** "continue 3: also add a test" or "continue 3 sonnet: ..." -> { n, model, task } */
export function parseContinue(command) {
  const m = String(command).trim().match(/^continue\s+(\d{1,4})(?:\s+(haiku|sonnet|opus))?\s*:\s*([\s\S]+)$/i);
  const task = m ? m[3].trim() : "";
  return task.length >= 3 ? { n: Number(m[1]), model: (m[2] || "").toLowerCase(), task: task.slice(0, 2000) } : null;
}

/** One tool call as a few words for buddy runs: "editing parser.ts". */
export function stepText(tool, input) {
  const file = (key) => path.basename(String(input?.[key] || "")) || "a file";
  if (["Edit", "MultiEdit", "Write"].includes(tool)) return "editing " + file("file_path");
  if (tool === "NotebookEdit") return "editing " + file("notebook_path");
  if (tool === "Read") return "reading " + file("file_path");
  if (["Grep", "Glob", "LS"].includes(tool)) return "searching files";
  if (SHELLS.has(tool)) return "running a command";
  if (tool === "WebFetch" || tool === "WebSearch") return "on the web";
  if (tool === "Agent" || tool === "Task") return "a subagent";
  if (tool === "TodoWrite") return "planning";
  return String(tool || "a tool");
}

const LIMIT_NAMES = { five_hour: "5-hour", seven_day: "weekly", seven_day_opus: "weekly Opus", seven_day_sonnet: "weekly Sonnet" };
/** Claude Code's rate_limit_event (resetsAt in seconds), or the text of an error result, -> { type, resetsAt } or null. */
export function usageLimit(event, resultText) {
  const info = event?.rate_limit_info;
  if (info?.status === "rejected") return { type: String(info.rateLimitType || ""), resetsAt: Number(info.resetsAt) || 0 };
  const text = String(resultText || "");
  if (!/usage limit|hit your (?:\w+ )?limit|limit reached/i.test(text)) return null;
  return { type: "", resetsAt: Number(text.match(/\|(\d{10})\b/)?.[1]) || 0 };
}

export function limitText(limit, now = Date.now()) {
  const name = LIMIT_NAMES[limit.type] || String(limit.type || "").replace(/_/g, " ");
  const at = limit.resetsAt ? localClock(limit.resetsAt * 1000) : null;
  return "Your Claude " + (name ? name + " " : "") + "usage limit was reached." +
    (at ? " It resets " + (at.date === localClock(now).date ? "today" : at.weekday + " " + at.date) + " at " + at.time + " (" + TIME_ZONE + ")." : "");
}

/** Windows paths ignore case; ".." and mixed slashes are resolved before comparing. */
export function insideFolder(file, folder) {
  const norm = (p) => path.resolve(p).replace(/[\\/]+$/, "").toLowerCase();
  const target = norm(path.resolve(folder, String(file))), base = norm(folder);
  return target === base || target.startsWith(base + path.sep);
}

const FILE_TOOLS = { Read: ["file_path"], NotebookRead: ["notebook_path"], Edit: ["file_path"], MultiEdit: ["file_path"], Write: ["file_path"],
  NotebookEdit: ["notebook_path"], Grep: ["path"], Glob: ["path", "pattern"], LS: ["path"] };
const WRITES = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
// .git could point git at a config that runs commands; .claude could add hooks or settings to the running session
const OFF_LIMITS = /(^|[\\/])\.(git|claude)([\\/]|$)/i;
const SHELLS = new Set(["Bash", "PowerShell", "Monitor"]);
const SAFE_TOOLS = new Set(["TodoWrite", "Task", "Agent", "Skill", "ToolSearch", "LSP", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet",
  "TaskOutput", "TaskStop", "BashOutput", "KillShell", "EnterPlanMode", "ExitPlanMode", "AskUserQuestion", "StructuredOutput"]);

const HIDDEN = /[​-‏‪-‮⁠-⁩﻿]/;
const PRIVATE_PLACES = /\.account\b|openwa-control|\.private\b|\.credentials|\.jarvis\b|\.ssh\b|(^|[\s"'=\\/])\.env\b/i;
const SECRET_VALUES = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b|\b(?:token|password|secret|api[_-]?key)\s*[:=]\s*\S+/i;
const PUSH = /\bgit(?:\.exe)?(?:\s+-{1,2}[\w-]+(?:[= ]\S+)?)*\s+push\b/i;
const GITHUB_CLI = /(^|[\s;&|(`$])gh(?:\.exe)?(\s|$)/i;
// Read-only and limited to the run's folder: no chaining, redirection, substitution, other folders or pagers/tools.
const READ_ONLY = [/^git\s+(?:status|diff|log|show)(?:\s+[^\n;&|<>`$()]*)?$/i, /^git\s+branch(?:\s+(?:--show-current|-a|-v|-vv|--list))?$/i,
  /^(?:pwd|ls|dir)(?:\s+-{1,2}[A-Za-z-]+)*$/i];
const LEAVES_FOLDER = /(^|\s)(?:\/|[a-z]:|\\|~)|\.\.|--no-index|--output|--ext-diff|--textconv|(^|\s)-c\s/i;

/** What a run may do with a text the owner has to read on a phone first (a command or a URL). */
function shownVerdict(text, kind) {
  if (!text) return deny("Empty " + kind + ".");
  if (HIDDEN.test(text)) return deny("The " + kind + " contains hidden characters, so it cannot be shown to the owner as it is.");
  if (text.includes("```")) return deny("The " + kind + " cannot be shown on the owner's phone as it is (it contains ```).");
  if (text.length > MAX_SHOWN) return deny("A " + kind + " over " + MAX_SHOWN + " characters cannot be shown in full on the owner's phone. Split it up.");
  if (PRIVATE_PLACES.test(text) || SECRET_VALUES.test(text)) return deny("Runs started from WhatsApp never touch keys, sessions or account settings.");
  return null;
}

export function shellVerdict(command) {
  const c = String(command || "").trim();
  const shown = shownVerdict(c, "command");
  if (shown) return shown;
  if (PUSH.test(c) || GITHUB_CLI.test(c)) return deny("Runs started from WhatsApp never push or use the GitHub CLI; the owner reviews the branch on the PC.");
  if (READ_ONLY.some((rule) => rule.test(c)) && !LEAVES_FOLDER.test(c.replace(/^\S+\s+\S+/, ""))) return decide("allow", "read-only command in the run's folder");
  return decide("ask", "run this command", c);
}

/** The decision for one tool call: allow, deny, ask (the owner decides on WhatsApp) or none (Claude Code's own rules). */
export function toolDecision(tool, input, worktree) {
  const name = String(tool || "");
  if (name.startsWith("mcp__")) return deny("Connected apps (MCP tools) are off for runs started from WhatsApp.");
  if (FILE_TOOLS[name]) {
    for (const key of FILE_TOOLS[name]) {
      const value = input?.[key];
      if (typeof value !== "string" || !value || (key === "pattern" && !path.isAbsolute(value))) continue;
      if (!insideFolder(value, worktree)) return deny("Runs started from WhatsApp may only use files inside their own folder, " + worktree + ".");
      if (WRITES.has(name) && OFF_LIMITS.test(path.relative(worktree, path.resolve(worktree, value)))) return deny("The run's .git and .claude files are off limits.");
    }
    return decide("none");
  }
  if (SHELLS.has(name)) return shellVerdict(input?.command);
  if (name === "WebFetch") return shownVerdict(String(input?.url || ""), "web address") || decide("ask", "open this web page", String(input.url));
  if (name === "WebSearch") return shownVerdict(String(input?.query || ""), "search") || decide("ask", "search the web for", String(input.query));
  if ((name === "Agent" || name === "Task") && input?.isolation === "remote") return deny("Runs started from WhatsApp stay on this PC.");
  // allowed outright: left to Claude Code's own rules, a headless run denies some of them (Skill, for one)
  if (SAFE_TOOLS.has(name)) return decide("allow", "planning, subagents and skills are allowed");
  return deny(name + " is not available to runs started from WhatsApp.");
}

/** Claude Code's PreToolUse answer for a decision; null means no decision (print nothing). */
export function hookOutput(decision, reason) {
  if (decision !== "allow" && decision !== "deny") return null;
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason || decision } };
}

function git(cwd, args) {
  return new Promise((resolve) => execFile("git", ["-C", cwd, ...args], { timeout: 60_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    (error, stdout, stderr) => resolve({ ok: !error, out: String(stdout || ""), err: String(stderr || error?.message || "") })));
}

function killTree(pid) {
  return new Promise((resolve) => {
    if (process.platform !== "win32") { try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ } return resolve(); }
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 20_000 }, () => resolve());
  });
}

const slug = (text, max) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, max).replace(/-+$/, "") || "task";
const clip = (text, max) => { const s = String(text || "").replace(/\s+/g, " ").trim(); return s.length > max ? s.slice(0, max - 1) + "…" : s; };
// Claude's summary keeps its lines (lists stay lists on the phone); only runs of blank lines are squeezed
const clipLines = (text, max) => { const s = String(text || "").replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim(); return s.length > max ? s.slice(0, max - 1) + "…" : s; };
function since(ms) {
  const min = Math.round(ms / 60_000);
  return min < 1 ? "under 1 min" : min < 60 ? min + " min" : min < 1440 ? Math.floor(min / 60) + " h " + (min % 60) + " min" : Math.floor(min / 1440) + " d";
}

function rulesFor(record) {
  return [
    "You were started by the owner from their phone (WhatsApp). Nobody watches this session.",
    "- You work in a separate copy of the project " + record.project + ": " + record.folder + ", on the new branch " + record.branch +
      ", made from commit " + record.base.slice(0, 10) + ". Stay inside this folder; tools that reach outside it are blocked.",
    "- Reading and editing files here needs no approval. Every other shell command (all but git status, diff, log and show) is sent to the owner's phone and waits up to 10 minutes for an answer. Use as few commands as you can and prefer the file tools.",
    "- A denied action stays denied: do not retry it or work around it. Finish without it, or stop and say what you needed.",
    "- Never push, never open pull requests and never change git remotes or settings. Do not commit; the owner reviews your changes on the PC.",
    "- End with a short plain-text summary for a phone screen, without tables or headings: what you changed, how you checked it, and what is left."
  ].join("\n");
}

/** process.env plus extra values; Windows keeps PATH as "Path", so a name is replaced whatever its case, never doubled. */
export function childEnv(base, extra) {
  const env = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    for (const old of Object.keys(env)) if (old.toLowerCase() === key.toLowerCase()) delete env[old];
    env[key] = value;
  }
  return env;
}

function defaultClaude() {
  const local = path.join(os.homedir(), ".local", "bin", process.platform === "win32" ? "claude.exe" : "claude");
  return [existsSync(local) ? local : "claude"];
}

/**
 * The runs of one Buddy service. send(text, raw) delivers to the owner's self-chat and resolves true when WhatsApp took
 * it; raw skips Buddy's reformatting, so an approval shows the command exactly. claude is the command that starts
 * Claude Code (tests pass a stand-in); env holds extra environment for it, such as the account's config folder.
 * now and freeMemory let tests choose the clock and free memory that night runs wait for.
 */
export function createRuns({ stateFile, worktreeRoot, hookScript, buddyUrl, send, claude = defaultClaude(), env = {}, now = Date.now, freeMemory = os.freemem }) {
  let runs = [];                  // saved records, oldest first
  let nextNumber = 1;
  let ticking = false;
  const live = new Map();         // run number -> { child, token, timer, ending, buf, result, limit }
  const starts = new Map();       // code -> plan the owner has to confirm: { kind: "run" | "continue" | "clean", ... }
  const asks = new Map();         // approval id -> { id, code, run, action, detail, state, reason, until, answeredAt }

  // saves wait for each other: two writes of one file at once can fail on Windows (EBUSY)
  let saving = Promise.resolve();
  const write = () => writeFile(stateFile, JSON.stringify({ next: nextNumber, runs: runs.slice(-30) }, null, 1) + "\n", { encoding: "utf8", mode: 0o600 });
  const save = () => (saving = saving.then(write, write));
  const running = () => runs.find((r) => r.status === "running");
  const waiting = () => runs.find((r) => r.status === "waiting");
  const find = (n) => runs.find((r) => r.n === n);
  const pendingAsks = (n) => [...asks.values()].filter((a) => a.state === "pending" && (n === undefined || a.run === n));
  function newCode() {
    const taken = new Set([...starts.keys(), ...pendingAsks().map((a) => a.code)]);
    let code;
    do code = String(randomInt(1000, 10_000)); while (taken.has(code));
    return code;
  }
  function prune(t = Date.now()) {
    for (const [code, plan] of starts) if (plan.until <= t) starts.delete(code);
    for (const [id, a] of asks) {
      if (a.state === "pending" && a.until <= t) Object.assign(a, { state: "deny", reason: "The owner did not answer within 10 minutes.", answeredAt: t });
      if (a.state !== "pending" && t - a.answeredAt > 15 * 60_000) asks.delete(id);
    }
  }
  function closeAsks(n, reason) {
    for (const a of pendingAsks(n)) Object.assign(a, { state: "deny", reason, answeredAt: Date.now() });
  }

  async function load() {
    try {
      const saved = JSON.parse(await readFile(stateFile, "utf8"));
      runs = Array.isArray(saved.runs) ? saved.runs : [];
      nextNumber = Math.max(Number(saved.next) || 1, ...runs.map((r) => r.n + 1));
    } catch { /* no runs yet */ }
    // a waiting night run stays waiting; one that was running has lost its Claude Code process
    const lost = runs.filter((r) => r.status === "running");
    for (const r of lost) Object.assign(r, { status: "lost", endedAt: Date.now(), note: "Buddy restarted while it ran; it may have finished in its folder." });
    if (lost.length) await save();
  }

  async function changeSummary(record) {
    const stat = (await git(record.folder, ["diff", "--shortstat", record.base])).out.trim();
    const untracked = (await git(record.folder, ["ls-files", "--others", "--exclude-standard"])).out.split("\n").filter(Boolean).length;
    const commits = Number((await git(record.folder, ["rev-list", "--count", record.base + "..HEAD"])).out.trim()) || 0;
    return [stat || "no changes to existing files", untracked ? untracked + " new file(s)" : "", commits ? commits + " commit(s)" : ""].filter(Boolean).join(" · ");
  }

  function finishText(record, detail) {
    const title = record.limit && record.status === "failed" ? "STOPPED: USAGE LIMIT" :
      { finished: "FINISHED", failed: "FAILED", stopped: "STOPPED", "timed out": "STOPPED AFTER 60 MIN" }[record.status] || record.status.toUpperCase();
    return ["Spideyy, *RUN " + record.n + " " + title + "* · " + record.project, "",
      record.summary || detail || "Claude Code gave no summary.", "",
      ...(record.limit ? ["*Usage limit:* " + limitText(record.limit, now()), ""] : []),
      "*Changes:* " + record.changes, "*Branch:* " + record.branch, "*Folder:* " + record.folder, "",
      "_Review and merge it on the PC; the folder stays until you remove it." + (record.denied ? " " + record.denied + " action(s) were denied." : "") + "_",
      "_buddy changes " + record.n + " · buddy continue " + record.n + ": <more> · buddy clean " + record.n + "_"].join("\n");
  }

  const startedText = (record, title) => ["Spideyy, *RUN " + record.n + " " + title + "* · " + record.project, "",
    "*Branch:* " + record.branch, "*Folder:* " + record.folder, ...(record.model ? ["*Model:* " + record.model] : []), "",
    "I'll message you when it needs your OK and when it finishes.", "_buddy stop " + record.n + " ends it · buddy runs lists runs_"].join("\n");

  // Claude Code prints one JSON event per line (stream-json). Longer lines are tool results or file contents: they are
  // dropped unread, so a huge one costs no memory.
  const LINE_MAX = 1_000_000;
  function readEvents(state, chunk, onEvent) {
    state.buf += chunk;
    let end;
    while ((end = state.buf.indexOf("\n")) >= 0) {
      const line = state.buf.slice(0, end);
      state.buf = state.buf.slice(end + 1);
      if (state.skip) { state.skip = false; continue; }
      if (line.length < LINE_MAX) { try { onEvent(JSON.parse(line)); } catch { /* not an event */ } }
    }
    if (state.buf.length > LINE_MAX) { state.buf = ""; state.skip = true; }
  }

  function onEvent(record, state, event) {
    if (event?.type === "system" && event.subtype === "init" && event.session_id && event.session_id !== record.sessionId) {
      record.sessionId = event.session_id;  // saved at once: buddy continue needs it even if Buddy restarts during the run
      void save().catch(() => {});
    } else if (event?.type === "assistant") {
      for (const part of event.message?.content || []) {
        if (part?.type === "tool_use") { record.steps = (record.steps || 0) + 1; record.last = clip(stepText(part.name, part.input), 50); }
      }
    } else if (event?.type === "rate_limit_event") state.limit = usageLimit(event) || state.limit;
    else if (event?.type === "result") state.result = event;
  }

  function launch(record, input, resume = false) {
    const token = newToken();
    const settings = { disableClaudeAiConnectors: true, hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: process.execPath,
      args: [hookScript], timeout: Math.round(ANSWER_MS / 1000) + 60, onFailure: "block" }] }] } };
    const settingsFile = path.join(worktreeRoot, ".runs", "run-" + record.n + "-settings.json");
    const args = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits", "--permission-prompts", "none", "--strict-mcp-config",
      "--settings", settingsFile, "--append-system-prompt", rulesFor(record)];
    if (record.model) args.push("--model", record.model);
    if (resume) args.push("--resume", record.sessionId);
    const state = { token, ending: "", buf: "", skip: false, result: null, limit: null, errors: "", done: false };
    live.set(record.n, state);
    const finish = async (exitCode, spawnError) => {
      if (state.done) return;
      state.done = true;
      clearTimeout(state.timer);
      live.delete(record.n);
      closeAsks(record.n, "The run ended.");
      readEvents(state, "\n", (event) => onEvent(record, state, event));  // a last line without its newline
      const result = state.result;
      record.status = state.ending || (result && !result.is_error && exitCode === 0 ? "finished" : "failed");
      record.endedAt = Date.now();
      record.summary = clipLines(result?.result || "", 1500);
      record.denied = Array.isArray(result?.permission_denials) ? result.permission_denials.length : 0;
      record.limit = state.limit || (result?.is_error ? usageLimit(null, result.result) : null);
      if (result?.session_id) record.sessionId = result.session_id;
      record.changes = await changeSummary(record);
      await save();
      const detail = spawnError ? "Claude Code could not start: " + clip(spawnError.message, 200) : clip(state.errors, 300);
      await send(finishText(record, detail));
    };
    return writeFile(settingsFile, JSON.stringify(settings, null, 1), { encoding: "utf8", mode: 0o600 }).then(() => {
      const child = spawn(claude[0], [...claude.slice(1), ...args], { cwd: record.folder, windowsHide: true,
        env: childEnv(process.env, { ...env, BUDDY_RUN_ID: String(record.n), BUDDY_RUN_TOKEN: token, BUDDY_RUN_WORKTREE: record.folder, BUDDY_URL: buddyUrl }) });
      state.child = child;
      record.pid = child.pid;
      child.stdout.setEncoding("utf8");  // a character split across two chunks stays whole
      child.stdout.on("data", (d) => readEvents(state, d, (event) => onEvent(record, state, event)));
      child.stderr.on("data", (d) => { state.errors = (state.errors + d).slice(-4000); });
      // Buddy exits on an unhandled rejection, so a failed save or send here must not escape
      const ended = (code, error) => finish(code, error).catch(() => console.log("Run " + record.n + " ended, but its record or message failed."));
      child.on("error", (error) => { if (!child.pid) void ended(null, error); });
      child.on("close", (code) => void ended(code));
      child.stdin.on("error", () => { /* it exited before reading the task; close reports it */ });
      child.stdin.end(input);
      state.timer = setTimeout(() => void stop(record.n, "timed out").catch(() => {}), RUN_LIMIT_MS);
    });
  }

  /** Starts Claude Code for record; returns null, or why it could not start (the record is then marked failed). */
  async function launchOrFail(record, input, resume) {
    try { await launch(record, input, resume); }
    catch (error) {
      live.delete(record.n);
      Object.assign(record, { status: "failed", endedAt: Date.now(), summary: "Claude Code could not start: " + clip(error?.message, 200) });
      await save();
      return "Run " + record.n + " could not start: " + clip(error?.message, 200) + ". Its folder is " + record.folder + ".";
    }
    await save();
    return null;
  }

  /** Makes the run's worktree and starts Claude Code in it. */
  async function begin(record) {
    record.status = "running";  // at once, so a run started meanwhile sees this one as busy
    const folder = path.join(worktreeRoot, slug(record.project, 30) + "-" + record.n);
    let branch = "buddy/" + slug(record.task, 40) + "-" + record.n;
    if ((await git(record.repo, ["rev-parse", "--verify", "--quiet", "refs/heads/" + branch])).ok) branch += "-" + Date.now().toString(36);
    await mkdir(path.join(worktreeRoot, ".runs"), { recursive: true });
    const added = await git(record.repo, ["worktree", "add", "-b", branch, folder, record.base]);
    if (!added.ok) {
      Object.assign(record, { status: "failed", endedAt: Date.now(), summary: "Could not make the copy for the run: " + clip(added.err, 200) });
      await save();
      return "Run " + record.n + " could not start. " + record.summary;
    }
    Object.assign(record, { folder, branch, status: "running", startedAt: Date.now() });
    return (await launchOrFail(record, record.task, false)) || startedText(record, "STARTED");
  }

  function continueBlocker(record, n) {
    if (!record) return "There is no run " + n + ". See buddy runs.";
    if (record.status === "running") return "Run " + n + " is still working. Wait for it to finish, or end it with buddy stop " + n + ".";
    if (record.status === "waiting") return "Run " + n + " has not started yet; it waits for tonight.";
    if (!record.folder) return "Run " + n + " never started, so there is nothing to go on from.";
    if (record.cleaned || !existsSync(record.folder)) return "Run " + n + "'s folder was removed, so it cannot go on. Start a new run.";
    if (!record.sessionId) return "Run " + n + " has no Claude session to go on from. Start a new run.";
    const busy = running();
    return busy ? "Run " + busy.n + " (" + busy.project + ") is still working. Wait for it, or end it with buddy stop " + busy.n + "." : null;
  }

  async function resume(plan) {
    const record = find(plan.n), blocked = continueBlocker(record, plan.n);
    if (blocked) return blocked;
    Object.assign(record, { status: "running", startedAt: Date.now(), followUps: (record.followUps || 0) + 1, lastInstruction: plan.task });
    if (plan.model) record.model = plan.model;
    return (await launchOrFail(record, plan.task, true)) || startedText(record, "CONTINUES");
  }

  /** Why record's worktree must stay, or null when removing it loses nothing (git keeps the branch and its commits). */
  async function cleanBlocker(record, n) {
    if (!record) return "There is no run " + n + ". See buddy runs.";
    if (record.status === "running" || live.has(n)) return "Run " + n + " is still working. End it first with buddy stop " + n + ".";
    if (!record.folder || record.cleaned || !existsSync(record.folder)) return "Run " + n + " has no folder to remove." + (record.branch ? " Its branch " + record.branch + " stays." : "");
    if (!insideFolder(record.folder, worktreeRoot) || path.resolve(record.folder).toLowerCase() === path.resolve(worktreeRoot).toLowerCase()) {
      return "Run " + n + "'s folder is not one Buddy made, so Buddy leaves it alone.";
    }
    const status = await git(record.folder, ["status", "--porcelain"]);
    if (!status.ok) return "Buddy could not check run " + n + "'s folder: " + clip(status.err, 160);
    const open = status.out.split("\n").filter(Boolean).length;
    return open ? "Run " + n + "'s folder has " + open + " uncommitted change(s), so Buddy keeps it: removing it would lose them. " +
      "Commit them on " + record.branch + " (or discard them) on the PC first." : null;
  }

  async function stop(n, why = "stopped") {
    const state = live.get(n), record = find(n);
    if (!record) return "There is no run " + n + ". See buddy runs.";
    if (record.status === "waiting") {
      Object.assign(record, { status: "cancelled", endedAt: Date.now() });
      await save();
      return "Cancelled run " + n + ". It had not started, so nothing was made.";
    }
    if (!state || !state.child) return "Run " + n + " is not running (" + record.status + ").";
    state.ending = why;
    closeAsks(n, why === "stopped" ? "The owner stopped the run." : "The run reached its 60-minute limit.");
    await killTree(state.child.pid);
    return "Stopping run " + n + ". Its changes stay in " + record.folder + ".";
  }

  /** Every minute: starts the waiting night run once it is night and the PC has room, or gives up after that night. */
  async function tick() {
    const record = waiting();
    if (!record || ticking) return;
    ticking = true;
    try {
      const t = now();
      if (inQuietHours(NIGHT, t)) {
        if (!record.sawNight) { record.sawNight = true; await save(); }
        if (!running() && freeMemory() >= NIGHT_FREE) await send(await begin(record));
      } else if (record.sawNight || t - record.queuedAt > NIGHT_GIVE_UP_MS) {
        Object.assign(record, { status: "not started", endedAt: t });
        await save();
        await send(["Spideyy, *RUN " + record.n + " DID NOT START* · " + record.project, "",
          "Between " + NIGHT.replace("-", " and ") + " the PC never had " + NIGHT_FREE / 1024 ** 3 + " GB of memory free while no other run was working.",
          "_Send buddy run tonight again, or buddy run to start it now._"].join("\n"));
      }
    } finally { ticking = false; }
  }

  return {
    load,
    stop,
    tick,

    /** buddy run: checks the project and returns the plan with a start code; nothing happens until buddy start <code>. */
    async request(project, task, { model = "", tonight = false } = {}) {
      prune();
      const busy = running(), queued = waiting();
      if (tonight && queued) return "Run " + queued.n + " (" + queued.project + ") already waits for tonight; one at a time. Cancel it with buddy stop " + queued.n + ".";
      if (busy && !tonight) return "Run " + busy.n + " (" + busy.project + ") is still working. Wait for it, or end it with buddy stop " + busy.n + ".";
      if (!project.path || !existsSync(project.path)) return project.name + " has no folder on this PC, so an agent cannot work on it.";
      const top = (await git(project.path, ["rev-parse", "--show-toplevel"])).out.trim();
      if (!top) return project.name + " is not a git repository. Runs need git, so they can work in a copy and leave your folder alone.";
      const head = (await git(top, ["log", "-1", "--format=%H%x09%cs%x09%s"])).out.trim();
      if (!head) return project.name + " has no commits yet. Commit once on the PC, then try again.";
      const [sha, date, subject] = head.split("\t");
      const dirty = (await git(top, ["status", "--porcelain"])).out.split("\n").filter(Boolean).length;
      const code = newCode();
      starts.set(code, { kind: "run", project: project.name, repo: path.resolve(top), task, sha, model, tonight, until: Date.now() + ANSWER_MS });
      return ["Spideyy, *START AN AGENT" + (tonight ? " TONIGHT" : "") + "?*", "", "*" + project.name + "* · Claude Code" + (model ? " · " + model : ""), "Task: " + clip(task, 300), "",
        "It works in a copy of the project on a new branch, made from the last commit (" + date + ": " + clip(subject, 60) + ")." +
          (dirty ? " Your " + dirty + " uncommitted file(s) are not in it." : ""),
        "It may read and edit files in that copy. Commands and web access ask you first. It never pushes.",
        ...(tonight ? ["It starts between " + NIGHT.replace("-", " and ") + " (" + TIME_ZONE + ") once the PC has " + NIGHT_FREE / 1024 ** 3 + " GB of memory free " +
          "and no other run is working. What it asks while you sleep is denied after 10 min, so tasks that need only file edits suit it best."] : []), "",
        "Reply *buddy start " + code + "* within 10 min."].join("\n");
    },

    /** buddy start <code>: starts the run (or queues it for tonight), or goes on with a finished one. */
    async start(code) {
      prune();
      const plan = starts.get(code);
      if (plan?.kind === "clean") return "That code removes a run's folder: send buddy confirm " + code + ".";
      if (!plan) return "No agent start waits for code " + code + ". Codes last 10 minutes; send buddy run again.";
      starts.delete(code);
      if (plan.kind === "continue") return resume(plan);
      const busy = running(), queued = waiting();
      if (busy && !plan.tonight) return "Run " + busy.n + " started meanwhile. Wait for it, or end it with buddy stop " + busy.n + ".";
      if (plan.tonight && queued) return "Run " + queued.n + " already waits for tonight. Cancel it with buddy stop " + queued.n + " first.";
      const record = { n: nextNumber++, project: plan.project, task: plan.task, repo: plan.repo, base: plan.sha, model: plan.model,
        status: plan.tonight ? "waiting" : "running" };
      runs.push(record);
      if (!plan.tonight) return begin(record);
      record.queuedAt = now();
      await save();
      return ["Spideyy, *RUN " + record.n + " WAITS FOR TONIGHT* · " + record.project, "",
        "It starts between " + NIGHT.replace("-", " and ") + " when the PC has room, and I'll message you then.", "_buddy stop " + record.n + " cancels it_"].join("\n");
    },

    /** buddy continue <n>: <more>: the plan with a start code; the run goes on in its worktree and Claude session. */
    async continueRequest(n, task, model = "") {
      prune();
      const record = find(n), blocked = continueBlocker(record, n);
      if (blocked) return blocked;
      const code = newCode();
      starts.set(code, { kind: "continue", n, task, model, until: Date.now() + ANSWER_MS });
      return ["Spideyy, *CONTINUE RUN " + n + "?*", "", "*" + record.project + "* · Claude Code" + ((model || record.model) ? " · " + (model || record.model) : ""),
        "More: " + clip(task, 300), "",
        "It goes on in the same copy and branch (" + record.branch + ") and the same Claude session, under the same rules: commands and web access ask you first, and it never pushes.", "",
        "Reply *buddy start " + code + "* within 10 min."].join("\n");
    },

    /** buddy changes <n>: the files a run changed, from its worktree. Read-only. */
    async files(n) {
      const record = find(n);
      if (!record) return "There is no run " + n + ". See buddy runs.";
      if (!record.folder) return "Run " + n + " has not made its folder yet (" + record.status + ").";
      if (record.cleaned || !existsSync(record.folder)) return "Run " + n + "'s folder was removed. Its branch " + record.branch + " keeps what was committed.";
      const [numbers, added] = await Promise.all([git(record.folder, ["diff", "--numstat", record.base]), git(record.folder, ["ls-files", "--others", "--exclude-standard"])]);
      if (!numbers.ok) return "Buddy could not read run " + n + "'s changes: " + clip(numbers.err, 160);
      const rows = numbers.out.split("\n").filter(Boolean).map((line) => {
        const [plus, minus, ...name] = line.split("\t");
        return name.join("\t") + " · " + (plus === "-" ? "binary" : "+" + plus + " -" + minus);
      });
      for (const file of added.out.split("\n").filter(Boolean)) rows.push(file + " · new");
      const head = "Spideyy, *RUN " + n + " CHANGES* · " + record.project;
      if (!rows.length) return head + "\n\nNo files changed yet.";
      return [head, "", ...rows.slice(0, 25), ...(rows.length > 25 ? ["…and " + (rows.length - 25) + " more"] : []), "", "_" + record.branch + "_"].join("\n");
    },

    /** buddy clean <n>: the plan with a confirm code; nothing is removed until buddy confirm <code>. */
    async cleanRequest(n) {
      prune();
      const record = find(n), blocked = await cleanBlocker(record, n);
      if (blocked) return blocked;
      const code = newCode();
      starts.set(code, { kind: "clean", n, until: Date.now() + ANSWER_MS });
      return ["Spideyy, *REMOVE RUN " + n + "'S FOLDER?*", "", "*" + record.project + "* · " + record.folder,
        "Nothing in it is uncommitted, so nothing is lost. The branch " + record.branch + " stays.", "",
        "Reply *buddy confirm " + code + "* within 10 min."].join("\n");
    },

    /** buddy confirm <code>: removes the worktree with git, which itself refuses one with uncommitted changes. */
    async confirm(code) {
      prune();
      const plan = starts.get(code);
      if (plan && plan.kind !== "clean") return "That code starts an agent: send buddy start " + code + ".";
      if (!plan) return "Nothing waits for code " + code + ". Codes last 10 minutes; send buddy clean <number> again.";
      starts.delete(code);
      const record = find(plan.n), blocked = await cleanBlocker(record, plan.n);
      if (blocked) return blocked;
      const removed = await git(record.repo, ["worktree", "remove", record.folder]);  // never --force
      if (!removed.ok) return "Not removed: " + clip(removed.err, 200);
      Object.assign(record, { cleaned: true, cleanedAt: Date.now() });
      await save();
      return "Removed run " + plan.n + "'s folder. Its branch " + record.branch + " stays in " + record.project + ".";
    },

    /** buddy allow / deny <code> */
    answer(code, allow) {
      prune();
      const a = pendingAsks().find((x) => x.code === code);
      if (!a) {
        const plan = starts.get(code);
        return plan ? "That code " + (plan.kind === "clean" ? "removes a run's folder: send buddy confirm " : "starts a run: send buddy start ") + code + "." :
          "Nothing waits for code " + code + ". It may have been answered already or expired (10 min).";
      }
      Object.assign(a, { state: allow ? "allow" : "deny", reason: allow ? "The owner allowed it on WhatsApp." : "The owner denied it on WhatsApp.", answeredAt: Date.now() });
      return (allow ? "Allowed" : "Denied") + " for run " + a.run + ": " + clip(a.detail, 120);
    },

    /** buddy runs */
    list() {
      prune();
      if (!runs.length) return "Spideyy, *AGENT RUNS*\n\nNo runs yet. Start one with buddy run <project>: <task>.";
      const t = now(), lines = ["Spideyy, *AGENT RUNS*", ""];
      for (const r of runs.slice(-8).reverse()) {
        const asking = pendingAsks(r.n).length;
        const when = r.status === "running" ? since(t - r.startedAt) : r.status === "waiting" ? "starts tonight" : since(t - (r.endedAt || t)) + " ago";
        const progress = r.status === "running" && r.steps ? " · " + r.steps + (r.steps === 1 ? " step" : " steps") + " · last: " + r.last : "";
        lines.push(r.n + ". *" + r.project + "* · " + r.status + " · " + when + progress + (asking ? " · " + asking + " waiting for you" : ""),
          "    _" + clip(r.lastInstruction || r.task, 70) + "_");
        if (r.branch) lines.push("    _" + r.branch + (r.cleaned ? " · folder removed" : "") + "_");
      }
      lines.push("", "_buddy changes <n> · buddy continue <n>: <more> · buddy stop <n> · buddy clean <n>_");
      return lines.join("\n");
    },

    /** From run-hook.mjs: asks the owner. Returns { status, body }. */
    async permission(runNumber, token, request) {
      prune();
      const n = Number(runNumber), state = live.get(n), record = find(n);
      if (!state || !record || !tokenMatches(state.token, token)) return { status: 403, body: { error: "Unknown run." } };
      const detail = String(request?.detail || ""), action = clip(request?.action || "do this", 40);
      const id = randomUUID(), ask = { id, code: newCode(), run: n, action, detail, state: "pending", reason: "", until: Date.now() + ANSWER_MS };
      asks.set(id, ask);
      const unsafe = shownVerdict(detail, "request");
      if (unsafe) Object.assign(ask, { state: "deny", reason: unsafe.reason, answeredAt: Date.now() });
      else if (!(await send(["Spideyy, *RUN " + n + " ASKS* · " + record.project, "Claude wants to " + action + ":", "```", detail, "```",
        "Reply *buddy allow " + ask.code + "* or *buddy deny " + ask.code + "*",
        "_No answer in 10 min denies it. A command runs code in the run's folder, which the agent may have changed._"].join("\n"), true))) {
        Object.assign(ask, { state: "deny", reason: "Buddy could not reach the owner on WhatsApp, so it was denied.", answeredAt: Date.now() });
      }
      return { status: 200, body: { id } };
    },

    /** From run-hook.mjs: the answer so far. */
    poll(runNumber, token, id) {
      prune();
      const n = Number(runNumber), state = live.get(n), ask = asks.get(id);
      if (!ask || ask.run !== n) return { status: 404, body: { error: "Unknown request." } };
      if (state && !tokenMatches(state.token, token)) return { status: 403, body: { error: "Unknown run." } };
      return { status: 200, body: { state: ask.state, reason: ask.reason } };
    },

    activeCount: () => (running() ? 1 : 0)
  };
}
