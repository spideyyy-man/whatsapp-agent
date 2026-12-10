import assert from "node:assert/strict";
import test from "node:test";

import { RateLimit, chatContactRows, chatRows, contactRows, findContacts, tokenMatches, validateText } from "./whatsapp-gateway.mjs";

test("chat ids + contacts: only people with a one-to-one chat, found by id, lid or phone", () => {
  const rows = chatContactRows({ success: true, data: ["919800000001@c.us", "142000000000001@lid", "120363000000000000@g.us", "919800000005@c.us"] },
    { success: true, data: [
      { id: "919800000001@c.us", name: "Amma" },
      { id: "919800000002@c.us", lid: "142000000000001@lid", pushname: "Ravi" },
      { id: "919800000007@c.us", name: "Someone without a chat" },
      { id: "919800000005@c.us", formattedName: "+91 98000 00005" }
    ] });
  assert.deepEqual(rows, [{ id: "919800000001@c.us", name: "Amma" }, { id: "142000000000001@lid", name: "Ravi" }]);
});

test("the owner's one-to-one chats, named as the chat list shows them", () => {
  const rows = chatRows({ success: true, data: [
    { id: "919800000001@c.us", contact: { name: "Amma" } },
    { id: "142000000000001@lid", name: "Ravi Kumar", contact: { pushname: "ravi" } },     // chat title wins over profile name
    { id: "919800000003@c.us", contact: { pushname: "Priya" } },                           // only a profile name: still a real chat
    { id: "120363000000000000@g.us", name: "Family", isGroup: true },                      // group: never
    { id: "120363000000000001@newsletter", name: "Some channel" },                         // channel: never
    { id: "919800000004@c.us", contact: { formattedName: "+91 98000 00004" } },            // number only: nothing to say
    { id: "919800000009@c.us", name: "Me", contact: { isMe: true } }
  ] });
  assert.deepEqual(rows.map((r) => r.name), ["Amma", "Ravi Kumar", "Priya"]);
});

const RAW = { success: true, response: [
  { id: { _serialized: "919800000001@c.us" }, name: "Amma", isMyContact: true },
  { id: "919800000002@c.us", name: "Ravi Kumar", isMyContact: true },
  { id: "919800000003@c.us", name: "Ravi Shankar", isMyContact: true },
  { id: "120363000000000000@g.us", name: "Family group" },          // group: never
  { id: "919800000009@c.us", name: "Me", isMe: true },               // self
  { id: "919800000004@c.us", pushname: "Stranger" },                 // not a saved contact
  { id: "919800000005@c.us", name: "+91 98000 00005", isMyContact: true }  // a bare number: no name to say
] };

test("only saved individual contacts with a name", () => {
  const rows = contactRows(RAW);
  assert.deepEqual(rows.map((r) => r.name), ["Amma", "Ravi Kumar", "Ravi Shankar"]);
});

test("matching: exact first, ambiguity visible", () => {
  const rows = contactRows(RAW);
  assert.equal(findContacts(rows, "amma")[0].id, "919800000001@c.us");
  assert.equal(findContacts(rows, "Ravi").length, 2);  // two Ravis: the caller must ask which
  assert.equal(findContacts(rows, "ravi kumar")[0].name, "Ravi Kumar");
  assert.equal(findContacts(rows, "family").length, 0);
  assert.equal(findContacts(rows, "").length, 0);
});

test("text, token and rate limits", () => {
  assert.equal(validateText("  hi  ").text, "hi");
  assert.ok(validateText("").error);
  assert.ok(validateText("x".repeat(2001)).error);
  assert.ok(tokenMatches("abc", "abc"));
  assert.ok(!tokenMatches("abc", "abd"));
  assert.ok(!tokenMatches("", ""));
  const rl = new RateLimit({ perWindow: 2, windowMs: 60_000, perDay: 3 });
  rl.record(0); rl.record(1);
  assert.ok(rl.check(2));            // 2 in the window
  assert.equal(rl.check(61_000), "");
  rl.record(61_001);
  assert.ok(rl.check(200_000));      // 3 today
});
