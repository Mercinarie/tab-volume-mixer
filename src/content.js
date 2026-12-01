// Tab Volume Mixer: isolated-world bridge.
//
// Relays the tab's volume level from the service worker to the page-world
// engine (inject.js) and reports back when the frame has media.
(() => {
  'use strict';

  const TO_PAGE = '__tvm_to_page';
  const TO_EXT = '__tvm_to_ext';

  // A previous copy may still be here after the extension was reloaded;
  // its connection to the extension is dead, so shut it down.
  if (typeof globalThis.__tvmDispose === 'function') {
    try { globalThis.__tvmDispose(); } catch (_) { /* ignore */ }
  }

  let alive = true;
  let level = null;

  function send(msg) {
    if (!alive) return Promise.resolve(undefined);
    try {
      return chrome.runtime.sendMessage(msg).catch(() => undefined);
    } catch (_) {
      dispose(); // "Extension context invalidated"
      return Promise.resolve(undefined);
    }
  }

  function toPage(l) {
    document.dispatchEvent(new CustomEvent(TO_PAGE, {
      detail: JSON.stringify({ type: 'level', level: l }),
    }));
  }

  function onPage(e) {
    let msg;
    try { msg = JSON.parse(e.detail); } catch (_) { return; }
    if (!msg) return;
    if (msg.type === 'ready') {
      if (level !== null) toPage(level);
    } else if (msg.type === 'media') {
      send({ type: 'media', limited: !!msg.limited });
    }
  }

  function onMessage(msg) {
    if (msg && msg.type === 'level' && typeof msg.level === 'number') {
      level = msg.level;
      toPage(level);
    }
  }

  function dispose() {
    alive = false;
    document.removeEventListener(TO_EXT, onPage);
    try { chrome.runtime.onMessage.removeListener(onMessage); } catch (_) { /* ignore */ }
  }

  document.addEventListener(TO_EXT, onPage);
  chrome.runtime.onMessage.addListener(onMessage);
  globalThis.__tvmDispose = dispose;

  send({ type: 'hello' }).then((res) => {
    if (res && typeof res.level === 'number' && level === null) {
      level = res.level;
      toPage(level);
    }
  });
})();
