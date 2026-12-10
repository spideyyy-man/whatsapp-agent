// Agent runs started from WhatsApp: the safety rules, the hook's exchange with Buddy, and whole runs in a real git
// worktree with a stand-in for Claude Code (no model is called and nothing is sent to WhatsApp).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRuns, insideFolder, limitText, parseContinue, parseRun, shellVerdict, stepText, toolDecision, usageLimit } from "./runs.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), "buddy-runs-"));
after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));
const WT = path.join(root, "wt", "demo-1");

test("buddy run needs a project, a colon and a task; tonight and a model are optional", () => {
  assert.deepEqual(parseRun("run forge: fix the login test"), { project: "forge", task: "fix the login test", model: "", tonight: false });
  assert.deepEqual(parseRun("RUN Forge AI :  add tests\nfor the parser"), { project: "Forge AI", task: "add tests\nfor the parser", model: "", tonight: false });
  assert.deepEqual(parseRun("run forge sonnet: fix it"), { project: "forge", task: "fix it", model: "sonnet", tonight: false });
  assert.deepEqual(parseRun("run tonight Forge AI Opus: tidy the docs"), { project: "Forge AI", task: "tidy the docs", model: "opus", tonight: true });
  assert.deepEqual(parseRun("run sonnet: fix it"), { project: "sonnet", task: "fix it", model: "", tonight: false });  // a project may be named so
  for (const bad of ["run forge fix it", "run : fix it", "run forge: ok", "runs", "run"]) assert.equal(parseRun(bad), null, bad);
  assert.deepEqual(parseContinue("continue 3: also add a test"), { n: 3, model: "", task: "also add a test" });
  assert.deepEqual(parseContinue("Continue 12 Haiku : fix the typo"), { n: 12, model: "haiku", task: "fix the typo" });
  for (const bad of ["continue: x y z", "continue 3 add it", "continue 3: ok", "continue x: more work"]) assert.equal(parseContinue(bad), null, bad);
});

test("progress words and the usage limit for the phone", () => {
  assert.equal(stepText("Edit", { file_path: "D:\\x\\src\\parser.ts" }), "editing parser.ts");
  assert.equal(stepText("Bash", { command: "npm test" }), "running a command");
  assert.equal(stepText("Glob", {}), "searching files");
  assert.equal(stepText("Write", {}), "editing a file");
  assert.equal(usageLimit({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: 1 } }), null);
  assert.deepEqual(usageLimit({ rate_limit_info: { status: "rejected", resetsAt: 1796900400, rateLimitType: "seven_day" } }), { type: "seven_day", resetsAt: 1796900400 });
  assert.deepEqual(usageLimit(null, "Claude AI usage limit reached|1796900400"), { type: "", resetsAt: 1796900400 });
  assert.equal(usageLimit(null, "Tests failed"), null);
  // 1796900400 s is 2026-12-10 11:00 UTC, 16:30 in Asia/Kolkata
  assert.equal(limitText({ type: "seven_day", resetsAt: 1796900400 }, Date.UTC(2026, 11, 7, 6)), "Your Claude weekly usage limit was reached. It resets Thu 2026-12-10 at 16:30 (Asia/Kolkata).");
  assert.equal(limitText({ type: "five_hour", resetsAt: 1796900400 }, Date.UTC(2026, 11, 10, 1)), "Your Claude 5-hour usage limit was reached. It resets today at 16:30 (Asia/Kolkata).");
  assert.equal(limitText({ type: "", resetsAt: 0 }), "Your Claude usage limit was reached.");
});

