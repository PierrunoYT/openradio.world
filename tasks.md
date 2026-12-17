# Frontend Review Tasks

## High-Impact Bugs

- [x] **Resize MapLibre canvas after `#globe-wrap` panel transition** (`style.css:168`, `app.js:1173-1185`, `app.js:1203-1207`)
  - Attach a `ResizeObserver` to `#globe-wrap` (or listen for `transitionend` on `margin-right`) and call `map.resize()` so the globe does not stay mis-centered on open or leave a 384px blank strip on close.
- [x] **Show `#globe-stations` loading spinner on first open** (`style.css:582-588`, `app.js:1194-1200`, `app.js:1340-1343`)
  - Add `.is-visible` when opening the loading state in `openPlaceStations` so `#globe-stations` is not stuck at `opacity: 0` while `getPlaceStations()` is in flight.
- [x] **Handle clean stream EOF in `audio` `ended` listener** (`app.js:1821-1823`)
  - When `playNext()` cannot advance (single-station list or last item), reset `isPlaying = false`, `isLoading = false`, update `mediaSession.playbackState`, stop the waveform, and refresh the player UI.
- [x] **Fix pause/cancel while loading and retry loop on `AbortError` / `NotAllowedError`** (`app.js:1688-1715`, `app.js:1738-1749`)
  - Allow `togglePlayPause()` to cancel/pause an in-flight load (`isLoading`) instead of calling `audio.play()` again.
  - Bail out of retries in `playPromise.catch` on `AbortError` (when user paused/restarted) and `NotAllowedError` (autoplay blocked).
- [x] **Keep Favorite, Locate, and Mute accessible on mobile (`<= 860px`)** (`style.css:1497`)
  - Instead of hiding all of `.player-extras`, retain compact Favorite / Locate / Mute controls in the mobile player dock (or expose them cleanly without overflowing).
- [x] **Respect `env(safe-area-inset-*)` for `viewport-fit=cover` / standalone PWA** (`index.html:5`, `style.css:209-214,1119-1122`, `site.webmanifest:7`)
  - Incorporate `env(safe-area-inset-top)`, `env(safe-area-inset-bottom)`, `env(safe-area-inset-left)`, and `env(safe-area-inset-right)` into `#topbar`, `#player-bar`, `#globe-stations`, and `.sheet` positioning/padding.

## Functional & UI Defects

- [x] **Wire `.play-btn.is-playing` / `.play-btn.is-loading` and fix spinner contrast** (`style.css:1110,1328-1334`, `app.js:1767-1768`)
  - Either scope CSS to `#player-bar.is-playing .play-btn` / `#player-bar.is-loading .play-btn` or toggle the classes on `btnPlay`, and ensure `#icon-loading` (`.spinner`) has sufficient contrast against `var(--ink-600)`.
- [x] **Align JS and CSS stacked-panel breakpoint** (`app.js:1165`, `style.css:1428`)
  - Update `stationPanelIsStacked()` from `max-width: 768px` to `max-width: 860px` to match `@media (max-width: 860px)`.
- [x] **Clamp `#globe-tooltip` within `#globe-wrap` bounds** (`app.js:1158-1159`, `style.css:362-377`)
  - Clamp `left` and `top` against `#globe-wrap` dimensions so tooltips do not clip off-screen or slide behind `#globe-stations`.
- [x] **Use `--volume-level` in `#volume-slider` or remove dead property writes** (`app.js:1834,1851,1864`, `style.css:1351-1360`)
  - Render the filled track using `linear-gradient(to right, var(--lime) var(--volume-level, 80%), var(--ink-500) var(--volume-level, 80%))` or remove the JS property updates.
- [x] **Disable `#btn-prev` / `#btn-next` at list boundaries** (`app.js:1759-1780`)
  - Set `btnPrev.disabled = currentIndex <= 0` and `btnNext.disabled = currentIndex < 0 || currentIndex >= currentList.length - 1` in `updatePlayerUI()`.
- [x] **Fix `#scrim` fade-out transition** (`app.js:343-346`)
  - Delay adding `.hidden` until after the opacity transition completes (or immediately when `prefersReducedMotion()` is true).
- [x] **Coerce input in `escapeAttr`** (`app.js:1960-1963`)
  - Use `String(str)` before `.replace(...)` so non-string values (e.g. numeric `id` from `localStorage`) cannot throw.
- [x] **Scope global keyboard shortcuts cleanly** (`app.js:2046-2090`)
  - Ignore background shortcuts (`s`, `m`, `f`, `Arrow*`, `Space`) while `#favorites-panel` is open; normalize `e.key.toLowerCase()` for letter shortcuts; allow `Escape` to close `#globe-stations` when no higher overlay is open.
