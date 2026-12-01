// Tab Volume Mixer: service worker.
//
// Owns all state:
//   chrome.storage.session  "t<tabId>" -> { vol?, hasMedia, limited, captured }
//                            (per-tab, survives service-worker restarts,
//                            cleared when the browser closes)
//   chrome.storage.local    "settings" -> { boost, rememberSites }
//                           "sites"    -> { [hostname]: vol }
// Volumes are integers in percent (0..300). The page engine gets a "level"
// multiplier (vol / 100), or 1 while tab capture is doing the gain instead.

const DEFAULT_SETTINGS = { boost: true, rememberSites: false };
const MAX_BOOST = 300;
const OFFSCREEN_URL = 'src/offscreen.html';

// ---- small helpers ------------------------------------------------------------

let chain = Promise.resolve();
// Serialise state mutations so concurrent messages don't lose updates.
function serial(fn) {
  const p = chain.then(fn);
  chain = p.catch(() => {});
  return p;
}

const tabKey = (id) => 't' + id;

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

async function getSites() {
  const { sites } = await chrome.storage.local.get('sites');
  return sites || {};
}

async function getTabState(id) {
  const k = tabKey(id);
  const o = await chrome.storage.session.get(k);
  return o[k] || {};
}

async function patchTabState(id, patch) {
  const cur = await getTabState(id);
  const next = { ...cur, ...patch };
  for (const [k, v] of Object.entries(next)) if (v === undefined) delete next[k];
  await chrome.storage.session.set({ [tabKey(id)]: next });
  return next;
}

function hostOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.hostname;
    if (u.protocol === 'file:') return 'file';
  } catch (_) { /* ignore */ }
  return '';
}

function clampVol(v, settings) {
  const max = settings.boost ? MAX_BOOST : 100;
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 100;
}

function effectiveVol(url, st, settings, sites) {
  let v = 100;
  if (typeof st.vol === 'number') v = st.vol;
  else if (settings.rememberSites) {
    const h = hostOf(url);
    if (h && typeof sites[h] === 'number') v = sites[h];
  }
  return clampVol(v, settings);
}

function levelFor(vol, st) {
  return st.captured ? 1 : vol / 100;
}

async function tabInfo(tabId) {
  try { return await chrome.tabs.get(tabId); } catch (_) { return null; }
}

// ---- badge ------------------------------------------------------------------------

async function updateBadge(tabId, vol, muted) {
  const text = muted ? 'M' : vol !== 100 ? String(vol) : '';
  const color = muted ? '#6b7280' : vol > 100 ? '#d97706' : '#2563eb';
  try {
    await chrome.action.setBadgeText({ tabId, text });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color });
      if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' });
    }
  } catch (_) { /* tab gone */ }
}

// Recompute and push a tab's volume everywhere it matters.
async function refreshTab(tabId) {
  const tab = await tabInfo(tabId);
  if (!tab) return;
  const [st, settings, sites] = await Promise.all([getTabState(tabId), getSettings(), getSites()]);
  const vol = effectiveVol(tab.url, st, settings, sites);
  chrome.tabs.sendMessage(tabId, { type: 'level', level: levelFor(vol, st) }).catch(() => {});
  const muted = !!(tab.mutedInfo && tab.mutedInfo.muted);
  if (st.captured) offscreenSend({ type: 'gain', tabId, gain: muted ? 0 : vol / 100 });
  await updateBadge(tabId, vol, muted);
}

// ---- offscreen document (tab-capture boost) ----------------------------------------

let creatingOffscreen = null;

