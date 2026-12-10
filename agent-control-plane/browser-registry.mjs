// Browser generation indicators from the opt-in Buddy browser extension. One row per browser profile (the extension's
// own random instance id) holding only tab ids, whether ChatGPT's stop control shows and since when: no URLs, titles or text.
import { text } from "./activity.mjs";
import { tokenMatches } from "./whatsapp-gateway.mjs";

export const REPORT_TTL_MS = 65_000;   // two missed 30 s reports -> disconnected; its tabs leave the current view
export const FORGET_MS = 30 * 60_000;  // a disconnected profile stays listed (as disconnected) in `buddy reporters` this long
const STATES = new Set(["generation-indicator", "idle", "unknown"]);  // unknown: the tab could not be read (loading, asleep)
const MAX_GENERATION_MS = 24 * 3_600_000;

export class BrowserRegistry {
  constructor({ ttl = REPORT_TTL_MS, forget = FORGET_MS, max = 32, clock = Date.now } = {}) {
    Object.assign(this, { ttl, forget, max, clock });
    this.rows = new Map();
  }

  update(instance, { browser, profile, tabs } = {}) {
    if (typeof instance !== "string" || !/^[a-f0-9-]{36}$/i.test(instance) || !Array.isArray(tabs) || tabs.length > 100) throw new Error("Invalid report");
    const now = this.clock();
    const byTab = new Map();  // a tab listed twice is one tab; its last entry wins
    for (const t of tabs) {
      if (!Number.isSafeInteger(t?.tabId) || t.tabId < 0 || !STATES.has(t.state)) throw new Error("Invalid tab");
      const tab = { tabId: t.tabId, state: t.state };
      // when the current generation started; dropped if missing, ahead of this clock by over a minute, or a day old
      if (t.state === "generation-indicator" && Number.isFinite(t.since) && t.since <= now + 60_000 && now - t.since < MAX_GENERATION_MS) tab.since = Math.min(t.since, now);
      byTab.set(t.tabId, tab);
    }
    this.prune();
    // Answers that just ended: a tab with a known start that now shows idle (not one that closed or became unreadable).
    const before = this.rows.get(instance);
    const finished = before && this.isConnected(before) ? before.tabs
      .filter((t) => t.state === "generation-indicator" && t.since && byTab.get(t.tabId)?.state === "idle")
      .map((t) => ({ tabId: t.tabId, ms: now - t.since })) : [];
    if (!this.rows.has(instance) && this.rows.size >= this.max) {
      const oldest = [...this.rows].filter(([, r]) => !this.isConnected(r)).sort((a, b) => a[1].at - b[1].at)[0];
      if (!oldest) throw new Error("Registry full");
      this.rows.delete(oldest[0]);
    }
    this.rows.set(instance, { at: now, browser: text(browser, 30) || "Browser", profile: text(profile, 40), tabs: [...byTab.values()] });
    return finished;
  }

  remove(instance) { return this.rows.delete(instance); }

  isConnected(row) { return this.clock() - row.at < this.ttl; }

  prune() {
    const now = this.clock();
    for (const [id, row] of this.rows) if (now - row.at >= this.forget) this.rows.delete(id);
  }

  snapshot() {
    this.prune();
    const instances = [...this.rows].map(([id, row]) => {
      const connected = this.isConnected(row);
      const live = connected ? row.tabs : [];
      const starts = live.filter((t) => t.since).map((t) => t.since);
      return {
        id: id.slice(0, 8), browser: row.browser, profile: row.profile, connected, lastReport: new Date(row.at).toISOString(),
        tabs: live.length,
        generating: live.filter((t) => t.state === "generation-indicator").length,
        generatingSince: starts.length ? new Date(Math.min(...starts)).toISOString() : null,
        unreadable: live.filter((t) => t.state === "unknown").length
      };
    }).sort((a, b) => Number(b.connected) - Number(a.connected) || b.lastReport.localeCompare(a.lastReport));
    const sum = (key) => instances.reduce((n, i) => n + i[key], 0);
    return { instances, connected: instances.filter((i) => i.connected).length, tabs: sum("tabs"), generating: sum("generating") };
  }
}

/** An extension request needs the reporter token; any web-page origin (http, https, file, "null") is refused. */
export function reporterAllowed(headers, token) {
  const origin = String(headers.origin || "");
  if (origin && !/^([a-z]+-)?extension:\/\/[a-z0-9]+$/i.test(origin)) return false;
  const auth = String(headers.authorization || "");
  return auth.startsWith("Bearer ") && tokenMatches(token, auth.slice(7));
}
