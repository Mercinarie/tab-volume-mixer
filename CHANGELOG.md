# Changelog

## 1.0.1

- **Fixed: the slider had no effect on Rumble** and on similar players that
  only set the volume when you use their own control. The engine now looks
  for audio/video elements on the page whenever it attaches and whenever you
  move the slider. It searches inside web components (shadow roots) too, so
  it no longer has to wait for the page to call `play()` or set the volume.
  This also covers:
  - tabs that were already playing when the extension was installed or
    reloaded,
  - videos that start on their own inside web components.
- **Fixed: some tabs that were already playing didn't show up in the popup.**
- **Tests:** added a Rumble-like test page.

## 1.0.0

First version:

- per-tab volume sliders from 0 to 300%, with boost,
- mute, badge, Reset all, and an option to remember volume per site,
- Full-tab boost through tab capture,
- light and dark themes.
