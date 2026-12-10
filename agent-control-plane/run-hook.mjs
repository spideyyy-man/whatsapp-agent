// PreToolUse hook for Claude Code runs started from WhatsApp (see runs.mjs). Buddy passes the run's folder, number and
// token in the environment. The hook is registered with onFailure "block", so a crash or a timeout blocks the tool call;
// every path below that cannot reach a decision denies.
import { hookOutput, toolDecision } from "./runs.mjs";

const { BUDDY_RUN_ID: run, BUDDY_RUN_TOKEN: token, BUDDY_RUN_WORKTREE: worktree, BUDDY_URL: base } = process.env;
const POLL_MS = 2000, GIVE_UP_MS = 10.5 * 60_000;

async function readInput() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  return JSON.parse(raw);
}

async function askOwner(action, detail) {
  const headers = { "content-type": "application/json", "x-buddy-run": run, "x-buddy-token": token };
  const created = await fetch(base + "/api/runs/permission", { method: "POST", headers, body: JSON.stringify({ action, detail }), signal: AbortSignal.timeout(90_000) });  // a swapping PC can take a while
  if (!created.ok) return ["deny", "Buddy did not accept the request (" + created.status + ")."];
  const { id } = await created.json();
  const until = Date.now() + GIVE_UP_MS;
  while (Date.now() < until) {
    const polled = await fetch(base + "/api/runs/permission/" + encodeURIComponent(id), { headers, signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (polled?.ok) {
      const { state, reason } = await polled.json();
      if (state === "allow" || state === "deny") return [state, reason];
    } else if (polled && polled.status !== 503) return ["deny", "Buddy lost the request (" + polled.status + ")."];
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  return ["deny", "The owner did not answer in time."];
}

async function decide() {
  if (!run || !token || !worktree || !base) return ["deny", "This run is not connected to Buddy, so it can do nothing."];
  const input = await readInput();
  const verdict = toolDecision(input.tool_name, input.tool_input, worktree);
  return verdict.decision === "ask" ? askOwner(verdict.reason, verdict.detail) : [verdict.decision, verdict.reason];
}

let decision, reason;
try { [decision, reason] = await decide(); }
catch (error) {  // the cause (ECONNREFUSED, TimeoutError, ...) says what to fix; Claude repeats it in its summary
  const cause = [error?.name, error?.cause?.code || error?.cause?.name].filter(Boolean).join(" / ") || "error";
  [decision, reason] = ["deny", "Buddy could not check this action (" + cause + "), so it was denied."];
}
const out = hookOutput(decision, reason);
// written once and left to flush: no process.exit, which can cut a pipe write short on Windows
if (out) process.stdout.write(JSON.stringify(out));