test("files: inside the run's folder only, and never its .git or .claude", () => {
  assert.ok(insideFolder("src/app.js", WT));
  assert.ok(insideFolder(WT.toUpperCase() + "\\src\\app.js", WT));  // Windows paths ignore case
  assert.ok(!insideFolder("../demo-10/x.js", WT));
  assert.ok(!insideFolder(WT + "0\\x.js", WT));  // a sibling whose name starts the same
  assert.equal(toolDecision("Read", { file_path: path.join(WT, "README.md") }, WT).decision, "none");
  assert.equal(toolDecision("Edit", { file_path: "src/a.js" }, WT).decision, "none");
  assert.equal(toolDecision("Read", { file_path: "D:/spideyy/openwa-control/.env" }, WT).decision, "deny");
  assert.equal(toolDecision("Write", { file_path: path.join(WT, "..", "elsewhere.txt") }, WT).decision, "deny");
  assert.equal(toolDecision("Write", { file_path: path.join(WT, ".git") }, WT).decision, "deny");
  assert.equal(toolDecision("Edit", { file_path: path.join(WT, ".claude", "settings.json") }, WT).decision, "deny");
  assert.equal(toolDecision("Read", { file_path: path.join(WT, ".claude", "settings.json") }, WT).decision, "none");  // reading is fine
  assert.equal(toolDecision("Glob", { pattern: "**/*.js" }, WT).decision, "none");
  assert.equal(toolDecision("Glob", { pattern: "C:/Users/**/*.pem" }, WT).decision, "deny");
  assert.equal(toolDecision("Grep", { pattern: "x", path: "C:\\Users" }, WT).decision, "deny");
});

test("tools: MCP, cloud agents and unknown tools are denied; web access asks", () => {
  assert.equal(toolDecision("mcp__claude_ai_Gmail__send_message", {}, WT).decision, "deny");
  assert.equal(toolDecision("Agent", { isolation: "remote", prompt: "x" }, WT).decision, "deny");
  assert.equal(toolDecision("Agent", { prompt: "x" }, WT).decision, "allow");
  assert.equal(toolDecision("Skill", { skill: "claude-model-router" }, WT).decision, "allow");  // headless Claude denies it otherwise
  assert.equal(toolDecision("EnterWorktree", {}, WT).decision, "deny");
  assert.equal(toolDecision("CronCreate", {}, WT).decision, "deny");
  assert.deepEqual(toolDecision("WebFetch", { url: "https://nodejs.org/api/fs.html" }, WT), { decision: "ask", reason: "open this web page", detail: "https://nodejs.org/api/fs.html" });
  assert.equal(toolDecision("WebFetch", { url: "https://x.example/?token=abc123" }, WT).decision, "deny");
});

test("commands: read-only git runs, pushing and private files never, the rest asks", () => {
  for (const c of ["git status", "git diff --stat", "git log --oneline -5", "git show HEAD~1", "git branch --show-current", "ls -la", "pwd"]) {
    assert.equal(shellVerdict(c).decision, "allow", c);
  }
  for (const c of ["git diff ../other", "git diff --no-index C:/Users/x/.npmrc b", "git -c core.pager=evil log", "git log; rm -rf .",
    "git status && npm test", "git diff > out.txt", "git log $(whoami)", "ls ..", "npm test", "node -e \"console.log(process.env.HOME)\""]) {
    assert.equal(shellVerdict(c).decision, "ask", c);
  }
  for (const c of ["git push", "git -C D:/x push origin main", "gh pr create", "cat ../openwa-control/.env", "type C:\\Users\\me\\.ssh\\id_rsa",
    "curl -H 'api_key: 123' x", "echo \u202eevil", "x".repeat(601), "echo ```", ""]) {
    assert.equal(shellVerdict(c).decision, "deny", c.slice(0, 40));
  }
  assert.equal(shellVerdict("git commit -m \"push the fix\"").decision, "ask");  // the word push in a message is not a push
  assert.equal(toolDecision("PowerShell", { command: "git push" }, WT).decision, "deny");
});

test("the agent's environment has one PATH, whatever its case", async () => {
  const { childEnv } = await import("./runs.mjs");
  assert.deepEqual(childEnv({ Path: "C:\\old", HOME: "h" }, { PATH: "D:\\bin;C:\\old", X: "1" }), { HOME: "h", PATH: "D:\\bin;C:\\old", X: "1" });
});

// ---- the hook script against a stand-in Buddy ----

