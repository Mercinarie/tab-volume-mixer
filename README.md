# Tab Volume Mixer

Chrome/Brave extension: a volume slider for each tab.

Click the toolbar icon to get a list of the tabs making sound. Tabs playing
right now come first, then other tabs that have media. Each row has:

- the favicon, title and site. Click the title to switch to that tab.
- a mute button. This uses the browser's own tab mute.
- a volume slider from 0 to 100%, or up to 300% with boost on. Double-click
  the percentage to go back to 100%.

Other behaviour:

- A tab keeps its volume while it's open, including when it moves to another
  page.
- **Remember per site** (off by default): setting a volume also saves it for
  that site. New tabs on that site start at the saved volume.
- **Allow boost to 300%** (on by default): turn it off to limit sliders to
  100%.
- **Reset all**: sets every tab back to 100%, unmutes all tabs, stops any
  full-tab boost and forgets the remembered sites.
- The toolbar badge shows the current tab's volume when it isn't 100%, or
  `M` when the tab is muted.
- The popup follows the system light/dark theme.

The extension makes no network requests and collects no data. Settings stay in
the browser's local extension storage. Per-tab volumes are kept in session
storage and cleared when the browser closes.

## Install

1. Open `chrome://extensions` (Chrome) or `brave://extensions` (Brave).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick this folder (the one with
   `manifest.json`).
4. Optional: pin the icon from the puzzle-piece menu.

Tabs that were already open get the extension straight away. If one doesn't
respond, reload it. After you edit the code, click the reload arrow on the
extension's card.

## How it works

The extension mixes two approaches.

**Default: page script.** A content script runs in every page and frame,
including cross-origin iframes. It handles:

- `<audio>`/`<video>` elements, including ones added later and ones never
  added to the page (`new Audio()`). Each element's real volume becomes the
  page's own volume × the tab volume. The page still reads back the volume it
  set, so site players don't fight the slider.
- Web Audio: anything connected to an `AudioContext`'s output passes through
  an extra gain node.
- Boost above 100%: Web Audio is simply turned up. A media element is routed
  through a gain node only when its audio is readable: same-origin, `blob:`
  (YouTube and most streaming players), `data:`, or served with CORS. Other
  elements stay at 100%, because routing them would silence them.

This works on every tab at once, needs no click per tab, and shows no
"sharing" indicator.

**Fallback: full-tab boost (tab capture).** If you boost the tab the popup was
opened on, a **Full-tab boost** button appears. It captures the tab's audio
and plays it back through a gain node in an offscreen document. That covers
every sound the tab makes, but:

- the browser shows its capture/sharing indicator,
- it only works for the tab you opened the popup on,
- it can stop when the tab navigates.

Click **Stop** to end it.

## Permissions

| Permission | Why |
|---|---|
| `<all_urls>` host access | Run the volume script in every page and frame. This also lets the popup read tab titles and URLs, so the `tabs` permission isn't needed. |
| `scripting` | Add the volume script to tabs that were already open when the extension was installed or reloaded. |
| `storage` | Save settings and remembered site volumes (local), and per-tab volumes (session). |
| `tabCapture` | Full-tab boost. |
| `offscreen` | A hidden page that plays captured tab audio through the gain node (service workers can't play audio). |
| `activeTab` | Tab capture is only allowed on a tab where you opened the extension. This makes that explicit. It may be redundant next to `<all_urls>`, but it grants nothing more. |
| `favicon` | Show favicons from the browser's local favicon cache, so the popup never fetches icons from the network. |

## Known limits

- **Browser pages are out of reach.** Extensions can't run on `chrome://` or
  `brave://` pages, the Chrome Web Store, other extensions' pages or the
  built-in PDF viewer. Mute still works on those tabs.
- **`file://` pages** need "Allow access to file URLs" turned on in the
  extension's details.
- **Some boosts stop at 100%.** Boost over 100% can't apply to media elements
  that play cross-origin files without CORS, or that play a `MediaStream`
  (e.g. calls). The popup says "Some audio … can't go above 100%"; use
  Full-tab boost.
- **Boost needs the page to be allowed to play audio.** In rare cases the
  page-level boost can't start an audio context because no one has clicked
  the page yet. The tab then stays at 100% and is reported as limited.
- **A boosted element can go silent if its source changes.** Once a media
  element is routed for boost, it stays routed. If the same element later
  switches to a cross-origin file without CORS, it goes silent. Reload the
  tab to fix it.
- **Some audio set up before the extension attached is missed.** The
  extension attaches late to tabs that were open when it was installed or
  reloaded. It still finds `<audio>`/`<video>` already on those pages,
  including inside open shadow roots, so a video that is already playing
  follows the slider. It can't reach:
  - Web Audio graphs built before it attached,
  - media inside *closed* shadow roots created before it attached.

  Reload the tab to fix either case.
- **Updating the extension doesn't update open tabs.** After reloading the
  extension, open tabs keep the old in-page engine until you reload them.
- **Plugins and unusual audio paths are missed.** Audio from plugins or
  other paths that bypass `<audio>`/`<video>`/Web Audio can't be scaled
  without Full-tab boost. Mute always works.
- **The "playing" list depends on the browser.** It relies on the browser's
  "audible" flag and on the page script noticing media.
- **Capture and page volume don't stack.** While Full-tab boost is on, the
  page-level scaling steps aside, and the slider controls the capture gain
  only.

## Project layout

| Path | What it is |
|---|---|
| `manifest.json` | Extension manifest (Manifest V3). |
| `src/inject.js` | Volume engine. It runs inside every page and frame, scales media elements and Web Audio, and boosts where possible. |
| `src/content.js` | Bridge between the page engine and the extension. |
| `src/background.js` | Service worker. It keeps per-tab and per-site state, sets the badge, handles messages and injects into open tabs. |
| `src/offscreen.html`, `src/offscreen.js` | Hidden page that plays captured tab audio for Full-tab boost. |
| `popup/` | The toolbar popup (HTML, CSS, JS). |
| `icons/` | Toolbar and extension icons, generated by `tools/make-icons.js`. |
| `tests/e2e.js` | Headless end-to-end test. |

No build step, no dependencies, no frameworks. Edit the files, then click
reload on the extension's card.

## Tests

```sh
node tests/e2e.js                      # Chrome at the default install path
node tests/e2e.js "C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe"
```

The test starts the browser headless, loads the extension through the
DevTools `Extensions.loadUnpacked` command, serves local test pages on
127.0.0.1, drives the real popup and checks the media elements' real volumes.

`node tools/make-icons.js` regenerates the icons.
