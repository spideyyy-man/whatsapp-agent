import test from "node:test";
import assert from "node:assert/strict";
import { healthPayload, normalizeAccountId, accountPayload } from "./compat.mjs";

test("health is ready only for an open connection", () => {
  assert.deepEqual(healthPayload("open"), { connected: true, session: { ready: true, state: "open" } });
  for (const state of ["connecting", "close", undefined]) {
    assert.equal(healthPayload(state).connected, false);
    assert.equal(healthPayload(state).session.ready, false);
  }
});

test("normalizes device-qualified account IDs", () => {
  assert.equal(normalizeAccountId("12345:7@s.whatsapp.net"), "12345@c.us");
  assert.equal(normalizeAccountId("12345@c.us"), "12345@c.us");
  assert.equal(normalizeAccountId("12345:2@lid"), "12345@lid");
});

test("rejects malformed and non-account identifiers", () => {
  for (const id of [null, undefined, {}, "123@g.us", "abc@c.us", "123@other"]) {
    assert.equal(normalizeAccountId(id), "");
  }
});

test("account payload fails closed without valid identity", () => {
  assert.equal(accountPayload(null), null);
  assert.deepEqual(accountPayload({ id: "12345:7@s.whatsapp.net" }), { id: "12345@c.us", result: "12345@c.us" });
});