function runHook(env, input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(here, "run-hook.mjs")], { env: { ...process.env, ...env } });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.on("close", (code) => resolve({ code, out: out ? JSON.parse(out).hookSpecificOutput : null }));
    child.stdin.end(JSON.stringify(input));
  });
}

test("hook: decides locally, asks Buddy for commands, and denies when Buddy is unreachable", async () => {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push([req.method, req.url, req.headers["x-buddy-token"], body]);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.method === "POST" ? { id: "00000000-0000-4000-8000-000000000001" } :
      seen.filter((s) => s[0] === "GET").length < 2 ? { state: "pending" } : { state: "allow", reason: "The owner allowed it on WhatsApp." }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const env = { BUDDY_RUN_ID: "7", BUDDY_RUN_TOKEN: "t0ken", BUDDY_RUN_WORKTREE: WT, BUDDY_URL: "http://127.0.0.1:" + server.address().port };
  try {
    assert.deepEqual(await runHook(env, { tool_name: "Read", tool_input: { file_path: path.join(WT, "a.txt") } }), { code: 0, out: null });
    const outside = await runHook(env, { tool_name: "Read", tool_input: { file_path: "C:\\Windows\\win.ini" } });
    assert.equal(outside.out.permissionDecision, "deny");
    const asked = await runHook(env, { tool_name: "Bash", tool_input: { command: "npm test" } });
    assert.deepEqual([asked.code, asked.out.permissionDecision, asked.out.permissionDecisionReason], [0, "allow", "The owner allowed it on WhatsApp."]);
    assert.deepEqual(JSON.parse(seen[0][3]), { action: "run this command", detail: "npm test" });
    assert.equal(seen[0][2], "t0ken");
    assert.equal(seen.length, 3);  // one request, then polls until the answer
  } finally { server.close(); }
  const gone = await runHook({ ...env, BUDDY_URL: "http://127.0.0.1:9" }, { tool_name: "Bash", tool_input: { command: "npm test" } });
  assert.equal(gone.out.permissionDecision, "deny");
  const unset = await runHook({ BUDDY_RUN_ID: "", BUDDY_RUN_TOKEN: "", BUDDY_RUN_WORKTREE: "", BUDDY_URL: "" }, { tool_name: "Read", tool_input: { file_path: "a" } });
  assert.equal(unset.out.permissionDecision, "deny");
});

// ---- whole runs: real repository and worktree, stand-in agent ----

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" });
const until = async (check, ms = 20_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = check(); if (value) return value; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error("timed out waiting");
};

