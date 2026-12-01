// Tab Volume Mixer: popup.
'use strict';

const $ = (sel) => document.querySelector(sel);
const listEl = $('#list');
const emptyEl = $('#empty');
const errorEl = $('#error');
const tpl = $('#row-tpl');
const optBoost = $('#opt-boost');
const optSites = $('#opt-sites');

const ICON_ON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M2 6h2.5L8 3v10L4.5 10H2z"/><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" d="M10.5 5.5a3.5 3.5 0 0 1 0 5M12.5 3.5a6.5 6.5 0 0 1 0 9"/></svg>';
const ICON_OFF = '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M2 6h2.5L8 3v10L4.5 10H2z"/><path fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" d="M10.5 6l4 4M14.5 6l-4 4"/></svg>';

let state = { settings: { boost: true, rememberSites: false }, tabs: [], maxBoost: 300 };
let currentTabId = null;
const rows = new Map(); // tabId -> row

function send(msg) {
  return chrome.runtime.sendMessage(msg).then((res) => {
    if (res && res.ok === false && res.error) showError(res.error);
    return res;
  }).catch((e) => { showError(String(e.message || e)); });
}

function showError(text) {
  errorEl.textContent = text;
  errorEl.hidden = false;
  clearTimeout(showError.t);
  showError.t = setTimeout(() => { errorEl.hidden = true; }, 6000);
}

// Favicons come from the browser's local cache (the "favicon" permission),
// so the popup never fetches anything from the network.
function faviconUrl(pageUrl) {
  const u = new URL(chrome.runtime.getURL('/_favicon/'));
  u.searchParams.set('pageUrl', pageUrl);
  u.searchParams.set('size', '32');
  return u.toString();
}

function createRow(tab) {
  const li = tpl.content.firstElementChild.cloneNode(true);
  const refs = {
    fav: li.querySelector('.fav'),
    title: li.querySelector('.title'),
    mute: li.querySelector('.mute'),
    vol: li.querySelector('.vol'),
    pct: li.querySelector('.pct'),
    line3: li.querySelector('.line3'),
    hint: li.querySelector('.hint'),
    cap: li.querySelector('.cap'),
  };
  const row = { li, refs, tab, editingUntil: 0, favFor: null };
  li.dataset.id = String(tab.id);

  refs.fav.addEventListener('error', () => { refs.fav.style.visibility = 'hidden'; });

  refs.title.addEventListener('click', async () => {
    try {
      await chrome.tabs.update(row.tab.id, { active: true });
      await chrome.windows.update(row.tab.windowId, { focused: true });
      window.close();
    } catch (e) { showError(String(e.message || e)); }
  });

  refs.mute.addEventListener('click', () => {
    const muted = !row.tab.muted;
    row.tab.muted = muted;
    paintRow(row);
    send({ type: 'setMuted', tabId: row.tab.id, muted });
  });

  const setVol = (v) => {
    row.tab.vol = v;
    row.editingUntil = Date.now() + 1500;
    paintRow(row);
    send({ type: 'setVolume', tabId: row.tab.id, vol: v });
  };
  refs.vol.addEventListener('input', () => setVol(Number(refs.vol.value)));
  refs.pct.addEventListener('dblclick', () => setVol(100));
  refs.cap.addEventListener('click', () => toggleCapture(row));

  rows.set(tab.id, row);
  return row;
}

