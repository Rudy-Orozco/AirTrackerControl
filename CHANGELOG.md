# Changelog

What changed in each release. `npm run release` (in `frontend/`) asks what
changed and adds it here; each version's section becomes its release notes on
GitHub and shows in the app under Settings › General › Updates › What's new.

Each release is a `## <version> — <date>` heading followed by `- ` lines.

## 0.1.15 — 2026-12-03

- release 2

## 0.1.14 — 2026-12-03

- Playback fix

## 0.1.13 — 2026-12-03

- Radar Update Lag fix

## 0.1.12 — 2026-12-03

- Weather Toggle

## 0.1.11 — 2026-12-03

- Added Record Feature

## 0.1.10 — 2026-11-30

- Fixes to API Board

## 0.1.9 — 2026-10-17

- API switch to prioritize providers.
- Will add personal ADSB support soon.

## 0.1.8 — 2026-10-16

- Added Advanced Weather Settings
- Volumetric (ish) clouds
- Rain
- Better radar

## 0.1.7 — 2026-10-15

- Major Code Refactoring and standardization.

## 0.1.6 — 2026-10-14

- Improved Settings UX, QOL
- Bug Fixes
- Update Changes will now notify

## 0.1.5 — 2026-10-13

- Testing Changelog

## 0.1.4 — 2026-10-13

- "Only registered app installed"

## 0.1.3 — 2026-10-13

- Fixed Update Loop when not running installed copy

## 0.1.2 — 2026-10-13

- What's new: this changelog, in Settings › General › Updates and on each GitHub release.
- The installer is always called `AirTrackerControl-Setup.exe`, so one link always downloads the latest.
- Added Change Log
- Additional Automation Tests

## 0.1.1 — 2026-10-13

- Settings › General › Updates shows the build (commit and time), to tell releases apart.

## 0.1.0 — 2026-10-13

- Renamed to AirTrackerControl.
- Startup intro with the name, author and credits; the data starts loading once it's done.
- Updates itself from GitHub releases: downloads in the background, installs and restarts, back in kiosk mode if it was in it.
- Check for updates button in Settings › General.
- The page reloads itself if it crashes, so a wall display never sits blank.
