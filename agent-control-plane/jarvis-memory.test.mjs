import assert from "node:assert/strict";
import test from "node:test";

import { fetchSharedMemories, formatSharedMemories, resolveMemoryProject } from "./jarvis-memory.mjs";

const projects = [
  { id: "forge-ai", name: "Forge AI", aliases: ["forge", "forge-ai"] },
  { id: "edit2", name: "EDIT2", aliases: ["edit2", "video-editing"] },
  { id: "project-os", name: "Project OS", aliases: ["project os"] }
];

test("project retrieval is scoped only when one project is explicitly identified", () => {
  assert.equal(resolveMemoryProject("What did we decide in Forge AI?", projects), "Forge AI");
  assert.equal(resolveMemoryProject("Review the video-editing pipeline", projects), "EDIT2");
  assert.equal(resolveMemoryProject("How are my projects doing?", projects), "");
  assert.equal(resolveMemoryProject("Forge AI and EDIT2 integration", projects), "");
});

test("memory formatting preserves provenance and limits output", () => {
  const text = formatSharedMemories([
    { kind: "decision", scope: "project", source_agent: "claude-code", confidence: 0.93, content: "Use the approved context contract." }
  ]);
  assert.match(text, /decision; project; source claude-code; confidence 0.93/);
  assert.match(text, /Use the approved context contract/);
  assert.equal(formatSharedMemories([]), "No matching approved JARVIS memory was available.");
});

test("bridge sends only a read-only query and degrades cleanly when JARVIS is offline", async () => {
  let seen;
  const rows = await fetchSharedMemories({
    baseUrl: "http://127.0.0.1:8765", token: "a".repeat(64), query: "Forge AI decision", project: "Forge AI",
    fetchImpl: async (url, options) => {
      seen = { url: String(url), options };
      return { ok: true, json: async () => ({ memories: [{ content: "approved" }] }) };
    }
  });
  assert.equal(rows[0].content, "approved");
  assert.match(seen.url, /project=Forge\+AI/);
  assert.equal(seen.options.method, "GET");
  assert.equal(seen.options.headers["X-Control-Plane-Token"], "a".repeat(64));
  assert.deepEqual(await fetchSharedMemories({
    baseUrl: "http://127.0.0.1:8765", token: "token", query: "offline",
    fetchImpl: async () => { throw new Error("offline"); }
  }), []);
});
