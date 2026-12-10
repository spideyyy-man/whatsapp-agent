// What Buddy knows about this PC for buddy device / buddy status: CPU, memory, disks, uptime and the apps using the
// most memory. Read-only: os counters, fs.statfs, tasklist and schtasks.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { statfs } from "node:fs/promises";
import os from "node:os";

const GB = 1024 ** 3;
export const size = (bytes) => { const g = bytes / GB; return (g < 10 ? g.toFixed(1) : String(Math.round(g))) + " GB"; };

function run(file, args) {
  return new Promise((resolve) => execFile(file, args, { timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    (error, stdout) => resolve(error ? "" : stdout)));
}

function cpuTimes() {
  return os.cpus().reduce((t, c) => ({ idle: t.idle + c.times.idle, all: t.all + Object.values(c.times).reduce((a, b) => a + b, 0) }), { idle: 0, all: 0 });
}

/** CPU use across all cores over a short sample, in percent. */
export async function cpuPercent(sampleMs = 500) {
  const a = cpuTimes();
  await new Promise((resolve) => setTimeout(resolve, sampleMs));
  const b = cpuTimes();
  return b.all > a.all ? Math.round(100 * (1 - (b.idle - a.idle) / (b.all - a.all))) : null;
}

/** Free and total space of drives C: to J:. */
export async function disks() {
  const rows = [];
  for (const letter of "CDEFGHIJ") {
    if (!existsSync(letter + ":\\")) continue;
    try {
      const s = await statfs(letter + ":\\");
      rows.push({ drive: letter + ":", free: s.bavail * s.bsize, total: s.blocks * s.bsize });
    } catch { /* not ready (an empty card reader) */ }
  }
  return rows;
}

/** `tasklist /fo csv /nh` -> apps by memory, largest first. Mem Usage looks like "123,456 K"; the separator depends on the locale. */
export function parseTasklist(csv) {
  const apps = new Map();
  for (const line of csv.split(/\r?\n/)) {
    const cells = line.match(/"([^"]*)"/g)?.map((cell) => cell.slice(1, -1));
    if (!cells || cells.length < 5) continue;
    const kb = Number(cells[4].replace(/\D/g, ""));
    if (!kb) continue;
    const name = cells[0].replace(/\.exe$/i, "");
    const app = apps.get(name) || { name, count: 0, bytes: 0 };
    app.count++;
    app.bytes += kb * 1024;
    apps.set(name, app);
  }
  return [...apps.values()].sort((a, b) => b.bytes - a.bytes);
}

// Windows' own processes: the owner cannot close them, so they are left out of "using the most memory"
const SYSTEM = new Set(["svchost", "System", "Registry", "smss", "csrss", "wininit", "services", "lsass", "dwm", "fontdrvhost", "MsMpEng", "System Idle Process"]);
export async function topApps(limit = 5) {
  return parseTasklist(await run("tasklist", ["/fo", "csv", "/nh"])).filter((a) => !SYSTEM.has(a.name)).slice(0, limit);
}

/** State of the scheduled task that runs the watchdog ("Running", "Ready", ...), or "" when it cannot be read. */
export async function taskState(name) {
  const cells = (await run("schtasks", ["/query", "/tn", name, "/fo", "csv", "/nh"])).match(/"([^"]*)"/g);
  return cells ? cells.at(-1).slice(1, -1) : "";
}

export async function deviceFacts({ apps = true } = {}) {
  const [cpu, drives, top] = await Promise.all([cpuPercent(), disks(), apps ? topApps() : []]);
  return { cpu, cores: os.cpus().length, memFree: os.freemem(), memTotal: os.totalmem(), uptime: os.uptime() * 1000, drives, apps: top };
}

export function uptimeText(ms) {
  const h = Math.floor(ms / 3_600_000);
  return h >= 24 ? Math.floor(h / 24) + " d " + (h % 24) + " h" : h + " h " + Math.floor((ms % 3_600_000) / 60_000) + " min";
}

/** What is short now: memory under 1 GB free, or a disk under 10 GB free. */
export function shortages(facts) {
  const out = [];
  if (facts.memFree < GB) out.push({ key: "memory", text: "Memory is low: " + size(facts.memFree) + " free of " + size(facts.memTotal) + "." });
  for (const d of facts.drives) {
    if (d.free < 10 * GB) out.push({ key: "disk " + d.drive, text: "Disk " + d.drive + " is almost full: " + size(d.free) + " free of " + size(d.total) + "." });
  }
  return out;
}

export function memoryLine(facts) {
  return "Memory " + size(facts.memFree) + " free of " + size(facts.memTotal);
}

export function disksLine(facts) {
  return facts.drives.map((d) => d.drive + " " + size(d.free) + " free").join(" · ");
}
