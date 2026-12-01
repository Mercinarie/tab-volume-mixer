// Tab Volume Mixer: page-world volume engine.
//
// Runs in the page's MAIN world at document_start in every frame. It scales
// the output of <audio>/<video> elements and Web Audio graphs by a "level"
// (0 = silent, 1 = unchanged, up to 3 = 300%) sent by the extension's
// isolated-world content script (content.js) through DOM CustomEvents.
//
// - Media elements: the page keeps seeing the volume it set itself (the
//   `volume` getter is overridden), while the real element volume is
//   pageVolume * level. Above 100%, elements whose audio is readable
//   (same-origin, blob:, data:, or CORS-enabled) are routed through our own
//   AudioContext with a GainNode; others are capped at 100% and reported as
//   "limited" so the popup can offer tab-capture boost instead.
// - Web Audio: any connection to a real-time AudioDestinationNode is
//   redirected through a per-context GainNode set to the level.
(() => {
  'use strict';

  const KEY = Symbol.for('tab-volume-mixer.main');
  const TO_PAGE = '__tvm_to_page';
  const TO_EXT = '__tvm_to_ext';

  // Already installed (e.g. the extension was reloaded and re-injected):
  // tell the new content script we're here and keep the existing engine.
  if (window[KEY]) {
    try { window[KEY].announce(); } catch (_) { /* ignore */ }
    return;
  }

  const MediaProto = HTMLMediaElement.prototype;
  const volDesc = Object.getOwnPropertyDescriptor(MediaProto, 'volume');
  if (!volDesc || !volDesc.get || !volDesc.set) return;
  const getVol = volDesc.get;
  const setVol = volDesc.set;
  const nativePlay = MediaProto.play;

  const hasWebAudio = typeof AudioNode !== 'undefined' && typeof AudioContext !== 'undefined';
  const NativeAudioContext = hasWebAudio ? AudioContext : null;
  const nativeConnect = hasWebAudio ? AudioNode.prototype.connect : null;
  const nativeDisconnect = hasWebAudio ? AudioNode.prototype.disconnect : null;
  const nativeCreateGain = hasWebAudio ? BaseAudioContext.prototype.createGain : null;
  const nativeCreateMES = hasWebAudio ? AudioContext.prototype.createMediaElementSource : null;
  const OfflineCtx = typeof OfflineAudioContext !== 'undefined' ? OfflineAudioContext : null;

  let level = 1;
  let limited = false;
  let reportedMedia = false;

  const pageVolume = new WeakMap(); // element -> volume the page asked for
  const known = new WeakSet();
  const elements = new Set();       // WeakRef<HTMLMediaElement>
  const boosted = new WeakMap();    // element -> GainNode in boostCtx
  const pageWebAudio = new WeakSet(); // elements the page routed into its own AudioContext
  const ctxGain = new WeakMap();    // BaseAudioContext -> GainNode
  const ctxGains = new Set();       // WeakRef<GainNode>
  let boostCtx = null;
  let boostBusy = false;

  function post(msg) {
    try {
      document.dispatchEvent(new CustomEvent(TO_EXT, { detail: JSON.stringify(msg) }));
    } catch (_) { /* ignore */ }
  }

  function reportMedia() {
    if (reportedMedia) return;
    reportedMedia = true;
    post({ type: 'media', limited });
  }

  function setLimited(v) {
    limited = v;
    if (v) post({ type: 'media', limited: true });
  }

  // ---- media elements ------------------------------------------------------

  function track(el) {
    if (known.has(el)) return;
    known.add(el);
    elements.add(new WeakRef(el));
    if (!pageVolume.has(el)) pageVolume.set(el, getVol.call(el));
    apply(el);
    if (level > 1) applyAll();
  }

  function forEachElement(fn) {
    for (const ref of elements) {
      const el = ref.deref();
      if (!el) { elements.delete(ref); continue; }
      fn(el);
    }
  }

  function apply(el) {
    const pv = pageVolume.has(el) ? pageVolume.get(el) : getVol.call(el);
    const g = boosted.get(el);
    try {
      if (g) {
        setVol.call(el, pv);
        g.gain.value = level;
      } else if (pageWebAudio.has(el)) {
        // The page's own graph goes through our per-context gain already.
        setVol.call(el, pv);
      } else {
        setVol.call(el, Math.min(1, Math.max(0, pv * Math.min(level, 1))));
      }
    } catch (_) { /* element in a weird state; skip */ }
  }

  function canBoost(el) {
    if (el.srcObject) return false;
    if (el.crossOrigin !== null) return true; // loaded with CORS
    const src = el.currentSrc || el.src;
    if (!src) return false;
    try {
      const u = new URL(src, location.href);
      if (u.protocol === 'blob:' || u.protocol === 'data:') return true;
      return u.origin === location.origin;
    } catch (_) {
      return false;
    }
  }

  function applyAll() {
    let isLimited = false;
    const wantBoost = [];
    forEachElement((el) => {
      if (level > 1 && !boosted.has(el) && !pageWebAudio.has(el)) {
        if (hasWebAudio && canBoost(el)) wantBoost.push(el);
        else isLimited = true;
      }
      apply(el);
    });
    for (const ref of ctxGains) {
      const g = ref.deref();
      if (!g) { ctxGains.delete(ref); continue; }
      try { g.gain.value = level; } catch (_) { /* ignore */ }
    }
    setLimited(isLimited);
    if (wantBoost.length) enableBoost(wantBoost);
  }

  async function enableBoost(list) {
    if (boostBusy) return;
    boostBusy = true;
    try {
      if (!boostCtx) boostCtx = new NativeAudioContext({ latencyHint: 'playback' });
      if (boostCtx.state !== 'running') {
        await Promise.race([
          boostCtx.resume().catch(() => {}),
          new Promise((r) => setTimeout(r, 500)),
        ]);
      }
      // Routing an element into a suspended context would silence it, so
      // only do it once the context is actually running.
      if (boostCtx.state !== 'running') { setLimited(true); return; }
      for (const el of list) {
        if (boosted.has(el) || pageWebAudio.has(el) || level <= 1) continue;
        try {
          const src = nativeCreateMES.call(boostCtx, el);
          const g = nativeCreateGain.call(boostCtx);
          nativeConnect.call(src, g);
          nativeConnect.call(g, boostCtx.destination);
          boosted.set(el, g);
          apply(el);
        } catch (_) {
          setLimited(true);
        }
      }
    } catch (_) {
      setLimited(true);
    } finally {
      boostBusy = false;
    }
  }

  Object.defineProperty(MediaProto, 'volume', {
    configurable: true,
    enumerable: volDesc.enumerable,
    get: function volume() {
      return pageVolume.has(this) ? pageVolume.get(this) : getVol.call(this);
    },
    set: function volume(v) {
      // Let the native setter validate (throws IndexSizeError like normal).
      setVol.call(this, v);
      pageVolume.set(this, getVol.call(this));
      if (known.has(this)) apply(this); else track(this);
    },
  });

  MediaProto.play = function play() {
    try {
      track(this);
      if (!this.muted) reportMedia();
    } catch (_) { /* ignore */ }
    return nativePlay.apply(this, arguments);
  };

  // Media events don't bubble, and inside a shadow root they don't even reach
  // the document (they aren't "composed"). So listen on the document and on
  // every shadow root, including closed ones, which we record as they're made.
  const MEDIA_EVENTS = ['play', 'playing', 'loadedmetadata', 'volumechange'];
  const onMediaEvent = (e) => {
    const t = e.target;
    if (t instanceof HTMLMediaElement) {
      track(t);
      if (e.type === 'playing' && !t.muted) reportMedia();
    }
  };
  const listenOn = (root) => {
    for (const type of MEDIA_EVENTS) root.addEventListener(type, onMediaEvent, true);
  };
  listenOn(document);

  const shadowRoots = new Set(); // WeakRef<ShadowRoot>
  const seenRoots = new WeakSet();
  const addRoot = (root) => {
    if (!root || seenRoots.has(root)) return;
    seenRoots.add(root);
    shadowRoots.add(new WeakRef(root));
    listenOn(root);
  };
  const nativeAttachShadow = Element.prototype.attachShadow;
  if (nativeAttachShadow) {
    Element.prototype.attachShadow = function attachShadow() {
      const root = nativeAttachShadow.apply(this, arguments);
      try { addRoot(root); } catch (_) { /* ignore */ }
      return root;
    };
  }

  // Find media that never announced itself: elements that were already
  // playing when the engine was injected into an open tab, autoplaying
  // elements inside shadow roots, players that never call play() or set the
  // volume. A deep walk finds open shadow roots that existed before us.
  const trackFound = (el) => {
    track(el);
    if (!el.paused && !el.muted) reportMedia();
  };
  function quickScan() {
    try { document.querySelectorAll('audio,video').forEach(trackFound); } catch (_) { /* ignore */ }
    for (const ref of shadowRoots) {
      const root = ref.deref();
      if (!root) { shadowRoots.delete(ref); continue; }
      try { root.querySelectorAll('audio,video').forEach(trackFound); } catch (_) { /* ignore */ }
    }
  }
  function deepScan(root) {
    let all;
    try { all = root.querySelectorAll('*'); } catch (_) { return; }
    for (const el of all) {
      if (el instanceof HTMLMediaElement) trackFound(el);
      const sr = el.shadowRoot; // open roots only; closed ones come from attachShadow
      if (sr) { addRoot(sr); deepScan(sr); }
    }
  }
  let lastDeepScan = 0;
  function scan() {
    quickScan();
    const now = Date.now();
    if (now - lastDeepScan > 2000) {
      lastDeepScan = now;
      deepScan(document);
    }
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scan, { once: true });
  } else {
    scan(); // injected into a tab that was already open
  }

  // ---- Web Audio -------------------------------------------------------------

  if (hasWebAudio) {
    const isRealtimeDestination = (node) =>
      node instanceof AudioDestinationNode &&
      node.context !== boostCtx &&
      !(OfflineCtx && node.context instanceof OfflineCtx);

    const gainFor = (ctx) => {
      let g = ctxGain.get(ctx);
      if (!g) {
        g = nativeCreateGain.call(ctx);
        g.gain.value = level;
        nativeConnect.call(g, ctx.destination);
        ctxGain.set(ctx, g);
        ctxGains.add(new WeakRef(g));
        reportMedia();
      }
      return g;
    };

    AudioNode.prototype.connect = function connect(dest, ...rest) {
      if (isRealtimeDestination(dest)) {
        nativeConnect.call(this, gainFor(dest.context), ...rest);
        return dest;
      }
      return nativeConnect.call(this, dest, ...rest);
    };

    AudioNode.prototype.disconnect = function disconnect(...args) {
      if (args.length && isRealtimeDestination(args[0])) {
        const g = ctxGain.get(args[0].context);
        if (g) args[0] = g;
      }
      return nativeDisconnect.apply(this, args);
    };

    AudioContext.prototype.createMediaElementSource = function createMediaElementSource(el) {
      const node = nativeCreateMES.call(this, el);
      if (el instanceof HTMLMediaElement) {
        pageWebAudio.add(el);
        track(el);
        apply(el);
      }
      return node;
    };
  }

  // ---- messaging -------------------------------------------------------------

  document.addEventListener(TO_PAGE, (e) => {
    let msg;
    try { msg = JSON.parse(e.detail); } catch (_) { return; }
    if (!msg || msg.type !== 'level') return;
    const v = Number(msg.level);
    if (!Number.isFinite(v)) return;
    level = Math.min(3, Math.max(0, v));
    scan();
    applyAll();
    // A report made before the bridge script was listening (e.g. right after
    // injection into an open tab) was lost; repeat it now that it's here.
    if (reportedMedia) post({ type: 'media', limited });
  });

  const announce = () => post({ type: 'ready' });
  Object.defineProperty(window, KEY, { value: { announce }, configurable: false, enumerable: false });
  announce();
})();
