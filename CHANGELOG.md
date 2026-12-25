# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added

- Opt-in **Import starter pack** onboarding for seven starter providers fetched from this repository's documented GitHub raw starter; four include reviewed taught metrics.
- Empty-state links to the Japanese usage guide in the popup and options page.

### Changed

- New installations now start with zero providers; no provider definitions are bundled or seeded automatically.
- The provider setting **Refresh interval** is now called **Shown as stale after** and says that values are not refreshed automatically. Saved numbers and the time after which a value counts as stale are the same.
- Deleting one tracked value in the settings asks for confirmation first, as deleting a provider does.

### Fixed

- Values with several thousands separators (`1,234,567`), amounts with cents (`$1,250.50`), and limits such as `2,000` are read in full.
- Reset times written with AM/PM, 午前/午後, UTC, or JST are no longer shown hours off; a clock in another time zone, or with the zone named ahead of the date, keeps the page's own text, with the full text on hover.
- Refresh uses the tab that already shows the usage page instead of navigating another tab of the same site, and opens usage views that depend on the URL hash.
- Being signed out, signed in to another account, or opening an ordinary new chat no longer leads to "Re-teach needed"; the popup says what to do instead.
- When a refresh fails, the popup keeps the last values that were read and says below them why the refresh did not work.
- A provider whose host access was withdrawn shows **Allow access** again instead of an old value that never refreshes.
- Deleting one tracked metric keeps the values of the others, and deleting the last one turns the provider back into a page tile.
- Saving provider settings no longer hides a reported read problem, and a provider switched to **Page tile** stops showing old values.
- Overwriting a provider from a starter pack with a different page drops the values read from the previous page.
- **Fix tracking** keeps the current settings and values until the values taught again are saved with **Done and return**; cancelling, or a usage page that does not open, no longer loses them.
- Firefox: saving a provider and **Track** ask for host access again; the request used to be made too late for Firefox to accept it. Pages on a custom port, such as `http://localhost:8080`, can now be allowed as well.
- While a taught value is being saved, the click no longer reaches the page, where it could follow a link and close the teach panel.
- Readable values are kept when many other metrics on the page could not be read, and an unknown unit is no longer printed as "custom".
- The popup and settings page declare their display language, so screen readers use the right voice for Japanese.

## [0.1.0] - 2026-07-14

### Added

- One-click teach mode for selecting an exact visible usage value.
- Continuous teach mode for adding, renaming, and removing multiple metrics in one picker session.
- Automatic nearby reset-label anchoring for taught metrics.
- Selector and fingerprint fallback with local value extraction.
- Re-teach detection after three consecutive taught-read failures.
- Chrome and Firefox build artifacts with tag-driven GitHub Release packaging.

### Changed

- The legacy heuristic detector is retained as a regression reference but is not used by the v0.1 runtime.
- Provider settings and popup now expose Track/Re-teach actions and taught metric state.
- Track/Re-teach always opens a dedicated provider tab and returns to the originating tab when teaching finishes.

### Fixed

- Prevented uncertain heuristic values from being written into the dashboard.
- Preserved `needs_teaching` state when snapshots become stale.
- Excluded four-digit years and reset-date numbers from picker candidates, with percentage and unit-bearing values prioritized.
