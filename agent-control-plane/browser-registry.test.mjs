import test from "node:test";
import assert from "node:assert/strict";
import { BrowserRegistry, reporterAllowed } from "./browser-registry.mjs";

const A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

test("deduplication, replacement, profiles side by side, validation", () => {
  let now = 0;
  const r = new BrowserRegistry({ clock: () => now });
  r.update(A, { browser: "Chrome", profile: "Work", tabs: [{ tabId: 1, state: "unknown" }, { tabId: 1, state: "generation-indicator" }] });
  r.update(B, { browser: "Edge", tabs: [{ tabId: 1, state: "generation-indicator" }, { tabId: 2, state: "unknown" }] });
  let s = r.snapshot();
  assert.equal(s.connected, 2);
  assert.equal(s.tabs, 3);         // tab 1 of A counted once; tab ids are per profile, so B's tab 1 is separate
  assert.equal(s.generating, 2);
  assert.deepEqual(s.instances.map((i) => i.browser).sort(), ["Chrome", "Edge"]);
  assert.throws(() => r.update(A, { tabs: [{ tabId: 2, state: "active" }] }));
  assert.throws(() => r.update("not-an-id", { tabs: [] }));
  assert.throws(() => r.update(A, { tabs: "x" }));
  r.update(A, { browser: "Chrome", profile: "Work", tabs: [] });  // all ChatGPT tabs closed
  assert.equal(r.snapshot().generating, 1);
  assert.ok(r.remove(B));
  assert.equal(r.snapshot().instances.length, 1);
});

test("missed reports disconnect, then the profile is forgotten", () => {
  let now = 0;
  const r = new BrowserRegistry({ clock: () => now });
  r.update(A, { browser: "Chrome", tabs: [{ tabId: 5, state: "generation-indicator" }] });
  now = 64_000;
  assert.equal(r.snapshot().generating, 1);
  now = 65_000;                                   // browser closed: no report for 65 s
  const s = r.snapshot();
  assert.equal(s.connected, 0);
  assert.equal(s.generating, 0);
  assert.equal(s.instances[0].connected, false);  // still listed for `buddy reporters`
  now = 30 * 60_000;
  assert.equal(r.snapshot().instances.length, 0);
  r.update(A, { browser: "Chrome", tabs: [] });    // reconnects after a restart with no stale state
  assert.equal(r.snapshot().connected, 1);
});

test("a full registry makes room only by dropping a disconnected profile", () => {
  let now = 0;
  const r = new BrowserRegistry({ clock: () => now, max: 1 });
  r.update(A, { tabs: [] });
  assert.throws(() => r.update(B, { tabs: [] }), /full/);
  now = 70_000;
  r.update(B, { tabs: [] });
  assert.equal(r.snapshot().instances.length, 1);
});

test("reporter auth: token required, web pages refused", () => {
  const token = "a".repeat(64);
  const ok = { authorization: "Bearer " + token };
  assert.equal(reporterAllowed(ok, token), true);
  assert.equal(reporterAllowed({ ...ok, origin: "chrome-extension://abcdefghijklmnop" }, token), true);
  assert.equal(reporterAllowed({ ...ok, origin: "extension://abcdefghijklmnop" }, token), true);
  assert.equal(reporterAllowed({ ...ok, origin: "https://chatgpt.com" }, token), false);
  assert.equal(reporterAllowed({ ...ok, origin: "http://127.0.0.1:8790" }, token), false);
  assert.equal(reporterAllowed({ ...ok, origin: "null" }, token), false);
  assert.equal(reporterAllowed({ authorization: "Bearer " + "b".repeat(64) }, token), false);
  assert.equal(reporterAllowed({}, token), false);
  assert.equal(reporterAllowed(ok, ""), false);
});

test("idle and unreadable tabs; generation start times are checked", () => {
  let now = 10 * 3_600_000;
  const r = new BrowserRegistry({ clock: () => now });
  r.update(A, { browser: "Chrome", tabs: [
    { tabId: 1, state: "generation-indicator", since: now - 90_000 },
    { tabId: 2, state: "generation-indicator", since: now - 30_000 },
    { tabId: 3, state: "generation-indicator", since: now + 3_600_000 },  // ahead of this clock: dropped
    { tabId: 4, state: "idle", since: now - 5_000 },                     // not generating: no start time
    { tabId: 5, state: "unknown" }
  ] });
  let i = r.snapshot().instances[0];
  assert.equal(i.generating, 3);
  assert.equal(i.tabs, 5);
  assert.equal(i.unreadable, 1);
  assert.equal(i.generatingSince, new Date(now - 90_000).toISOString());  // the earliest of the valid ones
  r.update(A, { browser: "Chrome", tabs: [{ tabId: 1, state: "generation-indicator", since: now - 25 * 3_600_000 }, { tabId: 2, state: "generation-indicator", since: "x" }] });
  i = r.snapshot().instances[0];
  assert.equal(i.generating, 2);
  assert.equal(i.generatingSince, null);   // a day old or not a number
  now += 65_000;
  i = r.snapshot().instances[0];
  assert.deepEqual([i.tabs, i.generating, i.unreadable, i.generatingSince], [0, 0, 0, null]);  // disconnected: nothing live
});

test("a finished answer is reported once, with how long it ran", () => {
  let now = 10 * 3_600_000;
  const r = new BrowserRegistry({ clock: () => now });
  assert.deepEqual(r.update(A, { tabs: [{ tabId: 1, state: "generation-indicator", since: now - 60_000 }, { tabId: 2, state: "generation-indicator", since: now }, { tabId: 3, state: "generation-indicator", since: now }] }), []);
  now += 30_000;
  // tab 1 finished; tab 2 became unreadable and tab 3 closed, so neither counts as finished
  assert.deepEqual(r.update(A, { tabs: [{ tabId: 1, state: "idle" }, { tabId: 2, state: "unknown" }] }), [{ tabId: 1, ms: 90_000 }]);
  assert.deepEqual(r.update(A, { tabs: [{ tabId: 1, state: "idle" }] }), []);
  // after a gap long enough to disconnect, an idle tab is not news
  r.update(A, { tabs: [{ tabId: 1, state: "generation-indicator", since: now }] });
  now += 10 * 60_000;
  assert.deepEqual(r.update(A, { tabs: [{ tabId: 1, state: "idle" }] }), []);
});
