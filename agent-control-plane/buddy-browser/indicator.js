// Watches only whether ChatGPT shows its stop control, and since when. Reads no text; pings the extension with
// {type: 'indicator'} when the state changes. The worker reads the state with globalThis.__buddy.read().
(() => {
  globalThis.__buddy?.stop();  // a copy from an earlier injection or an extension reload: this one replaces it
  const OFF_DELAY = 1500;      // the control can blink between thinking, tool use and answering: still one generation
  // Current composer: one submit button whose aria-label switches to its data-stop-label (in any UI language).
  // Older layouts: a separate stop button. English labels are the last resort.
  const STOP = '[data-stop-generating],[data-testid="stop-button"],button[aria-label="Stop generating"],button[aria-label="Stop streaming"]';
  const shown = (el) => !el.hidden && el.getClientRects().length > 0;
  function stopShown() {
    for (const b of document.querySelectorAll('button[data-composer-submit]')) {
      if (b.dataset.stopLabel && b.getAttribute('aria-label') === b.dataset.stopLabel && shown(b)) return true;
    }
    for (const el of document.querySelectorAll(STOP)) if (shown(el)) return true;
    return false;
  }

  let generating = false, since = 0, offTimer = 0, pending = 0;
  function ping() {
    try { chrome.runtime.sendMessage({ type: 'indicator' }).catch(() => {}); }
    catch { stop(); }  // the extension was reloaded or removed
  }
  function check() {
    clearTimeout(pending); pending = 0;
    if (stopShown()) {
      clearTimeout(offTimer); offTimer = 0;
      if (!generating) { generating = true; since = Date.now(); ping(); }
    } else if (generating && !offTimer) {
      offTimer = setTimeout(() => { offTimer = 0; if (!stopShown()) { generating = false; since = 0; ping(); } }, OFF_DELAY);
    }
  }
  const observer = new MutationObserver(() => { if (!pending) pending = setTimeout(check, 250); });
  observer.observe(document.documentElement, {
    subtree: true, childList: true, attributes: true,
    attributeFilter: ['aria-label', 'hidden', 'class', 'disabled', 'data-stop-generating', 'data-testid']
  });
  function stop() {
    observer.disconnect(); clearTimeout(pending); clearTimeout(offTimer);
    if (globalThis.__buddy === api) delete globalThis.__buddy;
  }
  const api = {
    stop,
    read() {  // null from a copy whose extension was reloaded, so the worker injects a fresh one
      if (!chrome.runtime?.id) { stop(); return null; }
      check();
      return { generating, since };
    }
  };
  globalThis.__buddy = api;
  check();
})();
