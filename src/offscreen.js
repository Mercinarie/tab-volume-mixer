// Tab Volume Mixer: offscreen document for tab-capture boost.
//
// While a tab is captured, Chrome stops playing its audio directly; we play
// the captured stream back through a GainNode, which can go above 100%.

const captures = new Map(); // tabId -> { stream, ctx, gain }

function stop(tabId) {
  const c = captures.get(tabId);
  if (!c) return;
  captures.delete(tabId);
  for (const t of c.stream.getTracks()) t.stop();
  c.ctx.close().catch(() => {});
}

async function start(tabId, streamId, gainValue) {
  stop(tabId);
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false,
  });
  const ctx = new AudioContext({ latencyHint: 'playback' });
  const source = ctx.createMediaStreamSource(stream);
  const gain = ctx.createGain();
  gain.gain.value = gainValue;
  source.connect(gain).connect(ctx.destination);
  if (ctx.state !== 'running') await ctx.resume().catch(() => {});
  const track = stream.getAudioTracks()[0];
  if (track) {
    track.addEventListener('ended', () => {
      if (captures.get(tabId)?.stream !== stream) return;
      stop(tabId);
      chrome.runtime.sendMessage({ type: 'captureEnded', tabId, count: captures.size }).catch(() => {});
    });
  }
  captures.set(tabId, { stream, ctx, gain });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen' || sender.id !== chrome.runtime.id) return false;
  (async () => {
    switch (msg.type) {
      case 'start':
        await start(msg.tabId, msg.streamId, Number(msg.gain) || 0);
        break;
      case 'gain': {
        const c = captures.get(msg.tabId);
        if (c) c.gain.gain.value = Math.max(0, Number(msg.gain) || 0);
        break;
      }
      case 'stop':
        stop(msg.tabId);
        break;
      default:
        return { ok: false, error: 'unknown message' };
    }
    return { ok: true, count: captures.size };
  })().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e && e.message || e), count: captures.size }));
  return true;
});
