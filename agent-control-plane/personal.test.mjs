import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inQuietHours, inWords, localClock, localMidnight, parseQuietHours, parseReminder, suggestCommand, writeNote } from "./personal.mjs";

const TZ = "Asia/Kolkata";  // UTC+5:30, no daylight saving
const NOW = Date.parse("2026-11-28T10:00:00Z");  // 15:30 local

test("local clock and midnight in the owner's zone", () => {
  assert.deepEqual(localClock(NOW, TZ), { date: "2026-11-28", minutes: 930, time: "15:30", weekday: "Sat" });
  assert.equal(localMidnight(NOW + 12_345, TZ), Date.parse("2026-11-27T18:30:00Z"));
});

test("quiet hours: parsing, and ranges that cross midnight", () => {
  assert.equal(parseQuietHours("23:00-8:00"), "23:00-08:00");
  assert.equal(parseQuietHours("22:30 to 07:15"), "22:30-07:15");
  assert.equal(parseQuietHours("10:00-10:00"), null);
  assert.equal(parseQuietHours("25:00-01:00"), null);
  assert.equal(inQuietHours("23:00-08:00", Date.parse("2026-11-28T20:00:00Z"), TZ), true);  // 01:30 local
  assert.equal(inQuietHours("23:00-08:00", NOW, TZ), false);
  assert.equal(inQuietHours("13:00-16:00", NOW, TZ), true);
  assert.equal(inQuietHours(undefined, NOW, TZ), false);
});

test("reminders: relative times, clock times and bad input", () => {
  assert.deepEqual(parseReminder("30m call mum", NOW, TZ), { at: NOW + 30 * 60_000, text: "call mum" });
  assert.equal(parseReminder("1h30m stretch", NOW, TZ).at, NOW + 90 * 60_000);
  assert.equal(parseReminder("2d renew", NOW, TZ).at, NOW + 2 * 86_400_000);
  assert.equal(parseReminder("16:00 standup", NOW, TZ).at, Date.parse("2026-11-28T10:30:00Z"));
  assert.equal(parseReminder("15:00 standup", NOW, TZ).at, Date.parse("2026-11-29T09:30:00Z"));  // already past: tomorrow
  assert.equal(parseReminder("10 standup", NOW, TZ), null);
  assert.equal(parseReminder("30m", NOW, TZ), null);
  assert.equal(parseReminder("0m now", NOW, TZ), null);
  assert.equal(parseReminder("31d too far", NOW, TZ), null);
  assert.equal(inWords(25 * 60_000), "in 25 min");
  assert.equal(inWords(185 * 60_000), "in 3 h 5 min");
});

test("notes are new files that never overwrite", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "buddy-notes-"));
  try {
    const a = await writeNote(dir, "Idea: grouped alerts\nmore text", { ms: NOW, timeZone: TZ, links: ["agent-control-plane"] });
    const b = await writeNote(dir, "second", { ms: NOW, timeZone: TZ });
    assert.equal(path.basename(a), "WhatsApp note 2026-11-28 1530.md");
    assert.equal(path.basename(b), "WhatsApp note 2026-11-28 1530 2.md");
    const text = await readFile(a, "utf8");
    assert.match(text, /^# Idea: grouped alerts\n\nIdea: grouped alerts\nmore text\n/);
    assert.match(text, /Related: \[\[agent-control-plane\]\]/);
    assert.equal((await readdir(dir)).length, 2);
    await assert.rejects(writeNote(dir, "   "), /empty/);
    await assert.rejects(writeNote(path.join(dir, "missing"), "x"), { code: "ENOENT" });  // no folders are created
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("typo hints only for short near misses", () => {
  assert.equal(suggestCommand("activ"), "active");
  assert.equal(suggestCommand("stats"), "status");
  assert.equal(suggestCommand("remnd 5m tea"), "remind");
  assert.equal(suggestCommand("active"), null);
  assert.equal(suggestCommand("hello there"), null);
  assert.equal(suggestCommand("hey"), null);
  assert.equal(suggestCommand("what is my busiest project this week"), null);
});