- [x] **Cap search input length at 200 characters** (`index.html:205`, `app.js:244`, `functions/api/[[path]].js:25`)
  - Add `maxlength="200"` to `#palette-input` (and slice in `searchStations`) so long queries do not trigger a `400` that falls back to downloading the ~10 MB snapshot.
- [x] **Fix minor UI/state drift**
  - Match heart icon size (`15×15` vs `16×16`) between `appendStationCards` (`app.js:1533`) and `updateFavoriteButtons` (`app.js:1447`).
  - Call `drawPlayerWave()` in `restoreLastStation()` (`app.js:1726-1737`).
  - Restore the original `<title>` on pause (`app.js:1778`, `index.html:6`).
  - Use `prefersReducedMotion()` dynamically instead of one-time `reducedWaveMotion` (`app.js:1586`).

## Performance

- [x] **Avoid full MapLibre repaint + `gl.readPixels` on every stationary `mousemove`** (`app.js:924-958`, `app.js:1145-1162`)
  - Cache the pick framebuffer while the camera/viewport is unchanged (invalidate on `move`/`resize`) or use a screen-space spatial index for hover picking.
- [x] **Avoid downloading ~10 MB `data/stations.json` on a single dead stream** (`app.js:1803-1815`)
  - Skip fetching the full snapshot solely for a single-station stream fallback, or gate it behind an API-down check / lightweight per-station lookup.
- [x] **Precompute folded search strings once** (`app.js:249-250`, `app.js:419-431`)
  - Cache `fold(title)` and `fold(country)` on loaded places and `fold(name)` / `fold(place)` on snapshot stations instead of re-running Unicode NFD normalization on every keystroke.
- [x] **Handle WebGL context loss and index markers by `id`** (`app.js:730-990`)
  - Listen for `webglcontextlost` / `webglcontextrestored` to rebuild GPU resources cleanly.
  - Replace `markers.indexOf(place)` in `select(place)` (`app.js:981`) with an `id -> index` `Map`.

## Accessibility

- [x] **Trap keyboard focus inside `#palette` modal** (`index.html:201`, `app.js:383-416`)
  - Keep `Tab` / `Shift+Tab` cycling within `#palette-box` while `activeOverlay === 'palette'`.
- [x] **Complete combobox ARIA in `#palette`** (`index.html:205-213`, `app.js:434-496`)
  - Assign unique `id`s to `.palette-row` options, keep `aria-activedescendant` synced on `#palette-input`, and wrap group headings properly inside `role="listbox"`.
- [ ] **Make toasts accessible** (`app.js:1940-1953`)
  - Add `role="status"` and `aria-live="polite"` to `.toast`.
- [ ] **Add `aria-pressed` and dynamic labels to toggle buttons** (`index.html:170,175`, `app.js:1445-1460,1530,1868-1874`)
  - Update `#btn-mute` (`Mute`/`Unmute` + `aria-pressed`), `#btn-fav-player` (`Add to favorites`/`Remove from favorites` + `aria-pressed`), and row `.btn-fav` (include station name + `aria-pressed`).
- [ ] **Improve `--text-low` contrast to meet WCAG AA (4.5:1)** (`style.css:22`)
  - Lighten `--text-low` (currently `#6b756e`, ~3.6–4.1:1 on `--ink-700`/`--ink-800`) so mono metadata and legal links pass AA contrast.

## Hygiene, CSS & Security

- [ ] **Use root-relative `/legal.css` on legal pages** (`privacy.html:29`, `terms.html:29`, `disclaimer.html:29`)
  - Change `href="legal.css?v=console-1"` to `href="/legal.css?v=console-1"` (matching `404.html:10`) so trailing-slash routes do not break styling.
- [ ] **Remove dead/duplicate CSS and unused JS classes**
  - Deduplicate `.hidden` (`style.css:101,1541`) and redundant `.badge.hidden` / `#player-bar.hidden` rules (`style.css:357,1138`).
  - Reconcile drifted design tokens between `style.css:13-65` and `legal.css:7-37`, and align the brand icon SVG on legal pages with `index.html:78-87`.
  - Remove unused `.is-loading`, `.is-ready`, and `.place-stations-panel` class toggles on `#globe-stations` (`app.js:1280-1281`).
- [ ] **Clean up CSP and link attributes** (`_headers:2`, `index.html:139-140`)
  - Remove the stale inline script hash `'sha256-WMbFKN8QHBm7qtxYB0OPnmoNqX0rJcgxczYFnxzCMMA='` from `script-src` in `_headers` if no executable inline script exists.
  - Standardize external `target="_blank"` links to `rel="noopener noreferrer"`.
- [ ] **Allow local Wrangler testing of Pages Functions** (`app.js:18`)
  - Permit `LIVE_API_ENABLED` on `localhost`/`127.0.0.1` when Pages Functions are available (or via an explicit flag) instead of strictly `location.protocol === 'https:'`.