test("a run: start code, worktree, an approval on WhatsApp, finish message; the owner's folder is untouched", async () => {
  const repo = path.join(root, "demo");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  await writeFile(path.join(repo, "README.md"), "demo\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "first");
  await writeFile(path.join(repo, "draft.txt"), "uncommitted work\n");
  // stand-in for Claude Code: prints stream-json events like claude -p; writes a file and asks to run a command through
  // the real hook; with --resume it goes on in the same session; a task saying "limit" hits the usage limit
  const fake = path.join(root, "fake-claude.mjs");
  await writeFile(fake, `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    let task = ""; for await (const c of process.stdin) task += c;
    const argv = process.argv.slice(2), arg = (name) => argv.includes(name) ? argv[argv.indexOf(name) + 1] : "";
    const emit = (event) => console.log(JSON.stringify(event));
    emit({ type: "system", subtype: "init", session_id: arg("--resume") || "sess-1" });
    if (task.includes("sleep")) await new Promise((r) => setTimeout(r, 120_000));
    if (task.includes("limit")) {
      emit({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1796900400, rateLimitType: "five_hour" } });
      emit({ type: "result", is_error: true, result: "You've hit your limit (model=" + arg("--model") + ")", session_id: "sess-3", permission_denials: [] });
      process.exitCode = 1;
    } else if (arg("--resume")) {
      writeFileSync("more.txt", "more\\n");
      emit({ type: "result", is_error: false, result: "Went on in " + arg("--resume") + ": " + task, session_id: arg("--resume"), permission_denials: [] });
    } else {
      emit({ type: "assistant", message: { content: [{ type: "text", text: "Writing it." }, { type: "tool_use", name: "Write", input: { file_path: "hello.txt" } }] } });
      writeFileSync("hello.txt", "hi\\n");
      const hook = spawn(process.execPath, [${JSON.stringify(path.join(here, "run-hook.mjs"))}]);
      let out = ""; hook.stdout.on("data", (d) => { out += d; });
      hook.stdin.end(JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm test" } }));
      await new Promise((r) => hook.on("close", r));
      const decision = JSON.parse(out).hookSpecificOutput.permissionDecision;
      emit({ type: "user", message: { content: [{ type: "tool_result", content: "x".repeat(1_200_000) }] } });  // a huge line is skipped
      emit({ type: "result", is_error: false, result: "Added hello.txt.\\n- npm test was " + decision + ".", session_id: "sess-1", permission_denials: [] });
    }
  `);
  const sent = [];
  let runs;
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const id = req.url.split("/").pop();
    const out = req.method === "POST" ? await runs.permission(req.headers["x-buddy-run"], req.headers["x-buddy-token"], JSON.parse(body)) :
      runs.poll(req.headers["x-buddy-run"], req.headers["x-buddy-token"], id);
    res.writeHead(out.status, { "content-type": "application/json" });
    res.end(JSON.stringify(out.body));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    runs = createRuns({ stateFile: path.join(root, "runs.json"), worktreeRoot: path.join(root, "wt"), hookScript: path.join(here, "run-hook.mjs"),
      buddyUrl: "http://127.0.0.1:" + server.address().port, send: async (text, raw) => { sent.push({ text, raw }); return true; },
      claude: [process.execPath, fake] });
    await runs.load();

    assert.match(await runs.request({ name: "Nowhere", path: path.join(root, "missing") }, "do it"), /has no folder/);
    const plain = path.join(root, "plain");
    await mkdir(plain);
    assert.match(await runs.request({ name: "Plain", path: plain }, "do it"), /not a git repository/);

    const card = await runs.request({ name: "Demo", path: repo }, "add a greeting file");
    assert.match(card, /\*START AN AGENT\?\*[\s\S]*Your 1 uncommitted file\(s\) are not in it\./);
    const startCode = card.match(/buddy start (\d{4})/)[1];
    assert.match(await runs.start("0000" === startCode ? "0001" : "0000"), /No agent start waits/);
    const started = await runs.start(startCode);
    assert.match(started, /\*RUN 1 STARTED\* · Demo/);
    assert.match(await runs.start(startCode), /No agent start waits/);  // a code works once
    assert.match(await runs.request({ name: "Demo", path: repo }, "another"), /Run 1 \(Demo\) is still working/);

    const ask = await until(() => sent.find((m) => /RUN 1 ASKS/.test(m.text)));
    assert.equal(ask.raw, true);  // shown exactly, not reformatted
    assert.match(ask.text, /```\nnpm test\n```/);
    assert.match(runs.list(), /1\. \*Demo\* · running · .* · 1 step · last: editing hello\.txt · 1 waiting for you/);
    const code = ask.text.match(/buddy allow (\d{4})/)[1];
    assert.match(runs.answer(code, true), /^Allowed for run 1: npm test$/);
    assert.match(runs.answer(code, false), /Nothing waits for code/);

    const done = await until(() => sent.find((m) => /RUN 1 FINISHED/.test(m.text)));
    assert.match(done.text, /Added hello\.txt\.\n- npm test was allow\./);  // Claude's lines survive
    assert.match(done.text, /\*Changes:\* no changes to existing files · 1 new file\(s\)/);
    assert.match(done.text, /\*Branch:\* buddy\/add-a-greeting-file-1/);
    const folder = path.join(root, "wt", "demo-1");
    assert.ok(existsSync(path.join(folder, "hello.txt")));
    assert.ok(!existsSync(path.join(repo, "hello.txt")));  // the owner's folder is untouched
    assert.ok(existsSync(path.join(repo, "draft.txt")));
    assert.match(git(repo, "branch", "--list", "buddy/*"), /buddy\/add-a-greeting-file-1/);
    assert.match(done.text, /buddy changes 1 · buddy continue 1: <more> · buddy clean 1/);

    // buddy changes / continue / clean on the finished run
    assert.match(await runs.files(1), /\*RUN 1 CHANGES\* · Demo\n\nhello\.txt · new\n\n_buddy\/add-a-greeting-file-1_/);
    assert.match(await runs.files(9), /There is no run 9/);
    assert.match(await runs.continueRequest(9, "more work"), /There is no run 9/);
    const more = await runs.continueRequest(1, "also add more.txt");
    assert.match(more, /\*CONTINUE RUN 1\?\*[\s\S]*More: also add more\.txt[\s\S]*same Claude session/);
    const moreCode = more.match(/buddy start (\d{4})/)[1];
    assert.match(await runs.confirm(moreCode), /That code starts an agent/);
    assert.match(await runs.start(moreCode), /\*RUN 1 CONTINUES\* · Demo/);
    assert.match(await runs.continueRequest(1, "and again"), /Run 1 is still working/);
    const went = await until(() => sent.filter((m) => /RUN 1 FINISHED/.test(m.text))[1]);
    assert.match(went.text, /Went on in sess-1: also add more\.txt/);  // resumed the session the first part reported
    assert.ok(existsSync(path.join(folder, "more.txt")));
    assert.match(await runs.files(1), /hello\.txt · new\nmore\.txt · new/);

    assert.match(await runs.cleanRequest(1), /has 2 uncommitted change\(s\), so Buddy keeps it/);
    git(folder, "add", ".");
    git(folder, "commit", "-q", "-m", "run 1");
    const clean = await runs.cleanRequest(1);
    assert.match(clean, /\*REMOVE RUN 1'S FOLDER\?\*[\s\S]*The branch buddy\/add-a-greeting-file-1 stays/);
    const cleanCode = clean.match(/buddy confirm (\d{4})/)[1];
    assert.match(await runs.start(cleanCode), /That code removes a run's folder/);
    assert.match(runs.answer(cleanCode, true), /send buddy confirm/);
    assert.match(await runs.confirm(cleanCode), /Removed run 1's folder\. Its branch buddy\/add-a-greeting-file-1 stays in Demo\./);
    assert.match(await runs.confirm(cleanCode), /Nothing waits for code/);
    assert.ok(!existsSync(folder));
    assert.match(git(repo, "branch", "--list", "buddy/*"), /buddy\/add-a-greeting-file-1/);  // the branch and its commit stay
    assert.match(await runs.files(1), /folder was removed/);
    assert.match(await runs.continueRequest(1, "more work"), /folder was removed/);
    assert.match(await runs.cleanRequest(1), /no folder to remove/);
    assert.match(runs.list(), /buddy\/add-a-greeting-file-1 · folder removed/);

    const second = await runs.request({ name: "Demo", path: repo }, "sleep for a while");
    assert.match(await runs.start(second.match(/buddy start (\d{4})/)[1]), /RUN 2 STARTED/);
    assert.match(await runs.stop(2), /Stopping run 2/);
    const stopped = await until(() => sent.find((m) => /RUN 2 STOPPED/.test(m.text)));
    assert.match(stopped.text, /\*Folder:\*/);
    assert.match(await runs.stop(2), /not running \(stopped\)/);
    assert.match(runs.list(), /2\. \*Demo\* · stopped[\s\S]*1\. \*Demo\* · finished/);

    // a model per run, and a run that hits the usage limit
    const limited = await runs.request({ name: "Demo", path: repo }, "hit the limit", { model: "sonnet" });
    assert.match(limited, /\*Demo\* · Claude Code · sonnet/);
    assert.match(await runs.start(limited.match(/buddy start (\d{4})/)[1]), /RUN 3 STARTED[\s\S]*\*Model:\* sonnet/);
    const capped = await until(() => sent.find((m) => /RUN 3 /.test(m.text) && !/STARTED/.test(m.text)));
    assert.match(capped.text, /\*RUN 3 STOPPED: USAGE LIMIT\* · Demo/);
    assert.match(capped.text, /You've hit your limit \(model=sonnet\)/);
    assert.match(capped.text, /\*Usage limit:\* Your Claude 5-hour usage limit was reached\. It resets Thu 2026-12-10 at 16:30/);

    const reloaded = createRuns({ stateFile: path.join(root, "runs.json"), worktreeRoot: path.join(root, "wt"), hookScript: "", buddyUrl: "", send: async () => true });
    await reloaded.load();
    assert.match(reloaded.list(), /2\. \*Demo\* · stopped/);  // runs survive a Buddy restart
  } finally { server.close(); }
});

test("a night run waits for the night and free memory, and gives up after the night", async () => {
  const repo = path.join(root, "demo"), sent = [];  // made by the test above
  let clock = Date.UTC(2026, 11, 7, 6, 30), free = 0;  // 12:00 in Asia/Kolkata, no memory free
  const night = createRuns({ stateFile: path.join(root, "night.json"), worktreeRoot: path.join(root, "wt-night"), hookScript: path.join(here, "run-hook.mjs"),
    buddyUrl: "http://127.0.0.1:9", send: async (text) => { sent.push(text); return true; }, claude: [process.execPath, path.join(root, "fake-claude.mjs")],
    now: () => clock, freeMemory: () => free });
  await night.load();
  const card = await night.request({ name: "Demo", path: repo }, "check the limit overnight", { tonight: true });
  assert.match(card, /\*START AN AGENT TONIGHT\?\*[\s\S]*It starts between 23:00 and 07:00 \(Asia\/Kolkata\) once the PC has 1\.5 GB of memory free/);
  assert.match(await night.start(card.match(/buddy start (\d{4})/)[1]), /\*RUN 1 WAITS FOR TONIGHT\* · Demo/);
  assert.match(await night.request({ name: "Demo", path: repo }, "another one", { tonight: true }), /Run 1 \(Demo\) already waits for tonight/);
  assert.match(night.list(), /1\. \*Demo\* · waiting · starts tonight/);
  assert.match(await night.continueRequest(1, "more work"), /has not started yet/);

  await night.tick();                    // daytime: it waits
  clock = Date.UTC(2026, 11, 7, 18, 0);  // 23:30, but memory is short
  await night.tick();
  assert.equal(sent.length, 0);
  free = 4 * 1024 ** 3;
  await night.tick();
  assert.match(sent[0], /\*RUN 1 STARTED\* · Demo/);
  await until(() => sent.find((t) => /RUN 1 STOPPED: USAGE LIMIT/.test(t)));
  assert.ok(existsSync(path.join(root, "wt-night", "demo-1")));

  free = 0;                              // the next one never gets memory, so it gives up in the morning
  const card2 = await night.request({ name: "Demo", path: repo }, "check the limit again", { tonight: true });
  assert.match(await night.start(card2.match(/buddy start (\d{4})/)[1]), /RUN 2 WAITS FOR TONIGHT/);
  await night.tick();
  clock = Date.UTC(2026, 11, 8, 2, 0);   // 07:30
  await night.tick();
  assert.match(sent.at(-1), /\*RUN 2 DID NOT START\* · Demo[\s\S]*never had 1\.5 GB of memory free/);
  assert.match(night.list(), /2\. \*Demo\* · not started/);

  const card3 = await night.request({ name: "Demo", path: repo }, "check later", { tonight: true });
  await night.start(card3.match(/buddy start (\d{4})/)[1]);
  assert.match(await night.stop(3), /Cancelled run 3\. It had not started/);
  assert.match(night.list(), /3\. \*Demo\* · cancelled/);
});
