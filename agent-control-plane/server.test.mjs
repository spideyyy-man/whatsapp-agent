// The WhatsApp commands, end to end through handleCommand. It runs a copy of the app in a temporary folder, so the
// real .private state, notes vault, ledger and WhatsApp are never touched (no OpenWA key there: nothing is sent).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = await mkdtemp(path.join(os.tmpdir(), "buddy-test-"));
const app = path.join(root, "agent-control-plane");
await mkdir(app);
for (const name of await readdir(here)) {
  if (/\.(mjs|md|json)$/.test(name) && !name.endsWith(".test.mjs")) await copyFile(path.join(here, name), path.join(app, name));
}
await mkdir(path.join(root, ".agent-control"));
await writeFile(path.join(root, ".agent-control", "agent-events.jsonl"), JSON.stringify({ schema: 1,
  timestamp: new Date(Date.now() - 120_000).toISOString(), event: "blocked", task_id: "t-1", agent: "Forge",
  project: "Test Project", task: "Deploy check", detail: "" }) + "\n");
const inbox = path.join(root, "second-brain", "Inbox");
await mkdir(inbox, { recursive: true });
Object.assign(process.env, { BUDDY_NO_SERVER: "1", WA_API_KEY: "", JARVIS_OBSERVER_FILE: "", BUDDY_NOTES_DIR: path.join(root, "second-brain") });
const { handleCommand } = await import(pathToFileURL(path.join(app, "server.mjs")).href);
const ask = (command) => handleCommand(command, "test");
after(() => rm(root, { recursive: true, force: true }));

test("help lists the personal and alert commands", async () => {
  const help = await ask("help");
  for (const line of ["buddy note <text>", "buddy remind 30m <text>", "buddy quiet hours 23:00-08:00", "buddy more"]) assert.match(help, new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("agent runs: listed in help, WhatsApp only, and a project must match", async () => {
  assert.match(await ask("help"), /buddy run <project>: <task> · Claude Code on a new branch/);
  assert.match(await ask("run test project: fix it"), /WhatsApp self-chat only/);
  const wa = (command) => handleCommand(command, "whatsapp");
  assert.match(await wa("run zzqqxx: fix it"), /No project matches "zzqqxx"/);
  assert.match(await wa("run fix it"), /^Use buddy run \[tonight\] <project> \[haiku \/ sonnet \/ opus\]: <task>/);
  assert.match(await wa("runs"), /No runs yet/);
  assert.match(await wa("allow 1234"), /Nothing waits for code 1234/);
  assert.match(await wa("stop 9"), /There is no run 9/);
  for (const command of ["changes 9", "clean 9", "continue 9: add a test"]) assert.match(await wa(command), /There is no run 9/, command);
  assert.match(await wa("confirm 1234"), /Nothing waits for code 1234/);
  assert.match(await ask("changes 9"), /WhatsApp self-chat only/);
  const help = await ask("help");
  for (const line of ["buddy run tonight <project>: <task>", "buddy changes <number>", "buddy continue <number>: <more>", "buddy clean <number>", "voice note"]) {
    assert.ok(help.includes(line), line);
  }
});

test("a mistyped command gets a suggestion instead of the model", async () => {
  assert.match(await ask("actve"), /Did you mean buddy active\?/);
});

test("attention lists the blocked task, and ack dismisses it", async () => {
  assert.match(await ask("attention"), /1\. \*Test Project\* · blocked/);
  assert.match(await ask("ack 1"), /^Dismissed: BLOCKED/);
  assert.match(await ask("attention"), /Nothing needs a look/);
});

test("reminders are saved, listed and cancelled", async () => {
  assert.match(await ask("remind soon please"), /^Use buddy remind 30m/);
  assert.match(await ask("remind 30m stretch"), /^Reminder set for .*\(in 30 min\): stretch$/);
  assert.match(await ask("reminders"), /1\. .* · stretch/);
  const saved = JSON.parse(await readFile(path.join(app, ".private", "reminders.json"), "utf8"));
  assert.equal(saved.length, 1);
  assert.equal(await ask("reminders cancel 1"), "Cancelled 1 reminder(s).");
  assert.match(await ask("reminders"), /No reminders are set/);
});

test("a note becomes a new file in the Inbox", async () => {
  assert.match(await ask("note call the bank"), /^Saved to your notes Inbox: WhatsApp note /);
  const [file] = await readdir(inbox);
  assert.match(await readFile(path.join(inbox, file), "utf8"), /call the bank/);
  assert.match(await ask("note"), /^Use buddy note <text>/);
});

test("quiet hours are set and cleared", async () => {
  assert.match(await ask("quiet hours 23:00-08:00"), /Quiet hours: 23:00-08:00/);
  assert.match(await ask("quiet hours 25:00-08:00"), /^Use buddy quiet hours/);
  assert.match(await ask("quiet hours off"), /Quiet hours: off\./);
});

test("status and device answer from live data", async () => {
  const status = await ask("status");
  assert.match(status, /\*STATUS\* · \d\d:\d\d\n\n\*Device\*\nCPU \d+% · Memory [\d.]+ GB free of [\d.]+ GB\n/);
  assert.match(status, /Needs a look: 0\n/);  // the blocked task was dismissed above
  const device = await ask("device");
  assert.match(device, /\*Disks\*\n- C: [\d.]+ GB free of [\d.]+ GB/);
  assert.match(device, /\*Using the most memory\*\n(- \S|_The app list could not be read just now)/);  // tasklist can time out on a busy PC
});

test("factual questions are answered from live data, not the model", async () => {
  const { factualIntent } = await import(pathToFileURL(path.join(app, "server.mjs")).href);
  const cases = {
    "what needs my attention": "attention", "is anything blocked?": "attention", "how is my pc doing": "device",
    "how much free space is left on the disk": "device", "what did agents do today": "today", "what happened this week": "week",
    "what is running right now": "active", "is claude working": "active", "give me an overview": "status",
    "what is in my memory about forge": null, "which projects use react": null, "write a plan for the next release": null
  };
  for (const [question, intent] of Object.entries(cases)) assert.equal(factualIntent(question), intent, question);
  assert.match(await ask("ask how is my pc doing?"), /\*DEVICE\*[\s\S]*_Answered from live data, not the model\._$/);
});

test("more and forget without a conversation", async () => {
  assert.match(await ask("more"), /There is no answer to continue/);
  assert.match(await ask("forget"), /^Done: Buddy forgot this conversation/);
});
