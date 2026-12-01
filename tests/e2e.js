// End-to-end test: loads the unpacked extension into a headless Chromium
// browser over the DevTools pipe, serves local test pages, drives the real
// popup page and checks what the media elements actually do.
//
//   node tests/e2e.js [path-to-chrome-or-brave.exe]
//
// Branded Chrome ignores --load-extension, so this uses the DevTools
// Extensions.loadUnpacked command (needs --remote-debugging-pipe and
// --enable-unsafe-extension-debugging). No network access: everything is on
// 127.0.0.1.
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const EXT_DIR = path.resolve(__dirname, '..');
const BROWSER = process.argv[2] ||
  process.env.CHROME ||
  'C:/Program Files/Google/Chrome/Application/chrome.exe';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
function check(name, ok, detail) {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail !== undefined ? `  (${detail})` : ''}`);
}

// ---- test media and pages --------------------------------------------------

function toneWav(seconds = 2, freq = 440, rate = 22050) {
  const n = seconds * rate;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freq * i / rate) * 8000), 44 + i * 2);
  return buf;
}
const WAV = toneWav();

function serve(routes) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const r = routes[req.url.split('?')[0]];
      if (!r) { res.writeHead(404); res.end(); return; }
      let body = typeof r.body === 'function' ? r.body() : r.body;
      if (typeof body === 'string') body = Buffer.from(body);
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (m && Buffer.isBuffer(body)) {
        const start = m[1] ? Number(m[1]) : 0;
        const end = m[2] ? Math.min(Number(m[2]), body.length - 1) : body.length - 1;
        res.writeHead(206, {
          'Content-Type': r.type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store',
          'Content-Range': `bytes ${start}-${end}/${body.length}`, 'Content-Length': end - start + 1,
        });
        res.end(body.subarray(start, end + 1));
        return;
      }
      res.writeHead(200, { 'Content-Type': r.type, 'Content-Length': body.length, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
      res.end(body);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

// ---- CDP over pipe ---------------------------------------------------------------

class CDP {
  constructor(proc) {
    this.w = proc.stdio[3];
    this.r = proc.stdio[4];
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    let buf = '';
    this.r.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\0')) >= 0) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(`${msg.error.message} ${msg.error.data || ''}`));
          else resolve(msg.result);
        } else {
          for (const l of this.listeners) l(msg);
        }
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    this.w.write(JSON.stringify(msg) + '\0');
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`timeout: ${method}`)); }
      }, 20000);
    });
  }
  on(fn) { this.listeners.push(fn); }
}

async function main() {
  if (!fs.existsSync(BROWSER)) throw new Error(`Browser not found: ${BROWSER}`);
  const profile = fs.mkdtempSync(path.join(process.env.TVM_TMP || os.tmpdir(), 'tvm-profile-'));

  const b = await serve({ '/tone.wav': { type: 'audio/wav', body: WAV } }); // other origin, no CORS
  const B = `http://127.0.0.1:${b.address().port}`;
  const a = await serve({
    '/tone.wav': { type: 'audio/wav', body: WAV },
    '/': {
      type: 'text/html',
      body: `<!doctype html><title>Main test page</title>
<audio id="a1" src="/tone.wav" loop></audio>
<iframe src="/frame"></iframe>
<script>
  const a1 = document.getElementById('a1');
  a1.volume = 0.8;
  a1.play().catch((e) => { window.playError = e.name + ': ' + e.message; });
  window.detached = new Audio('/tone.wav');
  detached.loop = true; detached.volume = 0.5; detached.play();
  const ctx = new AudioContext();
  const osc = ctx.createOscillator(); const g = ctx.createGain(); g.gain.value = 0.01;
  window.connectReturnsDestination = osc.connect(g).connect(ctx.destination) === ctx.destination;
  osc.start();
</script>`,
    },
    '/frame': {
      type: 'text/html',
      body: `<!doctype html><audio id="f1" src="/tone.wav" loop></audio>
<script>document.getElementById('f1').play();</script>`,
    },
    '/xo': {
      type: 'text/html',
      body: () => `<!doctype html><title>Cross-origin media</title>
<audio id="x1" src="${B}/tone.wav" loop></audio>
<script>document.getElementById('x1').play();</script>`,
    },
    '/quiet': { type: 'text/html', body: '<!doctype html><title>Quiet</title><p>no media' },
    // Built like Rumble's player: the stream is fetched and played from a
    // blob: URL (Rumble uses hls.js/MSE), the <video> sits in a web
    // component's shadow root (open like Rumble's Lit components, or closed
    // with ?mode=closed, the harder case), playback starts
    // from the autoplay attribute, and the player never calls play() or sets
    // the volume on its own after that. Rumble's player only sets the volume
    // when the user touches its own control, so an element that is already
    // playing when the engine attaches is never announced to it.
    '/rumble': {
      type: 'text/html',
      body: `<!doctype html><title>Rumble-like player</title>
<rum-like-player></rum-like-player>
<script>
  customElements.define('rum-like-player', class extends HTMLElement {
    constructor() {
      super();
      const root = this.attachShadow({ mode: new URLSearchParams(location.search).get('mode') || 'closed' });
      const v = document.createElement('video');
      v.id = 'rv';
      v.crossOrigin = 'anonymous';
      v.playsInline = true;
      v.loop = true;
      v.autoplay = true;
      root.appendChild(v);
      fetch('/tone.wav').then((r) => r.blob()).then((b) => { v.src = URL.createObjectURL(b); });
    }
  });
</script>`,
    },
  });
  const A = `http://127.0.0.1:${a.address().port}`;

  const proc = spawn(BROWSER, [
    '--headless=new',
    '--remote-debugging-pipe',
    '--enable-unsafe-extension-debugging',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--autoplay-policy=no-user-gesture-required',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d; });

  const cdp = new CDP(proc);
  const contexts = new Map(); // sessionId -> [ctx]
  const swErrors = [];
  let swSession = null;
  let extId = null;
  cdp.on((m) => {
    if (m.method === 'Runtime.executionContextCreated') {
      if (!contexts.has(m.sessionId)) contexts.set(m.sessionId, []);
      contexts.get(m.sessionId).push(m.params.context);
    }
    if (m.sessionId && m.sessionId === swSession) {
      if (m.method === 'Runtime.exceptionThrown') swErrors.push(JSON.stringify(m.params.exceptionDetails).slice(0, 400));
      if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') swErrors.push(JSON.stringify(m.params.args).slice(0, 400));
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') swErrors.push(m.params.entry.text);
    }
  });

  try {
    const version = await cdp.send('Browser.getVersion');
    console.log(`Browser: ${version.product} (${BROWSER})`);

    // Pages
    async function openPage(url) {
      const { targetId } = await cdp.send('Target.createTarget', { url });
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Runtime.enable', {}, sessionId);
      const { frameTree } = await cdp.send('Page.getFrameTree', {}, sessionId);
      await sleep(1500);
      const ctxs = () => contexts.get(sessionId) || [];
      const frameId = frameTree.frame.id;
      const evalIn = async (expression, isolated = false) => {
        const c = ctxs().filter((x) => x.auxData && x.auxData.frameId === frameId &&
          (isolated ? x.auxData.type === 'isolated' && x.origin.includes(extId) : x.auxData.isDefault));
        const ctx = c[c.length - 1];
        if (!ctx) throw new Error(`no ${isolated ? 'isolated' : 'main'} context for ${url}`);
        const r = await cdp.send('Runtime.evaluate', { expression, contextId: ctx.id, awaitPromise: true, returnByValue: true }, sessionId);
        if (r.exceptionDetails) throw new Error(`eval failed in ${url}: ${JSON.stringify(r.exceptionDetails).slice(0, 300)}`);
        return r.result.value;
      };
      return { targetId, sessionId, evalIn };
    }
    // Tabs that are already open (and playing) before the extension is installed.
    const pre = await openPage(`${A}/?pre`);
    const rumblePre = await openPage(`${A}/rumble?mode=open`);

    ({ id: extId } = await cdp.send('Extensions.loadUnpacked', { path: EXT_DIR }));
    check('extension loads unpacked', !!extId, extId);

    // Service worker
    let sw = null;
    for (let i = 0; i < 50 && !sw; i++) {
      const { targetInfos } = await cdp.send('Target.getTargets');
      sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extId}/`));
      if (!sw) await sleep(200);
    }
    check('service worker starts', !!sw, sw && sw.url);
    const { sessionId: swS } = await cdp.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
    swSession = swS;
    await cdp.send('Runtime.enable', {}, swS);
    await cdp.send('Log.enable', {}, swS).catch(() => {});
    const swEval = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, swS);
      if (r.exceptionDetails) throw new Error(`SW eval failed: ${JSON.stringify(r.exceptionDetails).slice(0, 300)}`);
      return r.result.value;
    };
    check('extension APIs available in SW', await swEval(
      `typeof chrome.tabCapture.getMediaStreamId === 'function' && typeof chrome.offscreen.createDocument === 'function' && typeof chrome.scripting.executeScript === 'function'`));

    const tabIdFor = (url) => swEval(`chrome.tabs.query({}).then(ts => (ts.find(t => t.url === ${JSON.stringify(url)}) || {}).id)`);
    const round = (x) => Math.round(x * 1000) / 1000;

    const page = await openPage(`${A}/`);
    const tabId = await tabIdFor(`${A}/`);
    check('test tab found', typeof tabId === 'number', tabId);

    // In the isolated world HTMLMediaElement.prototype is untouched, so
    // reading .volume there returns the element's real volume.
    const realA1 = () => page.evalIn(`document.getElementById('a1').volume`, true);
    const realFrame = () => page.evalIn(`document.querySelector('iframe').contentDocument.getElementById('f1').volume`, true);
    const pageA1 = () => page.evalIn(`document.getElementById('a1').volume`);

    check('content scripts in isolated world', await page.evalIn(`typeof globalThis.__tvmDispose === 'function'`, true));
    check('page media is playing', await page.evalIn(`!document.getElementById('a1').paused`), await page.evalIn(`String(window.playError || document.getElementById('a1').paused)`));
    check('baseline real volume = page volume 0.8', round(await realA1()) === 0.8, await realA1());
    check('Web Audio connect() still returns the destination', await page.evalIn('window.connectReturnsDestination') === true);

    // Tabs open before install get the scripts from onInstalled.
    const preId = await tabIdFor(`${A}/?pre`);
    check('tab open before install gets scripts injected', await pre.evalIn(`typeof globalThis.__tvmDispose === 'function'`, true));

    // Popup page (opened as a tab so it can be driven)
    const popup = await openPage(`chrome-extension://${extId}/popup/popup.html`);
    const rowSel = (id) => `document.querySelector('li.row[data-id="${id}"]')`;
    check('popup lists the test tab', await popup.evalIn(`!!${rowSel(tabId)}`), await popup.evalIn(`[...document.querySelectorAll('li.row .t')].map(e => e.textContent).join(' | ')`));
    const setSlider = (id, v) => popup.evalIn(`(() => { const s = ${rowSel(id)}.querySelector('.vol'); s.value = '${v}'; s.dispatchEvent(new Event('input', { bubbles: true })); return s.value; })()`);

    await setSlider(preId, 50);
    await sleep(500);
    check('tab open before install follows the slider', Math.round((await pre.evalIn(`document.getElementById('a1').volume`, true)) * 1000) / 1000 === 0.4,
      await pre.evalIn(`document.getElementById('a1').volume`, true));

    // Rumble-like player (closed shadow root, blob: source, autoplay, no
    // play()/volume calls). chrome.dom.openOrClosedShadowRoot lets the
    // isolated world reach into the closed root and read the real volume.
    const rumbleVideo = `chrome.dom.openOrClosedShadowRoot(document.querySelector('rum-like-player')).getElementById('rv')`;
    for (const [label, rp, url] of [
      ['open shadow root, tab open before install', rumblePre, `${A}/rumble?mode=open`],
      ['closed shadow root, opened after install', await openPage(`${A}/rumble?mode=closed`), `${A}/rumble?mode=closed`],
    ]) {
      const rid = await tabIdFor(url);
      const state = await rp.evalIn(`(() => { const v = ${rumbleVideo}; return v.currentSrc.slice(0, 5) + ' paused=' + v.paused; })()`, true);
      check(`rumble-like (${label}): blob video is playing`, /^blob: paused=false/.test(state), state);
      await popup.evalIn('location.reload()');
      await sleep(1000);
      check(`rumble-like (${label}): listed in popup`, await popup.evalIn(`!!${rowSel(rid)}`));
      await setSlider(rid, 30);
      await sleep(600);
      const real = await rp.evalIn(`${rumbleVideo}.volume`, true);
      check(`rumble-like (${label}): slider 30% sets real volume 0.3`, round(real) === 0.3, real);
      await setSlider(rid, 200);
      await sleep(1200);
      const routed = await rp.evalIn(`${rumbleVideo}.volume`, true);
      const rst = await swEval(`(async () => (await chrome.storage.session.get('t${rid}'))['t${rid}'])()`);
      check(`rumble-like (${label}): 200% boosts without being limited`, round(routed) === 1 && rst && rst.limited === false, `${routed} ${JSON.stringify(rst)}`);
      await setSlider(rid, 100);
    }

    await setSlider(tabId, 50);
    await sleep(600);
    check('slider 50%: element real volume 0.4', round(await realA1()) === 0.4, await realA1());
    check('slider 50%: page still sees its own 0.8', round(await pageA1()) === 0.8, await pageA1());
    check('slider 50%: same-origin iframe audio at 0.5', round(await realFrame()) === 0.5, await realFrame());
    await page.evalIn(`document.body.append(window.detached)`);
    check('slider 50%: detached new Audio() at 0.25', round(await page.evalIn(`document.querySelectorAll('audio')[1].volume`, true)) === 0.25,
      await page.evalIn(`document.querySelectorAll('audio')[1].volume`, true));
    check('badge shows 50', await swEval(`chrome.action.getBadgeText({ tabId: ${tabId} })`) === '50');
    check('popup label shows 50%', await popup.evalIn(`${rowSel(tabId)}.querySelector('.pct').textContent`) === '50%');

    await page.evalIn(`document.getElementById('a1').volume = 0.6`);
    check('page changes volume to 0.6 -> real 0.3', round(await realA1()) === 0.3, await realA1());
    await page.evalIn(`document.getElementById('a1').volume = 0.8`);

    await setSlider(tabId, 0);
    await sleep(400);
    check('slider 0%: element silent', (await realA1()) === 0, await realA1());

    await setSlider(tabId, 200);
    await sleep(1200);
    check('slider 200%: element volume back at page value', round(await realA1()) === 0.8, await realA1());
    check('badge shows 200', await swEval(`chrome.action.getBadgeText({ tabId: ${tabId} })`) === '200');
    const routed = await page.evalIn(`(() => { try { new AudioContext().createMediaElementSource(document.getElementById('a1')); return false; } catch (e) { return e.name; } })()`);
    check('slider 200%: same-origin element routed through boost GainNode', routed === 'InvalidStateError', routed);
    const st200 = await swEval(`(async () => (await chrome.storage.session.get('t${tabId}'))['t${tabId}'])()`);
    check('same-origin boost not reported as limited', st200 && st200.limited === false, JSON.stringify(st200));

    // Cross-origin media can't be boosted by the content script
    const xo = await openPage(`${A}/xo`);
    const xoId = await tabIdFor(`${A}/xo`);
    await popup.evalIn('location.reload()');
    await sleep(1200);
    check('popup lists cross-origin tab', await popup.evalIn(`!!${rowSel(xoId)}`));
    await setSlider(xoId, 250);
    await sleep(1200);
    const xoSt = await swEval(`(async () => (await chrome.storage.session.get('t${xoId}'))['t${xoId}'])()`);
    check('cross-origin element capped at 100% and reported as limited', xoSt && xoSt.limited === true, JSON.stringify(xoSt));
    check('cross-origin element real volume 1 (not silenced)', (await xo.evalIn(`document.getElementById('x1').volume`, true)) === 1);
    await setSlider(xoId, 40);
    await sleep(500);
    check('cross-origin element at 40%', round(await xo.evalIn(`document.getElementById('x1').volume`, true)) === 0.4);

    // Mute button -> native tab mute
    await popup.evalIn(`${rowSel(tabId)}.querySelector('.mute').click()`);
    await sleep(500);
    check('mute button mutes the tab', await swEval(`chrome.tabs.get(${tabId}).then(t => t.mutedInfo.muted)`) === true);
    check('badge shows M when muted', await swEval(`chrome.action.getBadgeText({ tabId: ${tabId} })`) === 'M');

    // Reset all
    await popup.evalIn(`document.getElementById('reset').click()`);
    await sleep(1200);
    check('reset: tab unmuted', await swEval(`chrome.tabs.get(${tabId}).then(t => t.mutedInfo.muted)`) === false);
    check('reset: badge cleared', await swEval(`chrome.action.getBadgeText({ tabId: ${tabId} })`) === '');
    check('reset: element back at 0.8', round(await realA1()) === 0.8, await realA1());
    check('reset: cross-origin element back at 1', (await xo.evalIn(`document.getElementById('x1').volume`, true)) === 1);

    // Per-tab: the setting sticks when the tab navigates
    await setSlider(xoId, 70);
    await sleep(400);
    await cdp.send('Page.navigate', { url: `${A}/xo?again` }, xo.sessionId);
    await sleep(1500);
    check('per-tab volume survives navigation in the tab', round(await xo.evalIn(`document.getElementById('x1').volume`, true)) === 0.7,
      await xo.evalIn(`document.getElementById('x1').volume`, true));

    // Remember per site
    await popup.evalIn(`(() => { const c = document.getElementById('opt-sites'); c.click(); return c.checked; })()`);
    await sleep(400);
    await setSlider(tabId, 30);
    await sleep(500);
    const page2 = await openPage(`${A}/?second`);
    check('remember per site: new tab on same site starts at 30%', round(await page2.evalIn(`document.getElementById('a1').volume`, true)) === 0.24,
      await page2.evalIn(`document.getElementById('a1').volume`, true));
    const tab2 = await tabIdFor(`${A}/?second`);
    check('remember per site: badge on new tab shows 30', await swEval(`chrome.action.getBadgeText({ tabId: ${tab2} })`) === '30');

    // Boost off clamps to 100
    await popup.evalIn(`document.getElementById('opt-boost').click()`);
    await sleep(800);
    check('boost off: slider max 100', await popup.evalIn(`${rowSel(tabId)}.querySelector('.vol').max`) === '100');

    // Non-media tab is not listed (forget the remembered site first)
    await swEval(`chrome.storage.local.clear()`);
    await openPage(`${A}/quiet`);
    const quietTab = await tabIdFor(`${A}/quiet`);
    await popup.evalIn('location.reload()');
    await sleep(1000);
    check('tab without media is not listed', await popup.evalIn(`!${rowSel(quietTab)}`));

    // Popup renders without console errors
    check('service worker logged no errors', swErrors.length === 0, swErrors.join(' || ') || 'none');
  } finally {
    proc.kill();
    a.close(); b.close();
    await sleep(500);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) { /* locked */ }
  }
  if (stderr.trim() && process.env.TVM_VERBOSE) console.log(stderr);
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exitCode = failures ? 1 : 0;
}

main().catch((e) => { console.error(e); process.exitCode = 2; });
