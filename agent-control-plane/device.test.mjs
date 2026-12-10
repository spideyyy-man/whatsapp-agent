import { test } from "node:test";
import assert from "node:assert/strict";
import { cpuPercent, disks, parseTasklist, shortages, size, uptimeText } from "./device.mjs";

const GB = 1024 ** 3;

test("tasklist rows are summed per app, largest first, in any locale", () => {
  const csv = [
    '"chrome.exe","100","Console","1","200,000 K"',
    '"chrome.exe","101","Console","1","300.000 K"',
    '"node.exe","200","Console","1","50 000 K"',
    '"System Idle Process","0","Services","0","8 K"',
    'not a row'
  ].join("\r\n");
  assert.deepEqual(parseTasklist(csv).map((a) => [a.name, a.count, a.bytes]),
    [["chrome", 2, 500_000 * 1024], ["node", 1, 50_000 * 1024], ["System Idle Process", 1, 8 * 1024]]);
});

test("sizes, uptime and shortages read plainly", () => {
  assert.equal(size(1.25 * GB), "1.3 GB");
  assert.equal(size(120.4 * GB), "120 GB");
  assert.equal(uptimeText(52 * 3_600_000), "2 d 4 h");
  assert.equal(uptimeText(90 * 60_000), "1 h 30 min");
  const facts = { memFree: 0.8 * GB, memTotal: 16 * GB, drives: [{ drive: "C:", free: 4 * GB, total: 237 * GB }, { drive: "D:", free: 300 * GB, total: 931 * GB }] };
  assert.deepEqual(shortages(facts).map((s) => s.key), ["memory", "disk C:"]);
  assert.match(shortages(facts)[1].text, /^Disk C: is almost full: 4\.0 GB free of 237 GB\.$/);
});

test("this PC's CPU and disks can be read", async () => {
  const cpu = await cpuPercent(100);
  assert.ok(cpu === null || (cpu >= 0 && cpu <= 100));
  const drives = await disks();
  assert.ok(drives.some((d) => d.drive === "C:" && d.total > d.free && d.free > 0));
});