function paintRow(row) {
  const { tab, refs, li } = row;
  const max = state.settings.boost ? state.maxBoost : 100;
  const isCurrent = tab.id === currentTabId;
  li.classList.toggle('audible', tab.audible);
  li.classList.toggle('current', isCurrent);
  li.classList.toggle('boosted', tab.vol > 100);
  li.classList.toggle('is-muted', tab.muted);

  if (row.favFor !== tab.url) {
    row.favFor = tab.url;
    refs.fav.style.visibility = '';
    if (tab.url) refs.fav.src = faviconUrl(tab.url);
    else refs.fav.removeAttribute('src');
  }
  const t = document.createElement('span');
  t.className = 't';
  t.textContent = tab.title;
  const s = document.createElement('span');
  s.className = 'site';
  s.textContent = tab.host;
  refs.title.replaceChildren(t, s);
  refs.title.title = `Switch to: ${tab.title}`;

  refs.mute.innerHTML = tab.muted ? ICON_OFF : ICON_ON;
  refs.mute.setAttribute('aria-pressed', String(tab.muted));
  refs.mute.setAttribute('aria-label', tab.muted ? 'Unmute tab' : 'Mute tab');
  refs.mute.title = tab.muted ? 'Unmute' : 'Mute';

  refs.vol.max = String(max);
  refs.vol.setAttribute('aria-label', `Volume for ${tab.title}`);
  // Don't fight the user while they're dragging.
  if (Date.now() > row.editingUntil || document.activeElement !== refs.vol) {
    refs.vol.value = String(Math.min(tab.vol, max));
  }
  refs.pct.textContent = `${tab.vol}%`;

  // Tab-capture boost is only possible for the tab the popup was opened on.
  let hint = '';
  let cap = '';
  if (tab.captured) {
    hint = 'Full-tab boost on (tab capture).';
    cap = 'Stop';
  } else if (state.settings.boost && tab.vol > 100) {
    if (isCurrent) {
      hint = tab.limited ? 'Some audio here can’t go above 100%.' : 'Not loud enough?';
      cap = 'Full-tab boost';
    } else if (tab.limited) {
      hint = 'Some audio can’t go above 100%. Open the popup on that tab for full boost.';
    }
  }
  refs.line3.hidden = !hint;
  refs.hint.textContent = hint;
  refs.cap.hidden = !cap;
  refs.cap.textContent = cap;
  refs.cap.title = tab.captured
    ? 'Stop capturing this tab'
    : 'Capture this tab’s audio to boost everything it plays. The browser shows a sharing indicator while this is on.';
}

function render() {
  optBoost.checked = !!state.settings.boost;
  optSites.checked = !!state.settings.rememberSites;
  const seen = new Set();
  let prev = null;
  for (const tab of state.tabs) {
    seen.add(tab.id);
    let row = rows.get(tab.id);
    if (!row) row = createRow(tab);
    else if (Date.now() < row.editingUntil) tab.vol = row.tab.vol; // keep the optimistic value
    row.tab = tab;
    paintRow(row);
    const want = prev ? prev.nextSibling : listEl.firstChild;
    if (want !== row.li) listEl.insertBefore(row.li, want);
    prev = row.li;
  }
  for (const [id, row] of rows) {
    if (!seen.has(id)) { row.li.remove(); rows.delete(id); }
  }
  emptyEl.hidden = state.tabs.length > 0;
}

async function refresh() {
  const res = await send({ type: 'getState' });
  if (res && Array.isArray(res.tabs)) {
    state = res;
    render();
  }
}

let refreshTimer = 0;
function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 120);
}

async function toggleCapture(row) {
  const tabId = row.tab.id;
  if (row.tab.captured) {
    await send({ type: 'stopCapture', tabId });
    refresh();
    return;
  }
  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (e) {
    showError(`Tab capture not allowed: ${e.message || e}`);
    return;
  }
  await send({ type: 'startCapture', tabId, streamId });
  refresh();
}

optBoost.addEventListener('change', async () => {
  await send({ type: 'setSettings', patch: { boost: optBoost.checked } });
  refresh();
});
optSites.addEventListener('change', async () => {
  await send({ type: 'setSettings', patch: { rememberSites: optSites.checked } });
  refresh();
});
$('#reset').addEventListener('click', async () => {
  for (const row of rows.values()) row.editingUntil = 0;
  await send({ type: 'resetAll' });
  refresh();
});

chrome.tabs.onUpdated.addListener((id, info) => {
  if ('audible' in info || 'mutedInfo' in info || 'title' in info || 'url' in info) scheduleRefresh();
});
chrome.tabs.onRemoved.addListener(scheduleRefresh);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' || area === 'local') scheduleRefresh();
});

(async () => {
  try {
    const [cur] = await chrome.tabs.query({ active: true, currentWindow: true });
    currentTabId = cur ? cur.id : null;
  } catch (_) { /* ignore */ }
  await refresh();
})();
