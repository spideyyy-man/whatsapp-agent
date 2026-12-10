// Send-only WhatsApp gateway for JARVIS (the owner's local assistant). The OpenWA key never leaves this server; JARVIS
// gets a separate gateway token that can only (1) look up a contact by name and (2) send one text to one existing
// individual contact. JARVIS asks the owner before every send (its whatsapp_send tool is never pre-approvable); this
// side enforces what a token alone must never do: no groups, no unknown numbers, no reading chats, bounded length,
// rate limits, and a log of every attempt WITHOUT the message text.

import { randomBytes, timingSafeEqual } from "node:crypto";

export const MAX_TEXT = 2000;
export const LIMITS = { perWindow: 10, windowMs: 10 * 60_000, perDay: 60 };
const INDIVIDUAL = /^\d{5,20}@(c\.us|lid)$/;

export function newToken() {
  return randomBytes(32).toString("hex");
}

export function tokenMatches(expected, given) {
  const a = Buffer.from(String(expected || "")), b = Buffer.from(String(given || ""));
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

function norm(value) {
  return String(value ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** OpenWA getAllContacts result -> [{id, name}] for individual, named contacts (groups, self and unnamed left out). */
export function contactRows(result) {
  const list = Array.isArray(result) ? result : Array.isArray(result?.response) ? result.response :
    Array.isArray(result?.data) ? result.data : [];
  const out = new Map();
  for (const c of list) {
    const id = typeof c?.id === "string" ? c.id : c?.id?._serialized || "";
    const name = String(c?.name || c?.formattedName || c?.pushname || c?.verifiedName || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (!INDIVIDUAL.test(id) || c?.isMe || !name || /^\+?[\d\s-]+$/.test(name)) continue;
    if (!(c?.isMyContact || c?.name)) continue;  // saved contacts only, not every number seen in a group
    if (!out.has(id)) out.set(id, { id, name });
  }
  return [...out.values()];
}

/** OpenWA getAllChats result -> [{id, name}] for the owner's one-to-one chats, named as the chat list shows them.
 *  This is the list JARVIS may message: people the owner already talks to (OpenWA cannot open new chats anyway).
 *  Few contacts carry a saved address-book name in WhatsApp Web, and a self-chosen profile name alone is not enough to
 *  pick someone - anyone can call themselves "Amma" - so strangers seen only in groups are never candidates. */
export function chatRows(result) {
  const list = Array.isArray(result) ? result : Array.isArray(result?.data) ? result.data :
    Array.isArray(result?.response) ? result.response : [];
  const out = new Map();
  for (const chat of list) {
    const id = typeof chat?.id === "string" ? chat.id : chat?.id?._serialized || "";
    if (!INDIVIDUAL.test(id) || chat?.isGroup || chat?.contact?.isMe) continue;
    const c = chat?.contact || {};
    const name = String(c.name || chat?.name || chat?.formattedTitle || c.verifiedName || c.pushname || "")
      .replace(/\s+/g, " ").trim().slice(0, 80);
    if (!name || /^\+?[\d\s()-]+$/.test(name)) continue;  // a bare number gives nothing to say
    if (!out.has(id)) out.set(id, { id, name });
  }
  return [...out.values()];
}

function listOf(result) {
  return Array.isArray(result) ? result : Array.isArray(result?.data) ? result.data : Array.isArray(result?.response) ? result.response : [];
}

/** The owner's one-to-one chats, named from the contact list: getAllChatIds (fast; getAllChats carries every chat's
 *  messages and took over 5 minutes on this laptop) + getAllContacts. A chat may be keyed by its @lid while the
 *  contact is keyed by phone (@c.us), so contacts are found by id, lid or phoneNumber. Same rules as chatRows. */
export function chatContactRows(chatIdsResult, contactsResult) {
  const contacts = new Map();
  for (const c of listOf(contactsResult)) {
    for (const key of [typeof c?.id === "string" ? c.id : c?.id?._serialized, c?.lid, c?.phoneNumber]) {
      const k = typeof key === "string" ? key : key?._serialized;
      if (k) contacts.set(k, c);
    }
  }
  const out = new Map();
  for (const raw of listOf(chatIdsResult)) {
    const id = typeof raw === "string" ? raw : raw?._serialized || "";
    if (!INDIVIDUAL.test(id)) continue;
    const c = contacts.get(id);
    if (!c || c.isMe) continue;
    const name = String(c.name || c.verifiedName || c.pushname || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (!name || /^\+?[\d\s()-]+$/.test(name)) continue;
    if (!out.has(id)) out.set(id, { id, name });
  }
  return [...out.values()];
}

/** Best matches for a spoken name: exact > starts with > a whole word > contained. */
export function findContacts(rows, query, limit = 8) {
  const q = norm(query);
  if (!q) return [];
  const scored = [];
  for (const row of rows) {
    const n = norm(row.name);
    let score = 0;
    if (n === q) score = 4;
    else if (n.startsWith(q + " ") || n.startsWith(q)) score = 3;
    else if (n.split(" ").includes(q) || q.split(" ").every((w) => n.split(" ").includes(w))) score = 2;
    else if (n.includes(q)) score = 1;
    if (score) scored.push({ ...row, score });
  }
  return scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, limit);
}

export function validateText(text) {
  const value = String(text ?? "").replace(/\r\n/g, "\n").trim();
  if (!value) return { error: "The message is empty." };
  if (value.length > MAX_TEXT) return { error: "The message is longer than " + MAX_TEXT + " characters." };
  return { text: value };
}

export class RateLimit {
  constructor(limits = LIMITS) { this.limits = limits; this.sent = []; }
  check(now = Date.now()) {
    this.sent = this.sent.filter((t) => now - t < 24 * 3_600_000);
    if (this.sent.filter((t) => now - t < this.limits.windowMs).length >= this.limits.perWindow) return "Too many messages in the last 10 minutes.";
    if (this.sent.length >= this.limits.perDay) return "The daily limit for messages sent by JARVIS is reached.";
    return "";
  }
  record(now = Date.now()) { this.sent.push(now); }
}
