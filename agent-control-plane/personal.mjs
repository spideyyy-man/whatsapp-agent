// Buddy's personal-assistant helpers: the owner's time zone, quiet hours, reminders, phone notes and typo hints.
// No server state here, so each piece is tested on its own (personal.test.mjs).
import { writeFile } from "node:fs/promises";
import path from "node:path";

/** The one time zone for digests, quiet hours, reminders and reports. */
export const TIME_ZONE = process.env.BUDDY_TIME_ZONE || "Asia/Kolkata";

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const toMinutes = (hhmm) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
const pad = (n) => String(n).padStart(2, "0");

/** Local date (YYYY-MM-DD), minutes since local midnight, HH:mm and weekday in the owner's time zone. */
export function localClock(ms = Date.now(), timeZone = TIME_ZONE) {
  const d = new Date(ms);
  const date = new Intl.DateTimeFormat("en-CA", { timeZone }).format(d);
  const [h, m] = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d).split(":").map(Number);
  return { date, minutes: h * 60 + m, time: pad(h) + ":" + pad(m), weekday: new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(d) };
}

/** Start of the owner's current day, as a timestamp. */
export function localMidnight(ms = Date.now(), timeZone = TIME_ZONE) {
  return ms - localClock(ms, timeZone).minutes * 60_000 - (ms % 60_000);
}

/** "23:00-8:00" -> "23:00-08:00"; null when it is not two different HH:mm times. */
export function parseQuietHours(value) {
  const m = /^\s*(\d{1,2}:\d\d)\s*(?:-|to)\s*(\d{1,2}:\d\d)\s*$/i.exec(String(value || ""));
  if (!m || !HHMM.test(m[1]) || !HHMM.test(m[2])) return null;
  const [from, to] = [m[1], m[2]].map((t) => { const x = toMinutes(t); return pad(Math.floor(x / 60)) + ":" + pad(x % 60); });
  return from === to ? null : from + "-" + to;
}

/** True inside the "HH:mm-HH:mm" range in the owner's time zone; a range may cross midnight. */
export function inQuietHours(range, ms = Date.now(), timeZone = TIME_ZONE) {
  if (!parseQuietHours(range)) return false;
  const [from, to] = range.split("-").map(toMinutes);
  const now = localClock(ms, timeZone).minutes;
  return from < to ? now >= from && now < to : now >= from || now < to;
}

/**
 * "30m call mum", "1h30m ...", "2d ...", "17:30 ..." -> { at, text }, or null.
 * A clock time already past today means tomorrow. shortcut: ignores a daylight-saving change before the reminder
 * (the default zone has none); compute with zoned dates if another zone is used.
 */
export function parseReminder(input, ms = Date.now(), timeZone = TIME_ZONE) {
  const m = /^(\S+)\s+(\S[\s\S]*)$/.exec(String(input || "").trim());
  if (!m) return null;
  const [, when, rest] = m;
  const text = rest.trim().slice(0, 500);
  const rel = /^(?:(\d{1,2})d)?(?:(\d{1,3})h)?(?:(\d{1,4})m(?:in)?)?$/i.exec(when);
  if (rel && (rel[1] || rel[2] || rel[3])) {
    const minutes = Number(rel[1] || 0) * 1440 + Number(rel[2] || 0) * 60 + Number(rel[3] || 0);
    return minutes >= 1 && minutes <= 30 * 1440 ? { at: ms + minutes * 60_000, text } : null;
  }
  if (HHMM.test(when)) {
    let delta = toMinutes(when) - localClock(ms, timeZone).minutes;
    if (delta <= 0) delta += 1440;
    return { at: ms - (ms % 60_000) + delta * 60_000, text };
  }
  return null;
}

/** "in 25 min", "in 3 h 5 min", "in 2 days" */
export function inWords(msAhead) {
  const min = Math.max(1, Math.round(msAhead / 60_000));
  if (min < 60) return "in " + min + " min";
  if (min < 2880) return "in " + Math.floor(min / 60) + " h" + (min % 60 ? " " + (min % 60) + " min" : "");
  return "in " + Math.round(min / 1440) + " days";
}

/**
 * Saves a phone note as a new Markdown file in the notes Inbox. Never overwrites: a second note in the same minute
 * gets " 2". Fails when the Inbox folder does not exist, rather than creating folders in the vault.
 */
export async function writeNote(inboxDir, text, { ms = Date.now(), timeZone = TIME_ZONE, links = [] } = {}) {
  const body = String(text || "").trim().slice(0, 4000);
  if (!body) throw new Error("The note is empty.");
  const { date, time } = localClock(ms, timeZone);
  const title = body.split(/\r?\n/)[0].replace(/[#[\]|]/g, "").trim().slice(0, 80) || "WhatsApp note";
  const content = "# " + title + "\n\n" + body + "\n\n---\nCaptured from WhatsApp (buddy note), " + date + " " + time + "." +
    (links.length ? " Related: " + links.map((l) => "[[" + l + "]]").join(", ") : "") + "\n";
  const stamp = date + " " + time.replace(":", "");
  for (let n = 1; n <= 50; n++) {
    const file = path.join(inboxDir, "WhatsApp note " + stamp + (n > 1 ? " " + n : "") + ".md");
    try { await writeFile(file, content, { encoding: "utf8", flag: "wx" }); return file; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  throw new Error("Too many notes in one minute.");
}

const COMMANDS = ["help", "menu", "status", "agents", "active", "attention", "ack", "reporters", "sources", "hooks", "projects",
  "project", "history", "categories", "category", "proposals", "approve", "reject", "quiet", "digest", "ask", "find", "search",
  "note", "remind", "reminders", "today", "week", "more", "forget", "device", "run", "runs", "start", "allow", "deny", "stop",
  "changes", "continue", "clean", "confirm"];

function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

/** "activ" -> "active": a short message (up to three words) whose first word is a near miss of a command. */
export function suggestCommand(message) {
  const words = String(message || "").trim().toLowerCase().split(/\s+/);
  const first = (words[0] || "").replace(/[^\p{L}\p{N}]/gu, "");
  if (!first || words.length > 3 || COMMANDS.includes(first)) return null;
  let best = null;
  for (const command of COMMANDS) {
    const distance = editDistance(first, command);
    if (distance <= (command.length <= 4 ? 1 : 2) && (!best || distance < best.distance)) best = { command, distance };
  }
  return best?.command || null;
}
