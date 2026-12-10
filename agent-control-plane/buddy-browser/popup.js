const ORIGINS = ['https://chatgpt.com/*', 'http://127.0.0.1:8790/*'];
const DASHBOARD = 'http://127.0.0.1:8790/?view=agents';
const $ = (id) => document.getElementById(id);
const PILL = {
  connected: ['Connected', 'ok'], connecting: ['Connecting', 'off'], unreachable: ['Buddy offline', 'warn'],
  error: ['Buddy error', 'warn'], rejected: ['Code rejected', 'bad'], 'no-permission': ['Access off', 'warn'], unpaired: ['Not connected', 'off']
};
const ALERT = {
  unreachable: "Buddy isn't answering on this PC, so nothing is being reported. The extension keeps retrying; start Buddy and it reconnects by itself.",
  error: 'Buddy answered with an error. The extension keeps retrying.',
  'no-permission': 'Site access was turned off, so this browser reports nothing.'
};
let local = {}, tabs = [];

async function load() {
  local = await chrome.storage.local.get(['token', 'status', 'statusAt', 'lastOk', 'label']);
  tabs = (await chrome.storage.session.get('tabs')).tabs || [];
  render();
}

function clock(ms) {  // 0:42, 12:05, 1 h 20 min
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 3600 ? Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') : Math.floor(s / 3600) + ' h ' + Math.floor(s / 60) % 60 + ' min';
}
function ago(t) {
  if (!t) return 'never';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 5 ? 'just now' : s < 60 ? s + ' s ago' : s < 3600 ? Math.floor(s / 60) + ' min ago' : Math.floor(s / 3600) + ' h ago';
}

function render() {
  const paired = Boolean(local.token);
  const status = !paired ? 'unpaired' : PILL[local.status] ? local.status : 'connecting';
  const [pillText, pillClass] = PILL[status];
  $('pill').textContent = pillText;
  $('pill').className = 'pill ' + pillClass;
  $('pair').hidden = paired && status !== 'rejected';
  $('live').hidden = !$('pair').hidden;
  $('pairAlert').hidden = status !== 'rejected';
  $('pairTitle').textContent = status === 'rejected' ? 'Pair again' : 'Connect this browser';
  if (!$('live').hidden) renderLive(status);
}

function renderLive(status) {
  const generating = tabs.filter((t) => t.state === 'generation-indicator');
  const unknown = tabs.filter((t) => t.state === 'unknown').length;
  $('sumDot').className = 'dot' + (generating.length ? ' on' : '');
  $('summary').textContent = status === 'connecting' ? 'Connecting to Buddy'
    : !tabs.length ? 'No ChatGPT tab open'
    : generating.length ? (generating.length === 1 && tabs.length === 1 ? 'ChatGPT is generating' : generating.length + ' of ' + tabs.length + ' tabs generating')
    : 'ChatGPT is idle' + (tabs.length > 1 ? ' in ' + tabs.length + ' tabs' : '');
  $('meta').textContent = (status === 'connected' ? 'Reported to Buddy ' + ago(local.lastOk) : 'Last reached Buddy ' + ago(local.lastOk))
    + (unknown ? ' · ' + unknown + ' tab' + (unknown > 1 ? 's' : '') + ' not readable' : '');

  const alertText = ALERT[status];
  $('alert').hidden = !alertText;
  $('alertText').textContent = alertText || '';
  $('alertAction').hidden = status !== 'no-permission';
  $('alertAction').textContent = 'Allow access';

  const list = $('tabs');
  list.replaceChildren(...[...tabs].sort((a, b) => rank(a) - rank(b)).map(row));
  $('empty').hidden = tabs.length > 0;
  if (document.activeElement !== $('profile')) $('profile').value = local.label || '';
}
const rank = (t) => (t.state === 'generation-indicator' ? 0 : t.state === 'idle' ? 1 : 2);

function row(t) {
  const li = document.createElement('li');
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'tab';
  const on = t.state === 'generation-indicator';
  const dot = document.createElement('span');
  dot.className = 'dot' + (on ? ' on' : t.state === 'unknown' ? ' unknown' : '');
  const title = document.createElement('span');
  title.className = 't';
  title.textContent = t.title || 'ChatGPT';
  const state = document.createElement('span');
  state.className = 's' + (on ? ' on' : '');
  state.textContent = on ? 'Generating' + (t.since ? ' · ' + clock(Date.now() - t.since) : '') : t.state === 'idle' ? 'Idle' : 'Not readable';
  if (t.state === 'unknown') b.title = 'Loading, asleep or an error page; Buddy counts it as open but not generating.';
  b.setAttribute('aria-label', (t.title || 'ChatGPT') + ', ' + state.textContent + '. Switch to this tab.');
  b.addEventListener('click', async () => {
    await chrome.tabs.update(t.tabId, { active: true }).catch(() => {});
    await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
    window.close();
  });
  b.append(dot, title, state);
  li.append(b);
  return li;
}

const report = () => chrome.runtime.sendMessage('report').catch(() => {});

$('pair').addEventListener('submit', async (e) => {
  e.preventDefault();
  const token = $('token').value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(token)) { $('pairError').textContent = 'Paste the whole 64-character code from the Buddy dashboard.'; return; }
  // the permission prompt must open straight from this click, before anything else is awaited
  if (!(await chrome.permissions.request({ origins: ORIGINS }))) { $('pairError').textContent = 'Site access was declined. Nothing is reported without it.'; return; }
  $('pairError').textContent = '';
  const { instance } = await chrome.storage.local.get('instance');
  await chrome.storage.local.set({ token, label: $('label').value.trim().slice(0, 40), instance: instance || crypto.randomUUID(), status: 'connecting' });
  $('token').value = '';
  await report();
});

$('openDash').addEventListener('click', () => chrome.tabs.create({ url: DASHBOARD }));
$('refresh').addEventListener('click', report);
$('alertAction').addEventListener('click', () => {
  chrome.permissions.request({ origins: ORIGINS }).then((ok) => ok && report());  // must open straight from the click
});

let savedTimer = 0;
$('profile').addEventListener('change', async () => {
  await chrome.storage.local.set({ label: $('profile').value.trim().slice(0, 40) });
  $('saved').textContent = 'Saved';
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { $('saved').textContent = ''; }, 1500);
  report();
});

$('disconnect').addEventListener('click', async () => {
  const { token, instance } = await chrome.storage.local.get(['token', 'instance']);
  // Stop reporting first and let a report already on its way finish; otherwise it could re-add this browser
  // after Buddy has dropped it.
  await chrome.storage.local.remove('token');
  await report();
  if (token && instance) {
    await fetch('http://127.0.0.1:8790/api/browser/disconnect', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ instance }),
      signal: AbortSignal.timeout(3000)
    }).catch(() => {});
  }
  await chrome.storage.local.remove(['token', 'status', 'lastOk', 'tabs', 'generating']);
  await chrome.storage.session.remove('tabs');
  await chrome.permissions.remove({ origins: ORIGINS });  // fully opt out: the extension can no longer see ChatGPT tabs
  await report();
});

chrome.storage.onChanged.addListener(load);
setInterval(() => { if (!$('live').hidden) renderLive(PILL[local.status] ? local.status : 'connecting'); }, 1000);
load();
report();  // fresh numbers as soon as the popup opens
