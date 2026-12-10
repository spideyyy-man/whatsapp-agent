// Reports, per ChatGPT tab, only a tab id, whether ChatGPT's stop control is showing and since when. Tab titles stay in
// this browser's memory for the popup and are never sent. Runs only after the user grants both optional host permissions
// in the popup; reports go to Buddy on 127.0.0.1 only.
const CHAT = 'https://chatgpt.com/*';
const BUDDY = 'http://127.0.0.1:8790';
const GREEN = '#2e7d55';
const BADGE = { unreachable: ['!', '#b7791f'], error: ['!', '#b7791f'], rejected: ['!', '#c0392b'] };
const TITLE = {
  connected: 'Connected', unreachable: 'Buddy is not reachable; retrying', error: 'Buddy answered with an error; retrying',
  rejected: 'Pairing code rejected; pair again', unpaired: 'Not connected', 'no-permission': 'Site access is off'
};

async function allowed() { return chrome.permissions.contains({ origins: [CHAT, BUDDY + '/*'] }); }

function browserName() {
  const brand = (navigator.userAgentData?.brands || []).map((b) => b.brand).find((b) => !/not.?a.?brand|chromium/i.test(b));
  return (brand || 'Chromium').replace(/^(Google|Microsoft) /, '');
}

// Reads the state indicator.js keeps in the tab; injects it first where it is missing or left over from a reload.
async function readTab(tab) {
  const unknown = { tabId: tab.id, state: 'unknown' };
  if (tab.discarded) return unknown;  // asleep: Chrome unloaded it to save memory
  const target = { tabId: tab.id };
  const read = async () => (await chrome.scripting.executeScript({ target, injectImmediately: true, func: () => globalThis.__buddy?.read() ?? null }))[0]?.result;
  try {
    let s = await read();
    if (!s) { await chrome.scripting.executeScript({ target, injectImmediately: true, files: ['indicator.js'] }); s = await read(); }
    if (!s) return unknown;
    return s.generating ? { tabId: tab.id, state: 'generation-indicator', since: s.since } : { tabId: tab.id, state: 'idle' };
  } catch { return unknown; }  // still loading, or an error page
}

async function setStatus(status, extra = {}) {
  await chrome.storage.local.set({ status, statusAt: Date.now(), ...extra });
  const n = extra.generating || 0;
  const [text, color] = status === 'connected' ? [n ? String(n) : '', GREEN] : BADGE[status] || ['', '#5f6b65'];
  await chrome.action.setBadgeBackgroundColor({ color });
  await chrome.action.setBadgeTextColor?.({ color: '#ffffff' });
  await chrome.action.setBadgeText({ text });
  await chrome.action.setTitle({ title: 'Buddy: ' + TITLE[status] + (status === 'connected' ? ' · ' + (n ? n + ' ChatGPT tab(s) generating' : 'no ChatGPT tab generating') : '') });
}

let failures = 0, retry = 0;
async function report() {
  const { token, label, instance } = await chrome.storage.local.get(['token', 'label', 'instance']);
  if (!token || !instance) return setStatus('unpaired');
  if (!(await allowed())) return setStatus('no-permission');
  const tabs = await chrome.tabs.query({ url: CHAT });
  const states = await Promise.all(tabs.map(readTab));
  await chrome.storage.session.set({ tabs: states.map((s, i) => ({ ...s, title: tabs[i].title || 'ChatGPT', windowId: tabs[i].windowId })) });
  const generating = states.filter((s) => s.state === 'generation-indicator').length;
  let status;
  try {
    const r = await fetch(BUDDY + '/api/browser/report', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ instance, browser: browserName(), profile: label || '', tabs: states }), signal: AbortSignal.timeout(5000)
    });
    status = r.ok ? 'connected' : r.status === 403 ? 'rejected' : 'error';
  } catch { status = 'unreachable'; }
  clearTimeout(retry);
  failures = status === 'connected' ? 0 : failures + 1;
  // A Buddy restart takes seconds: retry soon a few times; after that the 30 s alarm keeps trying.
  if ((status === 'unreachable' || status === 'error') && failures <= 3) retry = setTimeout(kick, 5000);
  await setStatus(status, { tabs: states.length, generating, ...(status === 'connected' && { lastOk: Date.now() }) });
}

// One report at a time; a request that arrives meanwhile runs once more afterwards.
let running = null, again = false;
function kick() {
  if (running) { again = true; return running; }
  running = report().catch(() => {}).finally(() => { running = null; if (again) { again = false; kick(); } });
  return running;
}

// New page loads get indicator.js from this registration; tabs already open get it from readTab.
async function syncIndicator() {
  const has = (await chrome.scripting.getRegisteredContentScripts({ ids: ['buddy-indicator'] })).length > 0;
  const ok = await allowed();
  if (ok && !has) await chrome.scripting.registerContentScripts([{ id: 'buddy-indicator', matches: [CHAT], js: ['indicator.js'], runAt: 'document_idle' }]);
  if (!ok && has) await chrome.scripting.unregisterContentScripts({ ids: ['buddy-indicator'] });
}

async function ensureAlarm() { if (!(await chrome.alarms.get('buddy-report'))) await chrome.alarms.create('buddy-report', { periodInMinutes: 0.5 }); }

function start() { ensureAlarm(); syncIndicator().catch(() => {}); kick(); }
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'buddy-report') kick(); });
chrome.runtime.onStartup.addListener(start);
chrome.runtime.onInstalled.addListener(() => { chrome.alarms.clear('buddy-scan'); start(); });  // buddy-scan: v0.2 alarm
chrome.permissions.onAdded.addListener(() => { syncIndicator().catch(() => {}); kick(); });
chrome.permissions.onRemoved.addListener(() => { syncIndicator().catch(() => {}); chrome.storage.session.remove('tabs'); kick(); });
chrome.tabs.onRemoved.addListener(() => kick());
chrome.tabs.onUpdated.addListener((id, info, tab) => { if (info.status === 'complete' && tab.url?.startsWith('https://chatgpt.com/')) kick(); });
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type === 'indicator' && sender.id === chrome.runtime.id) kick();
  if (msg === 'report') { kick().then(() => reply(true)); return true; }
});
ensureAlarm();