async function hasOffscreen() {
  const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  return ctxs.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['USER_MEDIA'],
      justification: 'Plays captured tab audio through a gain node to boost its volume.',
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

async function offscreenSend(msg) {
  if (!(await hasOffscreen())) return { ok: false, count: 0 };
  try {
    return (await chrome.runtime.sendMessage({ target: 'offscreen', ...msg })) || { ok: false };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

async function closeOffscreenIfIdle(res) {
  if (res && res.count === 0 && (await hasOffscreen())) {
    try { await chrome.offscreen.closeDocument(); } catch (_) { /* ignore */ }
  }
}

async function stopCapture(tabId) {
  const res = await offscreenSend({ type: 'stop', tabId });
  await serial(() => patchTabState(tabId, { captured: false }));
  await closeOffscreenIfIdle(res);
}

// ---- message handlers ------------------------------------------------------------

const handlers = {
  // From content.js in any frame: what level should this tab play at?
  async hello(msg, sender) {
    const tab = sender.tab;
    if (!tab || tab.id === undefined || tab.id < 0) return { level: 1 };
    const [st, settings, sites] = await Promise.all([getTabState(tab.id), getSettings(), getSites()]);
    const vol = effectiveVol(tab.url, st, settings, sites);
    if (sender.frameId === 0) updateBadge(tab.id, vol, !!(tab.mutedInfo && tab.mutedInfo.muted));
    return { level: levelFor(vol, st) };
  },

  // From content.js: this frame has media; `limited` = can't boost some of it.
  async media(msg, sender) {
    const id = sender.tab && sender.tab.id;
    if (id === undefined || id < 0) return {};
    await serial(async () => {
      const st = await getTabState(id);
      const limited = !!st.limited || !!msg.limited;
      if (!st.hasMedia || st.limited !== limited) await patchTabState(id, { hasMedia: true, limited });
    });
    return {};
  },

  async getState() {
    const [tabs, settings, sites, sess] = await Promise.all([
      chrome.tabs.query({}), getSettings(), getSites(), chrome.storage.session.get(null),
    ]);
    const list = tabs
      .map((t) => {
        const st = sess[tabKey(t.id)] || {};
        return {
          id: t.id,
          windowId: t.windowId,
          title: t.title || t.url || 'Untitled',
          url: t.url || '',
          host: hostOf(t.url || '') || (t.url || '').split(':')[0],
          audible: !!t.audible,
          muted: !!(t.mutedInfo && t.mutedInfo.muted),
          active: !!t.active,
          lastAccessed: t.lastAccessed || 0,
          vol: effectiveVol(t.url, st, settings, sites),
          hasMedia: !!st.hasMedia,
          limited: !!st.limited,
          captured: !!st.captured,
        };
      })
      .filter((e) => e.audible || e.hasMedia || e.muted || e.vol !== 100 || e.captured)
      .sort((a, b) => (b.audible - a.audible) || (b.lastAccessed - a.lastAccessed));
    return { settings, tabs: list, maxBoost: MAX_BOOST };
  },

  async setVolume(msg) {
    const tabId = msg.tabId;
    const tab = await tabInfo(tabId);
    if (!tab) return { ok: false };
    const settings = await getSettings();
    const vol = clampVol(msg.vol, settings);
    await serial(async () => {
      await patchTabState(tabId, { vol, limited: false });
      const host = hostOf(tab.url);
      if (settings.rememberSites && host) {
        const sites = await getSites();
        if (vol === 100) delete sites[host]; else sites[host] = vol;
        await chrome.storage.local.set({ sites });
      }
    });
    await refreshTab(tabId);
    return { ok: true, vol };
  },

  async setMuted(msg) {
    await chrome.tabs.update(msg.tabId, { muted: !!msg.muted });
    await refreshTab(msg.tabId);
    return { ok: true };
  },

  async setSettings(msg) {
    const cur = await getSettings();
    const next = { ...cur };
    if ('boost' in msg.patch) next.boost = !!msg.patch.boost;
    if ('rememberSites' in msg.patch) next.rememberSites = !!msg.patch.rememberSites;
    await chrome.storage.local.set({ settings: next });
    if (cur.boost && !next.boost) {
      // Boost turned off: bring tabs above 100% back down and stop captures.
      const sess = await chrome.storage.session.get(null);
      for (const [k, st] of Object.entries(sess)) {
        const id = Number(k.slice(1));
        if (st.captured) await stopCapture(id);
        if (typeof st.vol === 'number' && st.vol > 100) await serial(() => patchTabState(id, { vol: 100 }));
      }
    }
    const tabs = await chrome.tabs.query({});
    await Promise.all(tabs.map((t) => refreshTab(t.id)));
    return { ok: true, settings: next };
  },

  async resetAll() {
    const sess = await chrome.storage.session.get(null);
    for (const [k, st] of Object.entries(sess)) {
      if (st.captured) await stopCapture(Number(k.slice(1)));
    }
    await serial(async () => {
      const fresh = await chrome.storage.session.get(null);
      const updates = {};
      for (const [k, st] of Object.entries(fresh)) {
        updates[k] = { hasMedia: !!st.hasMedia }; // forget volume, limited, captured
      }
      await chrome.storage.session.set(updates);
      await chrome.storage.local.remove('sites');
    });
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) {
      if (t.mutedInfo && t.mutedInfo.muted) {
        try { await chrome.tabs.update(t.id, { muted: false }); } catch (_) { /* ignore */ }
      }
    }
    await Promise.all(tabs.map((t) => refreshTab(t.id)));
    return { ok: true };
  },

  // From the popup, which obtained a stream id with a user gesture.
  async startCapture(msg) {
    const { tabId, streamId } = msg;
    const tab = await tabInfo(tabId);
    if (!tab) return { ok: false, error: 'Tab not found' };
    const [st, settings, sites] = await Promise.all([getTabState(tabId), getSettings(), getSites()]);
    const vol = effectiveVol(tab.url, st, settings, sites);
    const muted = !!(tab.mutedInfo && tab.mutedInfo.muted);
    await ensureOffscreen();
    const res = await offscreenSend({ type: 'start', tabId, streamId, gain: muted ? 0 : vol / 100 });
    if (!res.ok) {
      await closeOffscreenIfIdle(res);
      return { ok: false, error: res.error || 'Capture failed' };
    }
    await serial(() => patchTabState(tabId, { captured: true, limited: false }));
    await refreshTab(tabId);
    return { ok: true };
  },

  async stopCapture(msg) {
    await stopCapture(msg.tabId);
    await refreshTab(msg.tabId);
    return { ok: true };
  },

  // From the offscreen document: the capture stream ended on its own.
  async captureEnded(msg) {
    await serial(() => patchTabState(msg.tabId, { captured: false }));
    await refreshTab(msg.tabId);
    await closeOffscreenIfIdle({ count: msg.count });
    return {};
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return false;
  if (sender.id !== chrome.runtime.id) return false;
  const h = Object.prototype.hasOwnProperty.call(handlers, msg.type) && handlers[msg.type];
  if (!h) return false;
  Promise.resolve()
    .then(() => h(msg, sender))
    .then(sendResponse, (e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
  return true;
});

// ---- tab lifecycle -------------------------------------------------------------------

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url) {
    // New page: forget what the old one had (volume itself sticks to the tab).
    serial(() => patchTabState(tabId, { hasMedia: false, limited: false })).catch(() => {});
  }
  if (info.mutedInfo || info.status === 'loading' || info.status === 'complete') {
    refreshTab(tabId).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  (async () => {
    const st = await getTabState(tabId);
    if (st.captured) {
      const res = await offscreenSend({ type: 'stop', tabId });
      await closeOffscreenIfIdle(res);
    }
    await chrome.storage.session.remove(tabKey(tabId));
  })().catch(() => {});
});

// Tabs that were open before install/reload don't have the content scripts yet.
async function injectIntoOpenTabs() {
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map(async (t) => {
    if (!/^(https?|file):/.test(t.url || '')) return;
    try {
      await chrome.scripting.executeScript({
        target: { tabId: t.id, allFrames: true }, files: ['src/inject.js'], world: 'MAIN',
      });
      await chrome.scripting.executeScript({
        target: { tabId: t.id, allFrames: true }, files: ['src/content.js'],
      });
    } catch (_) { /* restricted page, discarded tab, no file access, ... */ }
  }));
}

chrome.runtime.onInstalled.addListener(() => {
  injectIntoOpenTabs().catch(() => {});
});
