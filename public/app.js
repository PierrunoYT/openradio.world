// ===== OpenRadio - Worldwide Internet Radio =====
// Uses the (unofficial) Radio Garden API: https://radio.garden/
//
// Endpoints:
//   /api/ara/content/places                    -> all places (cities) with country + station count
//   /api/ara/content/page/{placeId}/channels   -> stations in a place
//   /api/search?q=...                          -> search stations and places
//   /api/ara/content/listen/{id}/channel.mp3   -> 302 redirect to the actual stream

(function () {
  'use strict';

  // ===== Configuration =====
  const API_BASE = '/api';
  const RADIO_GARDEN_API = 'https://radio.garden/api';
  // Cloudflare serves /api in production. Plain-HTTP static servers use the
  // bundled snapshot; local Wrangler Pages dev (port 8788 or ?liveApi=1) can
  // exercise the live Pages Functions over HTTP.
  const IS_LOCALHOST = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  const LIVE_API_ENABLED = location.protocol === 'https:'
    || (IS_LOCALHOST && (location.port === '8788' || new URLSearchParams(location.search).get('liveApi') === '1'));
  const SEARCH_DEBOUNCE = 400;
  const FAV_KEY = 'openradio_favorites';
  const VOL_KEY = 'openradio_volume';
  const LAST_STATION_KEY = 'openradio_last_station';
  const DEFAULT_TITLE = document.title;
  const MAX_SEARCH_LENGTH = 200;

  let currentStation = null;
  let currentList = [];
  let currentIndex = -1;
  let isPlaying = false;
  let isLoading = false;
  let favorites = {};
  let placesCache = null;
  let placesSearchIndex = null;
  let placesPromise = null;
  let openGlobePlace = null;
  let closeGlobePlace = null;
  let syncGlobePlayback = null;

  // ===== DOM References =====
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => document.querySelectorAll(sel);

  const audio = $('#audio-player');
  const playerBar = $('#player-bar');
  const playerName = $('#player-name');
  const playerMeta = $('#player-meta');
  const playerWave = $('#player-wave');
  const btnPlay = $('#btn-play');
  const btnPrev = $('#btn-prev');
  const btnNext = $('#btn-next');
  const btnFavPlayer = $('#btn-fav-player');
  const btnMute = $('#btn-mute');
  const volumeSlider = $('#volume-slider');
  const iconPlay = $('#icon-play');
  const iconPause = $('#icon-pause');
  const iconLoading = $('#icon-loading');
  const heartOutline = $('#heart-outline');
  const heartFilled = $('#heart-filled');
  const volIcon = $('#vol-icon');
  const volMuteIcon = $('#vol-mute-icon');
  const btnLocate = $('#btn-locate');
  const btnSurprise = $('#btn-surprise');
  const favCountBadge = $('#fav-count');

  // Command palette — the single entry point for finding anything.
  const palette = $('#palette');
  const paletteInput = $('#palette-input');
  const paletteResults = $('#palette-results');
  const searchTrigger = $('#search-trigger');

  // Favorites sheet, and the scrim shared by both overlays.
  const favoritesPanel = $('#favorites-panel');
  const favoritesList = $('#favorites-list');
  const btnFavorites = $('#btn-favorites');
  const scrim = $('#scrim');

  // ===== Initialize =====
  function init() {
    loadFavorites();
    loadVolume();
    setupEventListeners();
    restoreLastStation();
    openFromLink();

    // Show the shortcut the way this platform writes it.
    if (/Mac|iPhone|iPad/.test(navigator.platform || '')) {
      const searchTriggerKey = $('#search-trigger-key');
      if (searchTriggerKey) searchTriggerKey.textContent = '⌘K';
    }

    // The globe is the app, not a view you navigate to: build it immediately.
    loadMapLibreGlobe().catch(() => {});
  }

  // ===== API Helpers =====
  async function apiFetch(path) {
    if (!LIVE_API_ENABLED) throw new Error('Live API disabled for local development');
    const res = await fetch(`${API_BASE}${path}`);
    if (!res.ok) throw new Error(`API error: ${res.status}`);
    return res.json();
  }

  // ===== Local Snapshot & Fallback =====
  // data/ holds a crawled copy of the directory (see tools/snapshot.mjs).
  // Local servers use it directly; production falls back if the API is down.
  let snapshot = null; // { places, stations, byPlace: Map<placeId, station[]> }
  let snapshotPromise = null;
  let snapshotPlaces = null;
  let snapshotPlacesPromise = null;
  let snapshotNotified = false;

  // Places are enough for the globe and browse views. Keep them separate from
  // the 10 MB station snapshot so opening the globe offline stays lightweight.
  async function loadSnapshotPlaces() {
    if (snapshot && snapshot.places) return snapshot.places;
    if (snapshotPlaces) return snapshotPlaces;
    if (!snapshotPlacesPromise) {
      snapshotPlacesPromise = fetch('data/places.json')
        .then((res) => {
          if (!res.ok) throw new Error('No local places snapshot available');
          return res.json();
        })
        .then((places) => {
          snapshotPlaces = places;
          return places;
        })
        .catch((err) => {
          snapshotPlacesPromise = null;
          throw err;
        });
    }
    return snapshotPlacesPromise;
  }

  async function loadSnapshot() {
    if (!snapshot && !snapshotPromise) {
      snapshotPromise = (async () => {
        const [places, stationsRes] = await Promise.all([
          loadSnapshotPlaces(),
          fetch('data/stations.json'),
        ]);
        if (!stationsRes.ok) throw new Error('No local stations snapshot available');
        const stations = await stationsRes.json();

        const byPlace = new Map();
        const byId = new Map();
        const searchIndex = new Array(stations.length);
        for (let i = 0; i < stations.length; i++) {
          const s = stations[i];
          if (!byPlace.has(s.placeId)) byPlace.set(s.placeId, []);
          byPlace.get(s.placeId).push(s);
          byId.set(s.id, s);
          searchIndex[i] = {
            station: s,
            name: fold(s.name),
            place: s.place ? fold(s.place) : '',
          };
        }

        snapshot = { places, stations, byPlace, byId, searchIndex };
        return snapshot;
      })().catch((err) => {
        snapshotPromise = null;
        throw err;
      });
    }
    const snap = snapshot || await snapshotPromise;
    if (LIVE_API_ENABLED && !snapshotNotified) {
      snapshotNotified = true;
      showToast('Live API unreachable — using local snapshot');
    }
    return snap;
  }

  async function getPlaces() {
    if (placesCache) return placesCache;
    if (!placesPromise) {
      placesPromise = (async () => {
        if (!LIVE_API_ENABLED) {
          placesCache = await loadSnapshotPlaces();
        } else {
          try {
            const data = await apiFetch('/ara/content/places');
            placesCache = data.data.list.filter((p) => p.title && p.country);
          } catch (err) {
            console.warn('Places API failed, trying local snapshot:', err.message);
            placesCache = await loadSnapshotPlaces();
          }
        }
        placesSearchIndex = placesCache.map((place) => ({
          place,
          title: fold(place.title),
          country: fold(place.country),
        }));
        return placesCache;
      })().catch((err) => {
        placesPromise = null;
        throw err;
      });
    }
    return placesPromise;
  }

  function channelId(pageUrl) {
    return pageUrl.split('/').pop();
  }

  // Normalize an API "page" object (from channels lists or search hits)
  // into the station shape used by cards, the player, and favorites.
  function toStation(page) {
    return {
      id: channelId(page.url),
      name: page.title,
      place: page.place ? page.place.title : '',
      placeId: page.place ? page.place.id : '',
      country: page.country ? page.country.title : '',
      website: page.website || '',
      secure: !!page.secure,
    };
  }

  // Plain-http streams go through the restricted streaming proxy in production
  // because browsers block them as mixed content. https streams play directly:
  // the proxy's allowlist only covers http hosts, so proxying them would 403.
  function proxiedStreamUrl(url) {
    if (LIVE_API_ENABLED && /^http:\/\//i.test(url)) {
      return `/listen?url=${encodeURIComponent(url)}`;
    }
    return url;
  }

  function streamUrl(station) {
    // Snapshot data and legacy favorites carry their own stream URL.
    if (station.streamUrl) {
      return proxiedStreamUrl(station.streamUrl);
    }
    if (LIVE_API_ENABLED) {
      return `/listen?id=${encodeURIComponent(station.id)}`;
    }
    return `${RADIO_GARDEN_API}/ara/content/listen/${station.id}/channel.mp3`;
  }

  // Snapshot stations carry an archived stream URL. Demote it to a fallback
  // when storing one from the live site, so a station saved during an API
  // outage follows the live redirect again afterwards. Legacy Radio Browser
  // favorites have no placeId, and their stream URL is all they have.
  function storedStation(station) {
    if (!LIVE_API_ENABLED || !station.streamUrl || !station.placeId) return station;
    const { streamUrl: archivedStreamUrl, ...rest } = station;
    return { ...rest, archivedStreamUrl };
  }

  async function getPlaceStations(placeId) {
    if (!LIVE_API_ENABLED) return (await loadSnapshot()).byPlace.get(placeId) || [];
    try {
      const data = await apiFetch(`/ara/content/page/${placeId}/channels`);
      const stations = [];
      (data.data.content || []).forEach((block) => {
        (block.items || []).forEach((item) => {
          if (item.page && item.page.type === 'channel') {
            stations.push(toStation(item.page));
          }
        });
      });
      return stations;
    } catch (err) {
      console.warn('Channels API failed, trying local snapshot:', err.message);
      return (await loadSnapshot()).byPlace.get(placeId) || [];
    }
  }

  // Lowercase and strip accents, so "zurich" finds Zürich.
  function fold(str) {
    return String(str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  }

  function searchSnapshotStations(snap, query) {
    const q = fold(query);
    const out = [];
    const index = snap.searchIndex;
    for (let i = 0; i < index.length && out.length < 50; i++) {
      const entry = index[i];
      if (entry.name.includes(q) || (entry.place && entry.place.includes(q))) {
        out.push(entry.station);
      }
    }
    return out;
  }

  async function searchStations(query) {
    const trimmed = String(query || '').trim().slice(0, MAX_SEARCH_LENGTH);
    if (!trimmed) return [];
    if (!LIVE_API_ENABLED) {
      return searchSnapshotStations(await loadSnapshot(), trimmed);
    }
    try {
      const results = await apiFetch(`/search?q=${encodeURIComponent(trimmed)}`);
      const hits = (results.hits && results.hits.hits) || [];
      return hits
        .filter((h) => h._source && h._source.type === 'channel' && h._source.page)
        .map((h) => toStation(h._source.page));
    } catch (err) {
      console.warn('Search API failed, trying local snapshot:', err.message);
      return searchSnapshotStations(await loadSnapshot(), trimmed);
    }
  }

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  // ===== Navigation =====
  // There is only ever one view: the globe. Everything else is an overlay on
  // top of it.

  let activeOverlay = null; // 'palette' | 'favorites' | null
  // The control that opened the current overlay, so closing returns focus.
  let overlayOpener = null;

  function rememberOpener() {
    const el = document.activeElement;
    if (el && el !== document.body && !el.closest('#palette, #favorites-panel')) overlayOpener = el;
  }

  function restoreOpenerFocus() {
    const el = overlayOpener;
    overlayOpener = null;
    if (el && el.isConnected) el.focus({ preventScroll: true });
  }

  let scrimTimer = 0;

  function setScrim(visible) {
    clearTimeout(scrimTimer);
    if (visible) {
      scrim.classList.remove('hidden');
      requestAnimationFrame(() => {
        if (activeOverlay) scrim.classList.add('is-visible');
      });
      return;
    }
    scrim.classList.remove('is-visible');
    const finish = () => {
      if (!activeOverlay) scrim.classList.add('hidden');
    };
    if (prefersReducedMotion()) finish();
    else scrimTimer = setTimeout(finish, 180);
  }

  function closeOverlay() {
    if (activeOverlay === 'palette') closePalette();
    else if (activeOverlay === 'favorites') closeFavorites();
  }

  async function showPlaceOnGlobe(place, options = {}) {
    closeOverlay();
    try {
      await loadMapLibreGlobe();
    } catch {}
    if (!openGlobePlace) {
      showToast('The globe could not be loaded. Please try again.');
      return false;
    }
    openGlobePlace(place, options);
    return true;
  }

  async function showStationOnGlobe(station) {
    const places = await getPlaces();
    // A restored or migrated station may lack place/country entirely.
    const stationPlace = String(station.place || '').toLocaleLowerCase();
    const stationCountry = String(station.country || '').toLocaleLowerCase();
    const place = (station.placeId && places.find((candidate) => candidate.id === station.placeId))
      || (stationPlace && places.find((candidate) => (
        candidate.title.toLocaleLowerCase() === stationPlace
        && candidate.country.toLocaleLowerCase() === stationCountry
      )));
    if (!place) {
      showToast('This station location is not available on the globe.');
      return false;
    }
    return showPlaceOnGlobe(place, { markLocation: true });
  }

  // ===== Command Palette =====
  // One field resolves everything the old Search / By Country / By City views
  // used to: cities, countries, and stations, ranked together.
  const PALETTE_PLACE_LIMIT = 25;
  const PALETTE_STATION_LIMIT = 6;
  const PALETTE_SUGGESTIONS = 6;

  let paletteToken = 0;
  let paletteItems = [];
  let paletteIndex = -1;
  let paletteTimer = null;

  function openPalette(prefill = '') {
    rememberOpener();
    if (activeOverlay === 'favorites') closeFavorites({ keepOpener: true });
    activeOverlay = 'palette';
    palette.classList.remove('hidden');
    setScrim(true);
    requestAnimationFrame(() => palette.classList.add('is-visible'));
    paletteInput.value = prefill;
    paletteInput.focus();
    paletteInput.select();
    runPalette(prefill);
  }

  function closePalette({ keepOpener = false } = {}) {
    if (activeOverlay !== 'palette') return;
    activeOverlay = null;
    paletteToken++;
    if (paletteTimer) clearTimeout(paletteTimer);
    palette.classList.remove('is-visible');
    paletteInput.setAttribute('aria-expanded', 'false');
    paletteInput.removeAttribute('aria-activedescendant');
    paletteInput.blur();
    setScrim(false);
    if (!keepOpener) restoreOpenerFocus();

    const finish = () => {
      if (activeOverlay === 'palette') return;
      palette.classList.add('hidden');
      paletteResults.innerHTML = '';
      paletteItems = [];
      paletteIndex = -1;
    };
    if (prefersReducedMotion()) finish();
    else setTimeout(finish, 180);
  }

  // Same ranking the globe's own place lookup used: exact prefixes first,
  // then substring hits, with the busiest places breaking ties.
  function matchPlaces(places, raw) {
    const q = fold(raw.trim());
    if (!q) return [];
    const scored = [];
    const entries = places === placesCache && placesSearchIndex
      ? placesSearchIndex
      : places.map((place) => ({ place, title: fold(place.title), country: fold(place.country) }));
    for (let i = 0; i < entries.length; i++) {
      const { place, title, country } = entries[i];
      let score;
      if (title === q) score = 0;
      else if (title.startsWith(q)) score = 1;
      else if (country.startsWith(q)) score = 2;
      else if (title.includes(q)) score = 3;
      else if (country.includes(q)) score = 4;
      else continue;
      scored.push({ place, score });
    }
    scored.sort((a, b) => a.score - b.score
      || (Number(b.place.size) || 0) - (Number(a.place.size) || 0));
    return scored.map((entry) => entry.place);
  }

  function paletteRowHtml(item, index) {
    const active = index === paletteIndex ? ' active' : '';
    const optId = `palette-opt-${index}`;
    if (item.kind === 'place') {
      const count = Number(item.place.size) || 0;
      return `
        <button id="${optId}" class="palette-row${active}" role="option" type="button" tabindex="-1" data-idx="${index}" aria-selected="${index === paletteIndex}">
          <span class="palette-icon" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
          </span>
          <span class="palette-text">
            <span class="palette-title">${escapeHtml(item.place.title)}</span>
            <span class="palette-sub">${escapeHtml(item.place.country || '')}</span>
          </span>
          <span class="palette-tag">${count} station${count === 1 ? '' : 's'}</span>
        </button>`;
    }
    const where = [item.station.place, item.station.country].filter(Boolean).join(' · ');
    return `
      <button id="${optId}" class="palette-row${active}" role="option" type="button" tabindex="-1" data-idx="${index}" aria-selected="${index === paletteIndex}">
        <span class="palette-icon palette-icon-station" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="2" fill="currentColor" stroke="none"/><path d="M16.24 7.76a6 6 0 0 1 0 8.49"/><path d="M7.76 16.25a6 6 0 0 1 0-8.49"/></svg>
        </span>
        <span class="palette-text">
          <span class="palette-title">${escapeHtml(item.station.name)}</span>
          <span class="palette-sub">${escapeHtml(where)}</span>
        </span>
        <span class="palette-tag palette-tag-play">Tune in</span>
      </button>`;
  }

  function syncPaletteActiveDescendant() {
    if (paletteIndex >= 0 && paletteIndex < paletteItems.length) {
      paletteInput.setAttribute('aria-activedescendant', `palette-opt-${paletteIndex}`);
    } else {
      paletteInput.removeAttribute('aria-activedescendant');
    }
  }

  function renderPalette(items, options = {}) {
    paletteItems = items;
    if (paletteIndex >= items.length) paletteIndex = items.length - 1;
    if (items.length && paletteIndex < 0) paletteIndex = 0;

    const groups = [];
    const places = items.filter((item) => item.kind === 'place');
    const stations = items.filter((item) => item.kind === 'station');

    if (places.length) {
      groups.push(
        `<div role="group" aria-labelledby="palette-group-places">`,
        `<p id="palette-group-places" class="palette-group" role="presentation">${escapeHtml(options.placeLabel || 'Places')}</p>`,
        ...places.map((item) => paletteRowHtml(item, items.indexOf(item))),
        `</div>`,
      );
    }
    if (stations.length) {
      groups.push(
        `<div role="group" aria-labelledby="palette-group-stations">`,
        `<p id="palette-group-stations" class="palette-group" role="presentation">${escapeHtml(options.stationLabel || 'Stations')}</p>`,
        ...stations.map((item) => paletteRowHtml(item, items.indexOf(item))),
        `</div>`,
      );
    }
    if (options.pendingStations) {
      groups.push(
        `<div role="status" aria-live="polite">`,
        `<p class="palette-group" role="presentation">Stations</p>`,
        `<div class="palette-pending"><div class="loader loader-sm"></div>Searching stations…</div>`,
        `</div>`,
      );
    }
    if (!groups.length) {
      groups.push(`
        <div class="palette-empty" role="status">
          <p>Nothing matched that.</p>
          <span>Try a city, a country, or part of a station name.</span>
        </div>`);
    }

    paletteResults.innerHTML = groups.join('');
    paletteInput.setAttribute('aria-expanded', items.length ? 'true' : 'false');
    syncPaletteActiveDescendant();
    scrollPaletteIntoView();
  }

  function scrollPaletteIntoView() {
    const row = paletteResults.querySelector('.palette-row.active');
    if (row) row.scrollIntoView({ block: 'nearest' });
  }

  function movePaletteSelection(delta) {
    if (!paletteItems.length) return;
    paletteIndex = (paletteIndex + delta + paletteItems.length) % paletteItems.length;
    paletteResults.querySelectorAll('.palette-row').forEach((row) => {
      const active = Number(row.dataset.idx) === paletteIndex;
      row.classList.toggle('active', active);
      row.setAttribute('aria-selected', String(active));
    });
    syncPaletteActiveDescendant();
    scrollPaletteIntoView();
  }

  function choosePalette(index = paletteIndex) {
    const item = paletteItems[index];
    if (!item) return;
    if (item.kind === 'place') {
      showPlaceOnGlobe(item.place);
    } else {
      currentList = [item.station];
      currentIndex = 0;
      playStation(item.station);
      showStationOnGlobe(item.station).catch(() => {
        // Playback already started; the globe simply could not follow along.
      });
    }
    closePalette();
  }

  // Empty field: offer somewhere to go rather than a blank sheet.
  async function renderPaletteSuggestions(token) {
    const favList = Object.values(favorites).slice(0, 3);
    let places = [];
    try {
      const all = await getPlaces();
      const boosted = all.filter((place) => place.boost);
      const pool = boosted.length >= PALETTE_SUGGESTIONS ? boosted : all.filter((place) => place.size > 40);
      places = shuffle(pool.slice()).slice(0, PALETTE_SUGGESTIONS);
    } catch {
      places = [];
    }
    if (token !== paletteToken) return;

    renderPalette([
      ...places.map((place) => ({ kind: 'place', place })),
      ...favList.map((station) => ({ kind: 'station', station })),
    ], { placeLabel: 'On air somewhere', stationLabel: 'Your favorites' });
  }

  function runPalette(raw) {
    const query = raw.trim();
    const token = ++paletteToken;
    paletteIndex = query ? 0 : -1;
    if (paletteTimer) clearTimeout(paletteTimer);

    if (!query) {
      renderPaletteSuggestions(token);
      return;
    }

    // Places live in memory, so they answer instantly; stations need the API
    // and arrive underneath a moment later.
    getPlaces()
      .catch(() => [])
      .then((places) => {
        if (token !== paletteToken) return;
        const matched = matchPlaces(places, query).slice(0, PALETTE_PLACE_LIMIT);
        renderPalette(matched.map((place) => ({ kind: 'place', place })), { pendingStations: true });

        paletteTimer = setTimeout(async () => {
          let stations = [];
          try {
            stations = await searchStations(query);
          } catch (err) {
            console.warn('Palette station search failed:', err);
          }
          if (token !== paletteToken) return;
          renderPalette([
            ...matched.map((place) => ({ kind: 'place', place })),
            ...stations.slice(0, PALETTE_STATION_LIMIT).map((station) => ({ kind: 'station', station })),
          ]);
        }, SEARCH_DEBOUNCE);
      });
  }

  // ===== Favorites sheet =====
  function openFavorites() {
    rememberOpener();
    if (activeOverlay === 'palette') closePalette({ keepOpener: true });
    activeOverlay = 'favorites';
    renderFavorites();
    favoritesPanel.classList.remove('hidden');
    setScrim(true);
    requestAnimationFrame(() => favoritesPanel.classList.add('is-visible'));
    btnFavorites.setAttribute('aria-expanded', 'true');
    const closeBtn = $('#favorites-close');
    if (closeBtn) closeBtn.focus({ preventScroll: true });
  }

  function closeFavorites({ keepOpener = false } = {}) {
    if (activeOverlay !== 'favorites') return;
    activeOverlay = null;
    favoritesPanel.classList.remove('is-visible');
    btnFavorites.setAttribute('aria-expanded', 'false');
    setScrim(false);
    if (!keepOpener) restoreOpenerFocus();

    const finish = () => {
      if (activeOverlay === 'favorites') return;
      favoritesPanel.classList.add('hidden');
    };
    if (prefersReducedMotion()) finish();
    else setTimeout(finish, 240);
  }

  function toggleFavoritesPanel() {
    if (activeOverlay === 'favorites') closeFavorites();
    else openFavorites();
  }

  // ===== Surprise me =====
  // Serendipity replaces the old Discover view: drop the listener into a real
  // place on the globe instead of showing three lists of cards.
  let surprising = false;

  async function surpriseMe() {
    if (surprising) return;
    surprising = true;
    btnSurprise.disabled = true;
    btnSurprise.setAttribute('aria-busy', 'true');
    try {
      const places = await getPlaces();
      const boosted = places.filter((place) => place.boost);
      const pool = boosted.length ? boosted : places.filter((place) => place.size > 20);
      if (!pool.length) throw new Error('No places available');
      const place = pool[Math.floor(Math.random() * pool.length)];
      await showPlaceOnGlobe(place, { markLocation: true });
    } catch (err) {
      console.error('Surprise me failed:', err);
      showToast('Could not reach the station directory. Please try again.');
    } finally {
      surprising = false;
      btnSurprise.disabled = false;
      btnSurprise.removeAttribute('aria-busy');
    }
  }


  // MapLibre uses the same public architecture as Radio Garden: globe
  // projection, raster imagery tiles, and markers rendered in the map scene.
  // public/_headers allows only this exact version's path; update both together.
  const MAPLIBRE_VERSION = '5.24.0';
  const MAPLIBRE_BASE = `https://cdn.jsdelivr.net/npm/maplibre-gl@${MAPLIBRE_VERSION}/dist`;
  const MAPLIBRE_JS_INTEGRITY = 'sha384-5+cfbwT0iiub6VsQAdn6yz16nr6sDiQoHx6tm4O8OVYXHYOxcffFmCJBL0dgdvGp';
  const MAPLIBRE_CSS_INTEGRITY = 'sha384-uTttxo/aOKbdE5RlD/SPzSDoDmNvGlUYPjONi2MN/b7c9HPSvW07OIuyP7uL6jxK';
  let mapLibrePromise = null;
  let mapLibreGlobePromise = null;

  function loadMapLibre() {
    if (window.maplibregl) return Promise.resolve(window.maplibregl);
    if (mapLibrePromise) return mapLibrePromise;
    if (!document.querySelector('link[data-maplibre]')) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = `${MAPLIBRE_BASE}/maplibre-gl.css`;
      link.integrity = MAPLIBRE_CSS_INTEGRITY;
      link.crossOrigin = 'anonymous';
      link.dataset.maplibre = '';
      document.head.appendChild(link);
    }
    mapLibrePromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = `${MAPLIBRE_BASE}/maplibre-gl.js`;
      script.integrity = MAPLIBRE_JS_INTEGRITY;
      script.crossOrigin = 'anonymous';
      script.onload = () => resolve(window.maplibregl);
      script.onerror = () => reject(new Error('Failed to load MapLibre GL JS'));
      document.head.appendChild(script);
    }).catch((err) => {
      mapLibrePromise = null;
      throw err;
    });
    return mapLibrePromise;
  }

  async function loadMapLibreGlobe() {
    if (mapLibreGlobePromise) return mapLibreGlobePromise;

    // Hoisted so the failure handler below can tear down a half-built globe:
    // otherwise a retry stacks a second map and a second set of listeners.
    let map = null;
    let wrapResizeObserver = null;
    const globeListeners = new AbortController();
    const listenerOptions = { signal: globeListeners.signal };

    mapLibreGlobePromise = (async () => {
      const wrap = $('#globe-wrap');
      const container = $('#globe-3d');
      const tooltip = $('#globe-tooltip');
      const stationsEl = $('#globe-stations');
      wrap.classList.add('is-loading');
      container.innerHTML = '';

      let maplibregl;
      let places;
      try {
        [maplibregl, places] = await Promise.all([loadMapLibre(), getPlaces()]);
      } catch (err) {
        console.error('Failed to load globe:', err);
        wrap.classList.remove('is-loading');
        container.innerHTML = '<div class="empty-state"><p>Failed to load the globe. Please refresh.</p></div>';
        mapLibreGlobePromise = null;
        return;
      }

      // Sort ascending by station count so major radio capitals draw and pick
      // cleanly above 1-station towns in dense regions like Europe or the US.
      const markers = places
        .filter((place) => Array.isArray(place.geo) && place.geo.length === 2)
        .slice()
        .sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0));

      const markerIndexById = new Map();
      const markerByTitleCountry = new Map();
      markers.forEach((place, index) => {
        if (place.id != null) markerIndexById.set(place.id, index);
        if (place.title && place.country) {
          const key = `${place.title.toLocaleLowerCase()}|${place.country.toLocaleLowerCase()}`;
          if (!markerByTitleCountry.has(key)) markerByTitleCountry.set(key, place);
        }
      });

      function resolveStationPlace(station) {
        if (!station) return null;
        if (station.placeId != null && markerIndexById.has(station.placeId)) {
          return markers[markerIndexById.get(station.placeId)];
        }
        if (station.place && station.country) {
          const key = `${String(station.place).toLocaleLowerCase()}|${String(station.country).toLocaleLowerCase()}`;
          return markerByTitleCountry.get(key) || null;
        }
        return null;
      }

      // Shared WebGL2 shader compiler used by all custom globe layers.
      function compileGlobeProgram(gl, vertexSource, fragSource, attributeNames, uniformNames, label) {
        const vertexShader = gl.createShader(gl.VERTEX_SHADER);
        gl.shaderSource(vertexShader, vertexSource);
        gl.compileShader(vertexShader);
        const fragmentShader = gl.createShader(gl.FRAGMENT_SHADER);
        gl.shaderSource(fragmentShader, fragSource);
        gl.compileShader(fragmentShader);
        const program = gl.createProgram();
        gl.attachShader(program, vertexShader);
        gl.attachShader(program, fragmentShader);
        attributeNames.forEach((name, location) => gl.bindAttribLocation(program, location, name));
        gl.linkProgram(program);
        const linked = gl.getProgramParameter(program, gl.LINK_STATUS);
        const log = linked ? '' : [
          gl.getShaderInfoLog(vertexShader), gl.getShaderInfoLog(fragmentShader), gl.getProgramInfoLog(program),
        ].filter(Boolean).join('\n');
        gl.deleteShader(vertexShader);
        gl.deleteShader(fragmentShader);
        if (!linked) {
          gl.deleteProgram(program);
          throw new Error(`${label} shader failed to link: ${log}`);
        }
        const uniforms = {};
        uniformNames.forEach((name) => { uniforms[name] = gl.getUniformLocation(program, name); });
        return { program, uniforms };
      }

      // Compute the real-time UTC subsolar direction vector in MapLibre's unit
      // globe sphere frame: (sin(lng)*cos(lat), sin(lat), cos(lng)*cos(lat)).
      function getSubsolarDirection(date = new Date()) {
        const msPerDay = 86400000;
        const startOfYear = Date.UTC(date.getUTCFullYear(), 0, 0);
        const dayOfYear = (date.getTime() - startOfYear) / msPerDay;
        const gamma = (2 * Math.PI / 365) * (dayOfYear - 1);
        // Spencer Fourier series for solar declination (radians)
        const decl = 0.006918
          - 0.399912 * Math.cos(gamma) + 0.070257 * Math.sin(gamma)
          - 0.006758 * Math.cos(2 * gamma) + 0.000907 * Math.sin(2 * gamma)
          - 0.002697 * Math.cos(3 * gamma) + 0.00148 * Math.sin(3 * gamma);
        const utcHours = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
        const subsolarLngRad = (12 - utcHours) * (Math.PI / 12);
        const cosDecl = Math.cos(decl);
        return [
          Math.sin(subsolarLngRad) * cosDecl,
          Math.sin(decl),
          Math.cos(subsolarLngRad) * cosDecl,
        ];
      }

      // Deep-space starfield behind the transparent MapLibre globe canvas.
      // Redraws only on resize or camera movement, and fades out at high zoom.
      const starsCanvas = $('#globe-stars');
      const starfield = (() => {
        if (!starsCanvas) return { resize() {}, draw() {} };
        const ctx = starsCanvas.getContext('2d');
        if (!ctx) return { resize() {}, draw() {} };
        // Deterministic Mulberry32 PRNG so stars stay crisp and consistent.
        let seed = 0x51a7f1e1;
        const rand = () => {
          seed = (seed + 0x6d2b79f5) | 0;
          let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
        const palette = ['#dbeafe', '#f3f7ee', '#f3f7ee', '#e2f0cb', '#fde6c8'];
        const stars = Array.from({ length: 280 }, () => ({
          x: rand(),
          y: rand(),
          r: 0.45 + Math.pow(rand(), 2.6) * 1.45,
          a: 0.16 + Math.pow(rand(), 1.4) * 0.72,
          color: palette[Math.floor(rand() * palette.length)],
          depth: 0.35 + rand() * 0.65,
        }));
        let width = 0;
        let height = 0;
        let dpr = 1;
        const resize = () => {
          width = wrap.clientWidth || window.innerWidth;
          height = wrap.clientHeight || window.innerHeight;
          dpr = Math.min(window.devicePixelRatio || 1, 2);
          starsCanvas.width = Math.max(1, Math.round(width * dpr));
          starsCanvas.height = Math.max(1, Math.round(height * dpr));
        };
        const draw = (lng = 0, lat = 0, zoom = 1.5) => {
          const opacity = Math.max(0, Math.min(1, (5.2 - zoom) / 1.8));
          starsCanvas.style.opacity = opacity.toFixed(3);
          if (opacity <= 0.005 || !width || !height) return;
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          ctx.clearRect(0, 0, width, height);
          for (let i = 0; i < stars.length; i++) {
            const s = stars[i];
            const px = (((s.x * width - lng * 1.8 * s.depth) % width) + width) % width;
            const py = (((s.y * height + lat * 1.5 * s.depth) % height) + height) % height;
            ctx.globalAlpha = s.a;
            ctx.fillStyle = s.color;
            ctx.beginPath();
            ctx.arc(px, py, s.r, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.globalAlpha = 1;
        };
        resize();
        draw(8, 26, 1.5);
        return { resize, draw };
      })();

      // Real-time astronomical Day/Night terminator overlay on the 3D globe.
      // Projects a lightweight Mercator mesh via MapLibre's projectTile so it
      // hugs the sphere and smoothly fades out as the user zooms into a region.
      function createTerminatorLayer() {
        const COLS = 72;
        const ROWS = 36;
        const verts = new Float32Array((COLS + 1) * (ROWS + 1) * 2);
        let vi = 0;
        for (let r = 0; r <= ROWS; r++) {
          const y = 0.0005 + (r / ROWS) * 0.999;
          for (let c = 0; c <= COLS; c++) {
            verts[vi++] = c / COLS;
            verts[vi++] = y;
          }
        }
        const indices = new Uint16Array(COLS * ROWS * 6);
        let ii = 0;
        for (let r = 0; r < ROWS; r++) {
          for (let c = 0; c < COLS; c++) {
            const a = r * (COLS + 1) + c;
            const b = a + 1;
            const d = a + (COLS + 1);
            const e = d + 1;
            indices[ii++] = a; indices[ii++] = d; indices[ii++] = b;
            indices[ii++] = b; indices[ii++] = d; indices[ii++] = e;
          }
        }

        const fragSource = `#version 300 es
precision highp float;
in vec3 v_sphere;
uniform vec3 u_sun_dir;
uniform float u_fade;
out vec4 fragColor;
void main() {
  if (u_fade <= 0.001) discard;
  float ndotl = dot(normalize(v_sphere), u_sun_dir);
  float night = 1.0 - smoothstep(-0.15, 0.09, ndotl);
  // Subtle warm sunset/sunrise glow right along the solar terminator band.
  float twilight = exp(-pow((ndotl + 0.015) / 0.068, 2.0));
  vec3 nightColor = vec3(0.012, 0.03, 0.085);
  vec3 duskColor = vec3(0.92, 0.44, 0.16);
  float nightAlpha = 0.56 * night * u_fade;
  float duskAlpha = 0.14 * twilight * u_fade;
  vec3 rgb = nightColor * nightAlpha + duskColor * duskAlpha;
  float alpha = clamp(nightAlpha + duskAlpha * 0.5, 0.0, 0.72);
  if (alpha <= 0.001) discard;
  fragColor = vec4(rgb, alpha);
}`;

        return {
          id: 'day-night-terminator',
          type: 'custom',
          renderingMode: '3d',
          enabled: true,
          programs: new Map(),
          sunDir: getSubsolarDirection(),
          lastSunUpdate: Date.now(),
          contextLost: false,

          initGpuResources(gl) {
            this.vbo = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
            gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
            this.ibo = gl.createBuffer();
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
            this.vao = gl.createVertexArray();
            gl.bindVertexArray(this.vao);
            gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
            gl.bindVertexArray(null);
            gl.bindBuffer(gl.ARRAY_BUFFER, null);
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
          },

          resetGpuResources() {
            this.programs.clear();
            this.vao = null;
            this.vbo = null;
            this.ibo = null;
          },

          onAdd(mapInstance, gl) {
            this.map = mapInstance;
            this.initGpuResources(gl);
            const canvas = mapInstance.getCanvas();
            canvas.addEventListener('webglcontextlost', () => {
              this.contextLost = true;
              this.resetGpuResources();
            }, listenerOptions);
            canvas.addEventListener('webglcontextrestored', () => {
              this.contextLost = false;
              this.initGpuResources(gl);
              if (this.map) this.map.triggerRepaint();
            }, listenerOptions);
          },

          onRemove(mapInstance, gl) {
            if (!this.contextLost) {
              this.programs.forEach((entry) => gl.deleteProgram(entry.program));
              if (this.vao) gl.deleteVertexArray(this.vao);
              if (this.vbo) gl.deleteBuffer(this.vbo);
              if (this.ibo) gl.deleteBuffer(this.ibo);
            }
            this.resetGpuResources();
          },

          getProgram(gl, shaderData) {
            const cached = this.programs.get(shaderData.variantName);
            if (cached) return cached;
            const vertSource = `#version 300 es
${shaderData.vertexShaderPrelude}
${shaderData.define}
in vec2 a_pos;
out vec3 v_sphere;
void main() {
  const float TWO_PI = 6.28318530718;
  float lon = a_pos.x * TWO_PI - 3.14159265359;
  float lat = 2.0 * atan(exp(3.14159265359 - a_pos.y * TWO_PI)) - 1.57079632679;
  float cLat = cos(lat);
  v_sphere = vec3(sin(lon) * cLat, sin(lat), cos(lon) * cLat);
  vec4 clip = projectTile(a_pos);
  clip.z -= 0.0003 * clip.w;
  gl_Position = clip;
}`;
            const entry = compileGlobeProgram(
              gl,
              vertSource,
              fragSource,
              ['a_pos'],
              [
                'u_projection_matrix', 'u_projection_fallback_matrix', 'u_projection_tile_mercator_coords',
                'u_projection_clipping_plane', 'u_projection_transition', 'u_sun_dir', 'u_fade',
              ],
              'Terminator layer',
            );
            this.programs.set(shaderData.variantName, entry);
            return entry;
          },

          render(gl, args) {
            if (!this.enabled || this.contextLost || !this.vao) return;
            const zoom = this.map ? this.map.getZoom() : 2;
            const fade = Math.max(0, Math.min(1, (6.8 - zoom) / 2.2));
            if (fade <= 0.001) return;
            const now = Date.now();
            if (now - this.lastSunUpdate > 60000) {
              this.sunDir = getSubsolarDirection(new Date(now));
              this.lastSunUpdate = now;
            }
            let entry;
            try {
              entry = this.getProgram(gl, args.shaderData);
            } catch (err) {
              console.warn('Day/night terminator disabled:', err);
              this.enabled = false;
              return;
            }
            const projection = args.defaultProjectionData;
            const u = entry.uniforms;
            gl.useProgram(entry.program);
            gl.uniformMatrix4fv(u.u_projection_matrix, false, projection.mainMatrix);
            gl.uniformMatrix4fv(u.u_projection_fallback_matrix, false, projection.fallbackMatrix);
            gl.uniform4f(u.u_projection_tile_mercator_coords, ...projection.tileMercatorCoords);
            gl.uniform4f(u.u_projection_clipping_plane, ...projection.clippingPlane);
            gl.uniform1f(u.u_projection_transition, projection.projectionTransition);
            gl.uniform3f(u.u_sun_dir, this.sunDir[0], this.sunDir[1], this.sunDir[2]);
            gl.uniform1f(u.u_fade, fade);
            gl.disable(gl.CULL_FACE);
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
            gl.enable(gl.DEPTH_TEST);
            gl.depthFunc(gl.LEQUAL);
            gl.depthMask(false);
            gl.bindVertexArray(this.vao);
            gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);
            gl.bindVertexArray(null);
            gl.disable(gl.BLEND);
            gl.depthMask(true);
          },
        };
      }

      // 3D elevated great-circle radio signal arc connecting previous -> new
      // tuned station across the globe.
      function createArcLayer() {
        const SEGMENTS = 64;
        const VERTS_PER_SEG = 6;
        // Per vertex: pos(2), alt(1), nextPos(2), nextAlt(1), side(1), t(1) = 8 floats
        const STRIDE = 8;
        const vertexData = new Float32Array(SEGMENTS * VERTS_PER_SEG * STRIDE);
        const ARC_DURATION = 3400;

        function lngLatToUnit(lng, lat) {
          const lr = (lng * Math.PI) / 180;
          const pr = (lat * Math.PI) / 180;
          const cp = Math.cos(pr);
          return [Math.sin(lr) * cp, Math.sin(pr), Math.cos(lr) * cp];
        }

        const fragSource = `#version 300 es
precision highp float;
in float v_side;
in float v_t;
uniform float u_progress;
uniform float u_alpha;
out vec4 fragColor;
void main() {
  if (u_alpha <= 0.001) discard;
  float edge = 1.0 - smoothstep(0.18, 1.0, abs(v_side));
  // Traveling signal head draws the arc in from origin (0) -> destination (1).
  float reveal = 1.0 - smoothstep(u_progress - 0.14, u_progress + 0.02, v_t);
  float pulse = exp(-pow((v_t - u_progress) / 0.11, 2.0));
  float endpoints = smoothstep(0.0, 0.06, v_t) * (1.0 - smoothstep(0.94, 1.0, v_t));
  vec3 lime = vec3(0.78, 0.96, 0.35);
  vec3 amber = vec3(1.0, 0.62, 0.24);
  vec3 baseColor = mix(lime, amber, smoothstep(0.15, 0.9, v_t));
  vec3 color = mix(baseColor, vec3(1.0, 0.96, 0.85), pulse * 0.72);
  float alpha = edge * reveal * (0.42 + 0.58 * pulse) * (0.35 + 0.65 * endpoints) * u_alpha;
  if (alpha <= 0.002) discard;
  fragColor = vec4(color * alpha, alpha);
}`;

        return {
          id: 'radio-arc',
          type: 'custom',
          renderingMode: '3d',
          programs: new Map(),
          active: false,
          startTime: 0,
          vertexCount: 0,
          needsUpload: false,
          contextLost: false,

          isAnimating() {
            if (!this.active) return false;
            if (performance.now() - this.startTime >= ARC_DURATION) {
              this.active = false;
              return false;
            }
            return true;
          },

          launch(fromPlace, toPlace) {
            if (!fromPlace || !toPlace || fromPlace.id === toPlace.id) return;
            if (prefersReducedMotion()) return;
            const a = lngLatToUnit(Number(fromPlace.geo[0]), Number(fromPlace.geo[1]));
            const b = lngLatToUnit(Number(toPlace.geo[0]), Number(toPlace.geo[1]));
            const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
            const omega = Math.acos(dot);
            if (omega < 0.025) return; // Skip tiny local hops (< ~160 km)
            const sinOmega = Math.sin(omega) || 1;
            const peakAlt = Math.max(110000, Math.min(1550000, omega * 780000));

            const pts = new Array(SEGMENTS + 1);
            for (let i = 0; i <= SEGMENTS; i++) {
              const t = i / SEGMENTS;
              const w0 = Math.sin((1 - t) * omega) / sinOmega;
              const w1 = Math.sin(t * omega) / sinOmega;
              const x = a[0] * w0 + b[0] * w1;
              const y = a[1] * w0 + b[1] * w1;
              const z = a[2] * w0 + b[2] * w1;
              const lat = (Math.asin(Math.max(-1, Math.min(1, y))) * 180) / Math.PI;
              const lng = (Math.atan2(x, z) * 180) / Math.PI;
              const m = maplibregl.MercatorCoordinate.fromLngLat({ lng, lat }, 0);
              pts[i] = { x: m.x, y: m.y, alt: Math.sin(t * Math.PI) * peakAlt, t };
            }

            let out = 0;
            const writeVert = (p, q, side, t) => {
              vertexData[out++] = p.x;
              vertexData[out++] = p.y;
              vertexData[out++] = p.alt;
              vertexData[out++] = q.x;
              vertexData[out++] = q.y;
              vertexData[out++] = q.alt;
              vertexData[out++] = side;
              vertexData[out++] = t;
            };
            for (let i = 0; i < SEGMENTS; i++) {
              const p0 = pts[i];
              const p1 = pts[i + 1];
              const p2 = pts[Math.min(SEGMENTS, i + 2)];
              writeVert(p0, p1, -1, p0.t);
              writeVert(p0, p1, 1, p0.t);
              writeVert(p1, i + 1 < SEGMENTS ? p2 : p0, -1, p1.t);
              writeVert(p1, i + 1 < SEGMENTS ? p2 : p0, -1, p1.t);
              writeVert(p0, p1, 1, p0.t);
              writeVert(p1, i + 1 < SEGMENTS ? p2 : p0, 1, p1.t);
            }
            this.vertexCount = out / STRIDE;
            this.startTime = performance.now();
            this.active = true;
            this.needsUpload = true;
            if (this.map) this.map.triggerRepaint();
          },

          initGpuResources(gl) {
            this.vbo = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
            gl.bufferData(gl.ARRAY_BUFFER, vertexData, gl.DYNAMIC_DRAW);
            this.vao = gl.createVertexArray();
            gl.bindVertexArray(this.vao);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, STRIDE * 4, 0);
            gl.enableVertexAttribArray(1);
            gl.vertexAttribPointer(1, 1, gl.FLOAT, false, STRIDE * 4, 8);
            gl.enableVertexAttribArray(2);
            gl.vertexAttribPointer(2, 2, gl.FLOAT, false, STRIDE * 4, 12);
            gl.enableVertexAttribArray(3);
            gl.vertexAttribPointer(3, 1, gl.FLOAT, false, STRIDE * 4, 20);
            gl.enableVertexAttribArray(4);
            gl.vertexAttribPointer(4, 1, gl.FLOAT, false, STRIDE * 4, 24);
            gl.enableVertexAttribArray(5);
            gl.vertexAttribPointer(5, 1, gl.FLOAT, false, STRIDE * 4, 28);
            gl.bindVertexArray(null);
            gl.bindBuffer(gl.ARRAY_BUFFER, null);
          },

          resetGpuResources() {
            this.programs.clear();
            this.vao = null;
            this.vbo = null;
          },

          onAdd(mapInstance, gl) {
            this.map = mapInstance;
            this.initGpuResources(gl);
            const canvas = mapInstance.getCanvas();
            canvas.addEventListener('webglcontextlost', () => {
              this.contextLost = true;
              this.resetGpuResources();
            }, listenerOptions);
            canvas.addEventListener('webglcontextrestored', () => {
              this.contextLost = false;
              this.initGpuResources(gl);
              this.needsUpload = this.active;
              if (this.map) this.map.triggerRepaint();
            }, listenerOptions);
          },

          onRemove(mapInstance, gl) {
            if (!this.contextLost) {
              this.programs.forEach((entry) => gl.deleteProgram(entry.program));
              if (this.vao) gl.deleteVertexArray(this.vao);
              if (this.vbo) gl.deleteBuffer(this.vbo);
            }
            this.resetGpuResources();
          },

          getProgram(gl, shaderData) {
            const cached = this.programs.get(shaderData.variantName);
            if (cached) return cached;
            const vertSource = `#version 300 es
${shaderData.vertexShaderPrelude}
${shaderData.define}
in vec2 a_pos;
in float a_alt;
in vec2 a_next_pos;
in float a_next_alt;
in float a_side;
in float a_t;
uniform vec2 u_viewport;
uniform float u_half_width;
out float v_side;
out float v_t;
void main() {
  // Collapse antimeridian wrap segments when projected onto flat Mercator.
  if (u_projection_transition < 0.99 && abs(a_pos.x - a_next_pos.x) > 0.5) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_side = 0.0;
    v_t = a_t;
    return;
  }
  vec4 p0 = projectTileFor3D(a_pos, a_alt);
  vec4 p1 = projectTileFor3D(a_next_pos, a_next_alt);
  vec2 s0 = (p0.xy / max(abs(p0.w), 0.0001)) * u_viewport;
  vec2 s1 = (p1.xy / max(abs(p1.w), 0.0001)) * u_viewport;
  vec2 delta = s1 - s0;
  float len = length(delta);
  vec2 dir = len > 0.0001 ? delta / len : vec2(1.0, 0.0);
  vec2 perp = vec2(-dir.y, dir.x);
  // Flip tangent direction for the final segment endpoint that points backward.
  float signFlip = a_t >= 0.999 ? -1.0 : 1.0;
  p0.xy += perp * (a_side * signFlip) * u_half_width * 2.0 * p0.w / u_viewport;
  gl_Position = p0;
  v_side = a_side;
  v_t = a_t;
}`;
            const entry = compileGlobeProgram(
              gl,
              vertSource,
              fragSource,
              ['a_pos', 'a_alt', 'a_next_pos', 'a_next_alt', 'a_side', 'a_t'],
              [
                'u_projection_matrix', 'u_projection_fallback_matrix', 'u_projection_tile_mercator_coords',
                'u_projection_clipping_plane', 'u_projection_transition',
                'u_viewport', 'u_half_width', 'u_progress', 'u_alpha',
              ],
              'Arc layer',
            );
            this.programs.set(shaderData.variantName, entry);
            return entry;
          },

          render(gl, args) {
            if (!this.active || this.contextLost || !this.vao || !this.vertexCount) return;
            const elapsed = performance.now() - this.startTime;
            if (elapsed >= ARC_DURATION) {
              this.active = false;
              return;
            }
            if (this.needsUpload) {
              gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
              gl.bufferSubData(gl.ARRAY_BUFFER, 0, vertexData);
              gl.bindBuffer(gl.ARRAY_BUFFER, null);
              this.needsUpload = false;
            }
            let entry;
            try {
              entry = this.getProgram(gl, args.shaderData);
            } catch (err) {
              console.warn('Radio arc layer disabled:', err);
              this.active = false;
              return;
            }
            const progress = Math.min(1.4, (elapsed / 1350) * 1.15);
            const fadeOut = elapsed > 2100 ? Math.max(0, 1 - (elapsed - 2100) / (ARC_DURATION - 2100)) : 1;
            const canvas = this.map.getCanvas();
            const vw = gl.drawingBufferWidth;
            const vh = gl.drawingBufferHeight;
            const pixelScale = vw / (canvas.clientWidth || vw);
            const projection = args.defaultProjectionData;
            const u = entry.uniforms;
            gl.useProgram(entry.program);
            gl.uniformMatrix4fv(u.u_projection_matrix, false, projection.mainMatrix);
            gl.uniformMatrix4fv(u.u_projection_fallback_matrix, false, projection.fallbackMatrix);
            gl.uniform4f(u.u_projection_tile_mercator_coords, ...projection.tileMercatorCoords);
            gl.uniform4f(u.u_projection_clipping_plane, ...projection.clippingPlane);
            gl.uniform1f(u.u_projection_transition, projection.projectionTransition);
            gl.uniform2f(u.u_viewport, vw, vh);
            gl.uniform1f(u.u_half_width, 2.6 * pixelScale);
            gl.uniform1f(u.u_progress, progress);
            gl.uniform1f(u.u_alpha, fadeOut);
            gl.disable(gl.CULL_FACE);
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
            gl.enable(gl.DEPTH_TEST);
            gl.depthFunc(gl.LEQUAL);
            gl.depthMask(false);
            gl.bindVertexArray(this.vao);
            gl.drawArrays(gl.TRIANGLES, 0, this.vertexCount);
            gl.bindVertexArray(null);
            gl.disable(gl.BLEND);
            gl.depthMask(true);
          },
        };
      }

      // Custom WebGL2 layer: hierarchical Atlas-themed radio beacons.
      // All 12,326 places render in one instanced draw, sized by station count
      // and zoom level, with hover highlight, lime selection reticle, and an
      // animated tally-amber sonar beacon for the currently playing city.
      const POINTER_PICK_RADIUS = 7.5;
      const TOUCH_PICK_RADIUS = 20;

      function createMarkerLayer() {
        const quadTemplate = [-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1];

        const INSTANCE_STRIDE = 6;
        const instanceData = new Float32Array(markers.length * INSTANCE_STRIDE);
        markers.forEach((place, index) => {
          const mercator = maplibregl.MercatorCoordinate.fromLngLat(
            { lng: Number(place.geo[0]), lat: Number(place.geo[1]) },
            0,
          );
          const id = index + 1;
          const weight = Math.min(1, Math.log2((Number(place.size) || 1) + 1) / 8);
          const offset = index * INSTANCE_STRIDE;
          instanceData[offset] = mercator.x;
          instanceData[offset + 1] = mercator.y;
          instanceData[offset + 2] = (id & 255) / 255;
          instanceData[offset + 3] = ((id >> 8) & 255) / 255;
          instanceData[offset + 4] = ((id >> 16) & 255) / 255;
          instanceData[offset + 5] = weight;
        });

        function encodePick(place) {
          if (!place) return [0, 0, 0];
          const index = place.id != null && markerIndexById.has(place.id)
            ? markerIndexById.get(place.id)
            : markers.indexOf(place);
          const id = index + 1;
          return id > 0
            ? [(id & 255) / 255, ((id >> 8) & 255) / 255, ((id >> 16) & 255) / 255]
            : [0, 0, 0];
        }

        const PICK_DOWNSCALE = 2;
        const dotFragmentSource = `#version 300 es
precision highp float;
in vec2 v_corner;
flat in vec3 v_pick;
flat in float v_weight;
flat in float v_quad_scale;
flat in float v_hovered;
flat in float v_selected;
flat in float v_playing;
uniform float u_pick_mode;
uniform float u_playing_active;
uniform float u_time;
uniform float u_reduced_motion;
out vec4 fragColor;
void main() {
  float dist = length(v_corner);
  if (dist > 1.0) discard;
  // Bias front-hemisphere beacons slightly toward the camera so they stay
  // crisp above Earth's curvature, with playing/selected/hovered on top.
  float priorityBias = v_playing * 0.0007 + v_selected * 0.00045 + v_hovered * 0.00025 + v_weight * 0.00015;
  gl_FragDepth = clamp(gl_FragCoord.z - 0.0018 - priorityBias, 0.0, 1.0);
  if (u_pick_mode > 0.5) {
    fragColor = vec4(v_pick, 1.0);
    return;
  }

  float r = dist * v_quad_scale;
  float coreScale = 1.0 + v_hovered * 0.25 + v_playing * 0.28;
  float rn = r / coreScale;

  // Soft outer glow + crisp luminous center.
  float halo = exp(-rn * rn * 1.55) * mix(0.26, 0.54, max(v_weight, max(v_hovered, v_playing)));
  float core = 1.0 - smoothstep(0.46, 0.96, rn);

  // Atlas palette: luminous lime for touchable places, tally amber for On Air.
  vec3 limeOuter = mix(vec3(0.24, 0.84, 0.42), vec3(0.68, 0.94, 0.30), v_weight * 0.7);
  vec3 limeCore = mix(vec3(0.78, 0.96, 0.35), vec3(0.95, 1.0, 0.78), 1.0 - smoothstep(0.0, 0.62, rn));
  vec3 normalColor = mix(limeOuter, limeCore, core);

  vec3 hoverColor = mix(vec3(0.78, 0.96, 0.35), vec3(1.0, 1.0, 0.92), core);
  vec3 amberOuter = vec3(1.0, 0.56, 0.18);
  vec3 amberCore = mix(vec3(1.0, 0.62, 0.24), vec3(1.0, 0.92, 0.74), 1.0 - smoothstep(0.0, 0.65, rn));
  vec3 playColor = mix(amberOuter, amberCore, core);

  vec3 dotColor = mix(normalColor, hoverColor, v_hovered * 0.65);
  dotColor = mix(dotColor, playColor, v_playing);

  float alpha = clamp(max(core, halo), 0.0, 1.0);
  vec3 color = dotColor;

  // Hover halo ring
  if (v_hovered > 0.5 && v_selected < 0.5 && v_playing < 0.5) {
    float hRing = 1.0 - smoothstep(0.11, 0.26, abs(r - 1.85));
    color = mix(color, vec3(0.92, 1.0, 0.72), hRing * 0.85);
    alpha = max(alpha, hRing * 0.72);
  }

  // Selected / browsed city lime reticle ring
  if (v_selected > 0.5 && v_playing < 0.5) {
    float sRing = 1.0 - smoothstep(0.12, 0.28, abs(r - 2.35));
    float sGlow = exp(-pow((r - 2.35) / 0.55, 2.0)) * 0.28;
    vec3 ringCol = vec3(0.84, 0.99, 0.48);
    color = mix(color, ringCol, clamp(sRing + sGlow, 0.0, 1.0));
    alpha = max(alpha, max(sRing * 0.95, sGlow));
  }

  // On-Air tally-amber beacon with two staggered expanding sonar waves
  if (v_playing > 0.5) {
    float innerRing = 1.0 - smoothstep(0.13, 0.30, abs(r - 1.95));
    vec3 tallyHi = vec3(1.0, 0.74, 0.42);
    color = mix(color, tallyHi, innerRing * 0.9);
    alpha = max(alpha, innerRing * 0.88);
    if (u_playing_active > 0.5 && u_reduced_motion < 0.5) {
      float p1 = fract(u_time * 0.52);
      float p2 = fract(u_time * 0.52 + 0.5);
      float r1 = mix(1.4, 5.2, p1);
      float r2 = mix(1.4, 5.2, p2);
      float w1 = (1.0 - smoothstep(0.14, 0.42, abs(r - r1))) * pow(1.0 - p1, 1.45);
      float w2 = (1.0 - smoothstep(0.14, 0.42, abs(r - r2))) * pow(1.0 - p2, 1.45);
      float waves = max(w1, w2);
      color = mix(color, vec3(1.0, 0.65, 0.28), waves);
      alpha = max(alpha, waves * 0.85);
    } else {
      float staticRing = 1.0 - smoothstep(0.14, 0.32, abs(r - 3.05));
      color = mix(color, tallyHi, staticRing * 0.7);
      alpha = max(alpha, staticRing * 0.55);
    }
  }

  if (alpha <= 0.002) discard;
  fragColor = vec4(color * alpha, alpha);
}`;

        return {
          id: 'place-markers',
          type: 'custom',
          renderingMode: '3d',
          programs: new Map(),
          pendingPicks: [],
          selectedPick: [0, 0, 0],
          hoveredPick: [0, 0, 0],
          playingPick: [0, 0, 0],
          playingActive: false,
          pickPixels: null,
          pickCacheRadius: 0,
          pickCacheDirty: true,
          contextLost: false,

          initGpuResources(gl) {
            this.quadBuffer = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(quadTemplate), gl.STATIC_DRAW);
            this.instanceBuffer = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
            gl.bufferData(gl.ARRAY_BUFFER, instanceData, gl.STATIC_DRAW);
            gl.bindBuffer(gl.ARRAY_BUFFER, null);
          },

          resetGpuResources() {
            this.programs.clear();
            this.dotVao = null;
            this.quadBuffer = null;
            this.instanceBuffer = null;
            this.pickTexture = null;
            this.pickFramebuffer = null;
            this.pickWidth = 0;
            this.pickHeight = 0;
            this.pickPixels = null;
            this.pickCacheDirty = true;
          },

          onAdd(mapInstance, gl) {
            this.map = mapInstance;
            this.initGpuResources(gl);
            const canvas = mapInstance.getCanvas();
            canvas.addEventListener('webglcontextlost', () => {
              this.contextLost = true;
              this.resetGpuResources();
            }, listenerOptions);
            canvas.addEventListener('webglcontextrestored', () => {
              this.contextLost = false;
              this.initGpuResources(gl);
              if (this.map) this.map.triggerRepaint();
            }, listenerOptions);
          },

          onRemove(mapInstance, gl) {
            if (!this.contextLost) {
              this.programs.forEach((entry) => gl.deleteProgram(entry.program));
              if (this.dotVao) gl.deleteVertexArray(this.dotVao);
              if (this.quadBuffer) gl.deleteBuffer(this.quadBuffer);
              if (this.instanceBuffer) gl.deleteBuffer(this.instanceBuffer);
              if (this.pickTexture) gl.deleteTexture(this.pickTexture);
              if (this.pickFramebuffer) gl.deleteFramebuffer(this.pickFramebuffer);
            }
            this.resetGpuResources();
          },

          invalidatePickCache() {
            this.pickCacheDirty = true;
          },

          sampleCachedPick(point) {
            const scaleX = this.pickScaleX || 1;
            const scaleY = this.pickScaleY || 1;
            const pixelX = Math.min(
              this.pickWidth - 1,
              Math.max(0, Math.round(point.x * scaleX / PICK_DOWNSCALE)),
            );
            const pixelY = Math.min(
              this.pickHeight - 1,
              Math.max(0, this.pickHeight - 1 - Math.round(point.y * scaleY / PICK_DOWNSCALE)),
            );
            const idx = (pixelY * this.pickWidth + pixelX) * 4;
            const pixels = this.pickPixels;
            const id = pixels[idx] | (pixels[idx + 1] << 8) | (pixels[idx + 2] << 16);
            return id > 0 ? markers[id - 1] || null : null;
          },

          getProgram(gl, shaderData) {
            const cached = this.programs.get(shaderData.variantName);
            if (cached) return cached;
            const dotVertexSource = `#version 300 es
${shaderData.vertexShaderPrelude}
${shaderData.define}
in vec2 a_corner;
in vec2 a_center;
in vec3 a_pick;
in float a_weight;
uniform vec2 u_viewport;
uniform float u_pixel_scale;
uniform float u_zoom;
uniform float u_pick_radius;
uniform float u_pick_mode;
uniform vec3 u_selected_pick;
uniform vec3 u_hovered_pick;
uniform vec3 u_playing_pick;
out vec2 v_corner;
flat out vec3 v_pick;
flat out float v_weight;
flat out float v_quad_scale;
flat out float v_hovered;
flat out float v_selected;
flat out float v_playing;
void main() {
  vec4 anchor = projectTile(a_center);
  float hovered = 1.0 - step(0.001, distance(a_pick, u_hovered_pick));
  float selected = 1.0 - step(0.001, distance(a_pick, u_selected_pick));
  float playing = 1.0 - step(0.001, distance(a_pick, u_playing_pick));
  float zoomT = clamp((u_zoom - 1.2) / 7.5, 0.0, 1.0);
  float baseRadius = mix(1.75, 5.0, zoomT) + a_weight * mix(2.65, 3.3, zoomT);
  float quadScale = 1.65;
  quadScale = max(quadScale, hovered * 2.55);
  quadScale = max(quadScale, selected * 3.15);
  quadScale = max(quadScale, playing * 5.6);
  float radiusPx = u_pick_mode > 0.5
    ? max(u_pick_radius, baseRadius + 1.5) * u_pixel_scale
    : baseRadius * quadScale * u_pixel_scale;
  anchor.xy += a_corner * radiusPx * 2.0 * anchor.w / u_viewport;
  gl_Position = anchor;
  v_corner = a_corner;
  v_pick = a_pick;
  v_weight = a_weight;
  v_quad_scale = quadScale;
  v_hovered = hovered;
  v_selected = selected;
  v_playing = playing;
}`;
            const entry = compileGlobeProgram(
              gl,
              dotVertexSource,
              dotFragmentSource,
              ['a_corner', 'a_center', 'a_pick', 'a_weight'],
              [
                'u_projection_matrix', 'u_projection_fallback_matrix', 'u_projection_tile_mercator_coords',
                'u_projection_clipping_plane', 'u_projection_transition', 'u_pick_mode', 'u_viewport',
                'u_pixel_scale', 'u_zoom', 'u_pick_radius', 'u_selected_pick', 'u_hovered_pick',
                'u_playing_pick', 'u_playing_active', 'u_time', 'u_reduced_motion',
              ],
              'Marker layer',
            );
            this.programs.set(shaderData.variantName, entry);
            return entry;
          },

          getDotVao(gl) {
            if (this.dotVao) return this.dotVao;
            this.dotVao = gl.createVertexArray();
            gl.bindVertexArray(this.dotVao);
            gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
            gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
            gl.enableVertexAttribArray(1);
            gl.vertexAttribPointer(1, 2, gl.FLOAT, false, INSTANCE_STRIDE * 4, 0);
            gl.vertexAttribDivisor(1, 1);
            gl.enableVertexAttribArray(2);
            gl.vertexAttribPointer(2, 3, gl.FLOAT, false, INSTANCE_STRIDE * 4, 8);
            gl.vertexAttribDivisor(2, 1);
            gl.enableVertexAttribArray(3);
            gl.vertexAttribPointer(3, 1, gl.FLOAT, false, INSTANCE_STRIDE * 4, 20);
            gl.vertexAttribDivisor(3, 1);
            gl.bindVertexArray(null);
            gl.bindBuffer(gl.ARRAY_BUFFER, null);
            return this.dotVao;
          },

          drawScene(gl, programEntry, args, pickMode, viewportWidth, viewportHeight, pickRadius = POINTER_PICK_RADIUS) {
            const projection = args.defaultProjectionData;
            const uniforms = programEntry.uniforms;
            const canvas = this.map.getCanvas();
            const pixelScale = viewportWidth / (canvas.clientWidth || viewportWidth);
            gl.useProgram(programEntry.program);
            gl.uniformMatrix4fv(uniforms.u_projection_matrix, false, projection.mainMatrix);
            gl.uniformMatrix4fv(uniforms.u_projection_fallback_matrix, false, projection.fallbackMatrix);
            gl.uniform4f(uniforms.u_projection_tile_mercator_coords, ...projection.tileMercatorCoords);
            gl.uniform4f(uniforms.u_projection_clipping_plane, ...projection.clippingPlane);
            gl.uniform1f(uniforms.u_projection_transition, projection.projectionTransition);
            gl.uniform1f(uniforms.u_pick_mode, pickMode);
            gl.uniform2f(uniforms.u_viewport, viewportWidth, viewportHeight);
            gl.uniform1f(uniforms.u_pixel_scale, pixelScale);
            gl.uniform1f(uniforms.u_zoom, this.map ? this.map.getZoom() : 2);
            gl.uniform1f(uniforms.u_pick_radius, pickRadius);
            gl.uniform3f(uniforms.u_selected_pick, ...this.selectedPick);
            gl.uniform3f(uniforms.u_hovered_pick, ...this.hoveredPick);
            gl.uniform3f(uniforms.u_playing_pick, ...this.playingPick);
            gl.uniform1f(uniforms.u_playing_active, this.playingActive ? 1 : 0);
            gl.uniform1f(uniforms.u_time, (performance.now() * 0.001) % 1000);
            gl.uniform1f(uniforms.u_reduced_motion, prefersReducedMotion() ? 1 : 0);
            if (pickMode) {
              gl.disable(gl.BLEND);
              gl.disable(gl.DEPTH_TEST);
            } else {
              gl.enable(gl.BLEND);
              gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
              gl.enable(gl.DEPTH_TEST);
              gl.depthFunc(gl.LEQUAL);
              gl.depthMask(false);
            }
            gl.bindVertexArray(this.getDotVao(gl));
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, markers.length);
            gl.bindVertexArray(null);
            gl.disable(gl.BLEND);
            gl.depthMask(true);
          },

          ensurePickTarget(gl) {
            const width = Math.max(1, Math.floor(gl.drawingBufferWidth / PICK_DOWNSCALE));
            const height = Math.max(1, Math.floor(gl.drawingBufferHeight / PICK_DOWNSCALE));
            if (this.pickFramebuffer && this.pickWidth === width && this.pickHeight === height) return;
            if (this.pickTexture) gl.deleteTexture(this.pickTexture);
            if (this.pickFramebuffer) gl.deleteFramebuffer(this.pickFramebuffer);
            this.pickWidth = width;
            this.pickHeight = height;
            this.pickPixels = null;
            this.pickCacheDirty = true;
            this.pickTexture = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, this.pickTexture);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.bindTexture(gl.TEXTURE_2D, null);
            this.pickFramebuffer = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, this.pickFramebuffer);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.pickTexture, 0);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          },

          resolvePicks(gl, entry, args) {
            const picks = this.pendingPicks;
            this.pendingPicks = [];
            const canvas = this.map.getCanvas();
            const scaleX = gl.drawingBufferWidth / (canvas.clientWidth || canvas.width);
            const scaleY = gl.drawingBufferHeight / (canvas.clientHeight || canvas.height);
            this.pickScaleX = scaleX;
            this.pickScaleY = scaleY;
            this.ensurePickTarget(gl);
            const previousFramebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING);
            const previousViewport = gl.getParameter(gl.VIEWPORT);
            gl.bindFramebuffer(gl.FRAMEBUFFER, this.pickFramebuffer);
            gl.viewport(0, 0, this.pickWidth, this.pickHeight);
            const pixel = new Uint8Array(4);
            const radii = [...new Set(picks.map((pick) => pick.radius))];
            const results = new Map();
            radii.forEach((radius) => {
              gl.clearColor(0, 0, 0, 0);
              gl.clear(gl.COLOR_BUFFER_BIT);
              this.drawScene(gl, entry, args, 1, this.pickWidth, this.pickHeight, radius);
              if (radius === POINTER_PICK_RADIUS) {
                const byteLength = this.pickWidth * this.pickHeight * 4;
                if (!this.pickPixels || this.pickPixels.length !== byteLength) {
                  this.pickPixels = new Uint8Array(byteLength);
                }
                gl.readPixels(0, 0, this.pickWidth, this.pickHeight, gl.RGBA, gl.UNSIGNED_BYTE, this.pickPixels);
                this.pickCacheRadius = radius;
                this.pickCacheDirty = false;
                picks.filter((pick) => pick.radius === radius).forEach((pick) => {
                  results.set(pick, this.sampleCachedPick(pick.point));
                });
                return;
              }
              picks.filter((pick) => pick.radius === radius).forEach((pick) => {
                const pixelX = Math.min(
                  this.pickWidth - 1,
                  Math.max(0, Math.round(pick.point.x * scaleX / PICK_DOWNSCALE)),
                );
                const pixelY = Math.min(
                  this.pickHeight - 1,
                  Math.max(0, this.pickHeight - 1 - Math.round(pick.point.y * scaleY / PICK_DOWNSCALE)),
                );
                gl.readPixels(pixelX, pixelY, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
                const id = pixel[0] | (pixel[1] << 8) | (pixel[2] << 16);
                results.set(pick, id > 0 ? markers[id - 1] || null : null);
              });
            });
            gl.bindFramebuffer(gl.FRAMEBUFFER, previousFramebuffer);
            gl.viewport(previousViewport[0], previousViewport[1], previousViewport[2], previousViewport[3]);
            picks.forEach((pick) => pick.callback(results.get(pick)));
          },

          render(gl, args) {
            if (this.failed || this.contextLost || !this.quadBuffer) return;
            let entry;
            try {
              entry = this.getProgram(gl, args.shaderData);
            } catch (err) {
              this.failed = true;
              setTimeout(() => failGlobe(err));
              return;
            }
            gl.disable(gl.CULL_FACE);
            this.drawScene(gl, entry, args, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
            if (this.pendingPicks.length) this.resolvePicks(gl, entry, args);
          },

          pick(point, callback, radius = POINTER_PICK_RADIUS, key = null) {
            if (!this.pickCacheDirty && this.pickPixels && this.pickCacheRadius === radius) {
              callback(this.sampleCachedPick(point));
              return;
            }
            if (key) this.pendingPicks = this.pendingPicks.filter((pick) => pick.key !== key);
            this.pendingPicks.push({ point, callback, radius, key });
            if (this.map) this.map.triggerRepaint();
          },

          setHovered(place) {
            const next = encodePick(place);
            if (
              next[0] === this.hoveredPick[0]
              && next[1] === this.hoveredPick[1]
              && next[2] === this.hoveredPick[2]
            ) return;
            this.hoveredPick = next;
            if (this.map) this.map.triggerRepaint();
          },

          select(place) {
            this.selectedPick = encodePick(place);
            if (this.map) this.map.triggerRepaint();
          },

          setPlaying(place, active) {
            this.playingPick = encodePick(place);
            this.playingActive = Boolean(place && active);
            if (this.map) this.map.triggerRepaint();
          },
        };
      }

      const terminatorLayer = createTerminatorLayer();
      const arcLayer = createArcLayer();
      const markerLayer = createMarkerLayer();

      // Open on a big, centered globe framed cleanly inside the viewport
      // chrome without tilt-clipping at the bottom.
      const GLOBE_CENTER_LNG = 10;
      const GLOBE_CENTER_LAT = 26;
      const computeInitialZoom = () => {
        const w = container.clientWidth || window.innerWidth;
        const h = container.clientHeight || window.innerHeight;
        const fitDiameter = 0.84 * Math.min(w, h);
        return Math.max(
          1.1,
          Math.log2((fitDiameter * Math.PI * Math.cos((GLOBE_CENTER_LAT * Math.PI) / 180)) / 512),
        );
      };
      const initialZoom = computeInitialZoom();

      const SKY_SATELLITE = {
        'sky-color': 'rgba(4, 7, 14, 0)',
        'horizon-color': '#1d5b96',
        'fog-color': '#081728',
        'sky-horizon-blend': 0.32,
        'horizon-fog-blend': 0.55,
        'fog-ground-blend': 0.28,
        'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 0.68, 5, 0.52, 7.5, 0],
      };
      const SKY_DARK = {
        'sky-color': 'rgba(4, 7, 14, 0)',
        'horizon-color': '#214f3d',
        'fog-color': '#06100d',
        'sky-horizon-blend': 0.3,
        'horizon-fog-blend': 0.5,
        'fog-ground-blend': 0.25,
        'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 0.58, 5, 0.42, 7.5, 0],
      };

      map = new maplibregl.Map({
        container,
        center: [GLOBE_CENTER_LNG, GLOBE_CENTER_LAT],
        zoom: initialZoom,
        minZoom: 0.6,
        maxZoom: 19,
        pitch: 0,
        bearing: 0,
        // Esri's imagery terms require visible attribution on the map itself.
        attributionControl: { compact: false },
        doubleClickZoom: false,
        scrollZoom: true,
        pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
        canvasContextAttributes: { antialias: true, alpha: true },
        style: {
          version: 8,
          projection: { type: 'globe' },
          sources: {
            satellite: {
              type: 'raster',
              tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
              tileSize: 256,
              maxzoom: 19,
              attribution: 'Tiles © Esri and imagery contributors',
            },
            'satellite-labels': {
              type: 'raster',
              tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}'],
              tileSize: 256,
              maxzoom: 19,
            },
            'dark-base': {
              type: 'raster',
              tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}'],
              tileSize: 256,
              maxzoom: 16,
              attribution: 'Tiles © Esri, HERE, Garmin, OpenStreetMap contributors',
            },
            'dark-labels': {
              type: 'raster',
              tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}'],
              tileSize: 256,
              maxzoom: 16,
            },
          },
          layers: [
            {
              id: 'satellite',
              type: 'raster',
              source: 'satellite',
              paint: {
                'raster-brightness-min': 0.02,
                'raster-brightness-max': 0.88,
                'raster-contrast': 0.14,
                'raster-saturation': -0.06,
                'raster-fade-duration': 240,
              },
            },
            {
              id: 'dark-base',
              type: 'raster',
              source: 'dark-base',
              layout: { visibility: 'none' },
              paint: {
                'raster-brightness-min': 0.0,
                'raster-brightness-max': 0.92,
                'raster-contrast': 0.16,
                'raster-fade-duration': 240,
              },
            },
            {
              id: 'satellite-labels',
              type: 'raster',
              source: 'satellite-labels',
              paint: {
                'raster-opacity': ['interpolate', ['linear'], ['zoom'], 3.2, 0, 4.8, 0.48, 7.5, 0.62],
                'raster-fade-duration': 240,
              },
            },
            {
              id: 'dark-labels',
              type: 'raster',
              source: 'dark-labels',
              layout: { visibility: 'none' },
              paint: {
                'raster-opacity': ['interpolate', ['linear'], ['zoom'], 2.4, 0, 4.2, 0.65, 7.0, 0.9],
                'raster-fade-duration': 240,
              },
            },
          ],
          sky: SKY_SATELLITE,
        },
      });
      map.touchZoomRotate.disableRotation();

      const syncStarfield = () => {
        if (!map) return;
        const c = map.getCenter();
        starfield.draw(c.lng, c.lat, map.getZoom());
      };

      map.on('move', () => {
        markerLayer.invalidatePickCache();
        syncStarfield();
      });
      map.on('resize', () => {
        markerLayer.invalidatePickCache();
        starfield.resize();
        syncStarfield();
      });
      // MapLibre's trackResize only listens to window.resize; keep the canvas
      // synced while #globe-wrap transitions beside the docked station panel.
      if (typeof ResizeObserver !== 'undefined') {
        let lastWidth = wrap.clientWidth;
        let lastHeight = wrap.clientHeight;
        wrapResizeObserver = new ResizeObserver(() => {
          const width = wrap.clientWidth;
          const height = wrap.clientHeight;
          if (!map || (width === lastWidth && height === lastHeight)) return;
          lastWidth = width;
          lastHeight = height;
          map.resize();
          starfield.resize();
          syncStarfield();
        });
        wrapResizeObserver.observe(wrap);
      }

      // The style is inline, so this needs no network. 'load' would also wait
      // for map tiles, and a hanging tile server would block every place.
      await map.once('style.load');
      // Place day/night shadow over imagery but below borders/labels & markers.
      map.addLayer(terminatorLayer, 'satellite-labels');
      map.addLayer(arcLayer);
      map.addLayer(markerLayer);
      syncStarfield();

      const selectPlaceMarker = (place) => markerLayer.select(place);

      const totalStations = markers.reduce((total, place) => total + (Number(place.size) || 0), 0);
      $('#globe-stats').textContent = `${markers.length.toLocaleString()} places · ${totalStations.toLocaleString()} stations`;

      const spinButton = $('#globe-spin');
      const dayNightButton = $('#globe-daynight');
      const styleButton = $('#globe-style');
      const resetButton = $('#globe-reset');

      // Single unified animation driver: runs ONLY when auto-spin, On-Air
      // sonar pulse, or a 3D signal arc needs frames (0% GPU when idle).
      let autoRotate = !prefersReducedMotion();
      let hoverPausedSpin = false;
      let rotatingStep = false;
      let playingPlace = null;
      let playingActive = false;
      let animFrame = 0;
      let lastTime = performance.now();

      const updateSpinButton = () => {
        if (!spinButton) return;
        spinButton.setAttribute('aria-pressed', String(autoRotate));
        spinButton.setAttribute('aria-label', autoRotate ? 'Pause auto-spin' : 'Resume auto-spin');
        spinButton.title = autoRotate ? 'Pause auto-spin' : 'Resume auto-spin';
      };
      updateSpinButton();

      const needsAnimation = () => (
        !document.hidden
        && (autoRotate
          || (playingPlace && playingActive && !prefersReducedMotion())
          || arcLayer.isAnimating())
      );

      const tickAnimation = (time) => {
        animFrame = 0;
        if (!map || !needsAnimation()) return;
        const elapsed = Math.min(40, Math.max(0, time - lastTime));
        lastTime = time;
        if (autoRotate && !hoverPausedSpin && !map.isMoving()) {
          const center = map.getCenter();
          rotatingStep = true;
          try {
            map.setCenter([center.lng + elapsed * 0.0014, center.lat]);
          } finally {
            rotatingStep = false;
          }
        } else if ((playingPlace && playingActive && !prefersReducedMotion()) || arcLayer.isAnimating()) {
          map.triggerRepaint();
        }
        animFrame = requestAnimationFrame(tickAnimation);
      };

      const ensureAnimationLoop = () => {
        if (animFrame || !needsAnimation()) return;
        lastTime = performance.now();
        animFrame = requestAnimationFrame(tickAnimation);
      };

      const stopAutoRotate = () => {
        if (!autoRotate) return;
        autoRotate = false;
        updateSpinButton();
      };

      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          if (animFrame) cancelAnimationFrame(animFrame);
          animFrame = 0;
        } else {
          ensureAnimationLoop();
        }
      }, listenerOptions);

      // Sync globe On-Air amber beacon & launch 3D great-circle signal arc
      // whenever playback changes to a new city.
      syncGlobePlayback = (station, active) => {
        const nextPlace = resolveStationPlace(station);
        const prevPlace = playingPlace;
        playingPlace = nextPlace;
        playingActive = Boolean(nextPlace && active);
        markerLayer.setPlaying(nextPlace, playingActive);
        if (nextPlace && active && prevPlace && prevPlace.id !== nextPlace.id) {
          arcLayer.launch(prevPlace, nextPlace);
        }
        ensureAnimationLoop();
      };
      if (currentStation) syncGlobePlayback(currentStation, isPlaying || isLoading);

      // Remember which input started the gesture: a hybrid laptop can tap with
      // a finger and click with a mouse, and only touch needs the big target.
      let lastPointerType = 'mouse';
      container.addEventListener('pointerdown', (event) => {
        lastPointerType = event.pointerType;
        stopAutoRotate();
      }, listenerOptions);

      // Asymmetric wheel zoom: zooming in stays on MapLibre's native scroll
      // handler, which anchors on the cursor even under globe projection, so
      // you dive toward the place beneath the pointer. Zooming out is
      // intercepted in the capture phase (before MapLibre sees it) and eased
      // around the screen center instead — cursor-anchored zoom-out makes the
      // whole globe orbit the pointer, which reads as the globe swinging away.
      container.addEventListener('wheel', (event) => {
        stopAutoRotate();
        if (event.deltaY <= 0) return;
        event.preventDefault();
        event.stopPropagation();
        const lineScale = event.deltaMode === 1 ? 20 : 1;
        const rate = event.ctrlKey ? 0.008 : 0.0022;
        const delta = -event.deltaY * lineScale * rate;
        const zoom = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), map.getZoom() + delta));
        map.easeTo({ zoom, duration: 90, easing: (t) => t });
      }, { passive: false, capture: true, ...listenerOptions });

      const hideHover = () => {
        hoverPausedSpin = false;
        map.getCanvas().style.cursor = '';
        tooltip.classList.add('hidden');
        tooltip.classList.remove('is-on-air');
        markerLayer.setHovered(null);
      };
      map.on('movestart', () => { if (!rotatingStep) hideHover(); });
      map.on('dragstart', hideHover);
      map.on('zoomstart', hideHover);
      map.on('mouseout', hideHover);

      // Keyed picks cap hover at one per frame, and the cached pick buffer
      // avoids GPU readPixels stalls whenever the camera is stationary.
      map.on('mousemove', (event) => {
        if (event.originalEvent.buttons || (!rotatingStep && map.isMoving())) {
          hideHover();
          return;
        }
        const point = event.point;
        markerLayer.pick(point, (place) => {
          hoverPausedSpin = Boolean(place);
          map.getCanvas().style.cursor = place ? 'pointer' : '';
          markerLayer.setHovered(place || null);
          if (!place) {
            tooltip.classList.add('hidden');
            tooltip.classList.remove('is-on-air');
            return;
          }
          const isOnAir = Boolean(playingPlace && playingActive && playingPlace.id === place.id);
          tooltip.classList.toggle('is-on-air', isOnAir);
          const count = Number(place.size) || 0;
          const countLabel = `${count} station${count === 1 ? '' : 's'}`;
          tooltip.innerHTML = `<span class="tooltip-dot" aria-hidden="true"></span>`
            + `<span class="tooltip-place">${escapeHtml(place.title)}</span>`
            + `<span class="tooltip-country">${escapeHtml(place.country)}</span>`
            + `<span class="tooltip-count">${countLabel}</span>`
            + (isOnAir ? '<span class="tooltip-live">On air</span>' : '');
          tooltip.classList.remove('hidden');
          const pad = 8;
          const tipW = tooltip.offsetWidth;
          const tipH = tooltip.offsetHeight;
          const wrapW = wrap.clientWidth;
          const wrapH = wrap.clientHeight;
          let left = point.x + 16;
          if (left + tipW + pad > wrapW) left = point.x - tipW - 16;
          left = Math.max(pad, Math.min(left, wrapW - tipW - pad));
          const top = Math.max(pad, Math.min(point.y - tipH / 2, wrapH - tipH - pad));
          tooltip.style.left = `${left}px`;
          tooltip.style.top = `${top}px`;
        }, POINTER_PICK_RADIUS, 'hover');
      });

      const globeView = $('#view-globe');
      const stationPanelIsStacked = () => window.matchMedia('(max-width: 860px)').matches;

      // Keep the chosen city framed while the station browser opens beside the
      // globe. Resizing first matters on desktop because the side panel changes
      // the map's viewport width.
      const focusPlace = (place, options = {}) => {
        const duration = prefersReducedMotion() ? 0 : options.duration ?? 950;
        const zoom = options.zoom ?? Math.max(4.8, Math.min(7, map.getZoom()));
        stopAutoRotate();
        hideHover();
        requestAnimationFrame(() => {
          map.resize();
          map.flyTo({
            center: place.geo,
            zoom,
            pitch: 0,
            bearing: 0,
            padding: { top: 0, bottom: 0, left: 0, right: 0 },
            essential: true,
            duration,
          });
        });
      };

      const openPlaceStations = (place, options = {}) => {
        hideHover();
        selectPlaceMarker(place);
        globeView.classList.add('has-stations');
        stationsEl.classList.remove('hidden');
        stationsEl.innerHTML = '<div class="loading-placeholder"><div class="loader" aria-label="Loading stations"></div></div>';
        focusPlace(place, options.markLocation ? {
          zoom: Math.max(7.5, Math.min(9.5, map.getZoom())),
        } : {});
        showPlaceStations(place, stationsEl, 'Close', () => {
          globeView.classList.remove('has-stations');
          selectPlaceMarker(null);
          focusPlace(place, { duration: 500 });
        }, {
          scroll: stationPanelIsStacked(),
          onStationSelect: () => {
            selectPlaceMarker(place);
            focusPlace(place, {
              duration: 750,
              zoom: Math.max(7.5, Math.min(9.5, map.getZoom())),
            });
          },
        });
      };
      openGlobePlace = openPlaceStations;
      closeGlobePlace = () => {
        if (stationsEl.classList.contains('hidden')) return;
        const backBtn = stationsEl.querySelector('.back-btn');
        if (backBtn) {
          backBtn.click();
          return;
        }
        const closeToken = {};
        placeStationRequests.set(stationsEl, closeToken);
        stationsEl.classList.remove('is-visible');
        selectPlaceMarker(null);
        const finishClose = () => {
          // Another place was opened while this one was fading out.
          if (placeStationRequests.get(stationsEl) !== closeToken) return;
          stationsEl.classList.add('hidden');
          stationsEl.classList.remove('is-visible');
          stationsEl.removeAttribute('aria-busy');
          stationsEl.innerHTML = '';
          globeView.classList.remove('has-stations');
        };
        if (prefersReducedMotion()) finishClose();
        else setTimeout(finishClose, 240);
      };

      map.on('click', (event) => {
        hideHover();
        const pickRadius = lastPointerType === 'touch' ? TOUCH_PICK_RADIUS : POINTER_PICK_RADIUS;
        markerLayer.pick(event.point, (place) => {
          if (!place) return;
          openPlaceStations(place);
        }, pickRadius);
      });

      await Promise.race([
        map.once('idle'),
        new Promise((resolve) => setTimeout(resolve, 8000)),
      ]);
      // A shader failure during the first frames has already torn the map down.
      if (markerLayer.failed) return;
      wrap.classList.remove('is-loading');

      function zoomBy(delta) {
        stopAutoRotate();
        const zoom = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), map.getZoom() + delta));
        if (prefersReducedMotion()) {
          map.jumpTo({ zoom });
        } else {
          map.easeTo({ zoom, duration: 260 });
        }
      }
      const zoomInButton = $('#globe-zoom-in');
      const zoomOutButton = $('#globe-zoom-out');
      if (zoomInButton) zoomInButton.addEventListener('click', () => zoomBy(1), listenerOptions);
      if (zoomOutButton) zoomOutButton.addEventListener('click', () => zoomBy(-1), listenerOptions);

      if (resetButton) {
        resetButton.addEventListener('click', () => {
          hideHover();
          map.flyTo({
            center: [GLOBE_CENTER_LNG, GLOBE_CENTER_LAT],
            zoom: computeInitialZoom(),
            pitch: 0,
            bearing: 0,
            padding: { top: 0, bottom: 0, left: 0, right: 0 },
            duration: prefersReducedMotion() ? 0 : 850,
          });
        }, listenerOptions);
      }

      if (spinButton) {
        spinButton.addEventListener('click', () => {
          autoRotate = !autoRotate;
          updateSpinButton();
          ensureAnimationLoop();
        }, listenerOptions);
      }

      if (dayNightButton) {
        dayNightButton.addEventListener('click', () => {
          terminatorLayer.enabled = !terminatorLayer.enabled;
          dayNightButton.setAttribute('aria-pressed', String(terminatorLayer.enabled));
          map.triggerRepaint();
        }, listenerOptions);
      }

      let darkAtlasMode = false;
      if (styleButton) {
        styleButton.addEventListener('click', () => {
          darkAtlasMode = !darkAtlasMode;
          styleButton.setAttribute('aria-pressed', String(darkAtlasMode));
          styleButton.setAttribute(
            'aria-label',
            darkAtlasMode ? 'Switch to satellite imagery' : 'Switch to dark map style',
          );
          map.setLayoutProperty('satellite', 'visibility', darkAtlasMode ? 'none' : 'visible');
          map.setLayoutProperty('satellite-labels', 'visibility', darkAtlasMode ? 'none' : 'visible');
          map.setLayoutProperty('dark-base', 'visibility', darkAtlasMode ? 'visible' : 'none');
          map.setLayoutProperty('dark-labels', 'visibility', darkAtlasMode ? 'visible' : 'none');
          map.setSky(darkAtlasMode ? SKY_DARK : SKY_SATELLITE);
        }, listenerOptions);
      }

      ensureAnimationLoop();
    })().catch((err) => {
      failGlobe(err);
      throw err;
    });
    return mapLibreGlobePromise;

    function failGlobe(err) {
      // Let a later call retry instead of reusing a failed globe forever
      mapLibreGlobePromise = null;
      console.error('Failed to start globe:', err);
      // Tear down whatever was built so a retry starts clean.
      globeListeners.abort();
      if (wrapResizeObserver) {
        wrapResizeObserver.disconnect();
        wrapResizeObserver = null;
      }
      openGlobePlace = null;
      closeGlobePlace = null;
      syncGlobePlayback = null;
      if (map) {
        try {
          map.remove();
        } catch {}
        map = null;
      }
      const wrap = $('#globe-wrap');
      if (wrap) wrap.classList.remove('is-loading');
      // Usually no WebGL: say so instead of leaving an empty globe.
      const container = $('#globe-3d');
      if (container) {
        container.innerHTML = '<div class="empty-state"><p>Failed to load the globe. Your browser may not support WebGL.</p></div>';
      }
    }
  }

  // ===== Shared: station list for a place =====
  const placeStationRequests = new WeakMap();

  async function showPlaceStations(place, stationsEl, backLabel, onBack, options = {}) {
    const requestToken = {};
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    placeStationRequests.set(stationsEl, requestToken);
    stationsEl.classList.remove('hidden');
    stationsEl.setAttribute('aria-busy', 'true');

    // Reveal the panel right away so the loading state is visible while fetching.
    if (!stationsEl.classList.contains('is-visible')) {
      requestAnimationFrame(() => {
        if (placeStationRequests.get(stationsEl) !== requestToken) return;
        stationsEl.classList.add('is-visible');
      });
    }

    let stations = [];
    let loadError = null;
    try {
      stations = await getPlaceStations(place.id);
    } catch (err) {
      loadError = err;
    }
    if (placeStationRequests.get(stationsEl) !== requestToken) return;

    stationsEl.classList.remove('hidden');
    const count = stations.length;
    stationsEl.innerHTML = `
      <header class="place-stations-header">
        <div class="place-heading">
          <span class="place-kicker">${escapeHtml(place.country)}</span>
          <h2 class="place-title">${escapeHtml(place.title)}</h2>
          <p class="place-count">${count} station${count === 1 ? '' : 's'} on air</p>
        </div>
        <button class="back-btn icon-btn" type="button" aria-label="${escapeAttr(backLabel)}" title="${escapeAttr(backLabel)}">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </header>
      <div class="place-stations-results stations-list" aria-live="polite"></div>`;

    const results = stationsEl.querySelector('.place-stations-results');
    if (loadError) {
      console.error('Failed to load place stations:', loadError);
      results.innerHTML = `
        <div class="empty-state">
          <p>Failed to load stations. Please try again.</p>
          <span>Check your internet connection and try again</span>
        </div>`;
    } else if (stations.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.innerHTML = '<p>No stations in this place</p>';
      results.appendChild(empty);
    } else {
      appendStationCards(results, stations, undefined, {
        onSelect: options.onStationSelect,
        showOnGlobe: options.showOnGlobe === true,
      });
    }
    stationsEl.setAttribute('aria-busy', 'false');


    stationsEl.querySelector('.back-btn').addEventListener('click', () => {
      const closeToken = {};
      placeStationRequests.set(stationsEl, closeToken);
      stationsEl.classList.remove('is-visible');

      const finishClose = () => {
        if (placeStationRequests.get(stationsEl) !== closeToken) return;
        stationsEl.classList.add('hidden');
        stationsEl.classList.remove('is-visible');
        stationsEl.removeAttribute('aria-busy');
        stationsEl.innerHTML = '';
        onBack();
      };

      if (reducedMotion) finishClose();
      else setTimeout(finishClose, 240);
    });

    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (placeStationRequests.get(stationsEl) !== requestToken) return;
        stationsEl.classList.add('is-visible');
        if (options.scroll) {
          stationsEl.scrollIntoView({
            behavior: reducedMotion ? 'auto' : 'smooth',
            block: 'start',
          });
        }
      });
    });
  }

  // ===== Favorites =====
  function loadFavorites() {
    try {
      const data = localStorage.getItem(FAV_KEY);
      const raw = data ? JSON.parse(data) : {};
      favorites = {};
      Object.values(raw && typeof raw === 'object' ? raw : {}).forEach((f) => {
        // Skip a corrupt entry instead of dropping the whole list.
        if (!f || typeof f !== 'object') return;
        if (f.id) {
          favorites[f.id] = storedStation(f);
        } else if (f.stationuuid) {
          // Migrate a favorite saved by the old Radio Browser version:
          // keep its direct stream URL since Radio Garden uses different ids
          favorites[f.stationuuid] = {
            id: f.stationuuid,
            name: f.name,
            place: '',
            country: f.country || '',
            website: f.homepage || '',
            streamUrl: f.url_resolved,
          };
        }
      });
    } catch {
      favorites = {};
    }
    updateFavCount();
  }

  function saveFavorites() {
    try {
      localStorage.setItem(FAV_KEY, JSON.stringify(favorites));
    } catch {
      showToast('Could not save favorites on this device.');
    }
    updateFavCount();
  }

  function toggleFavorite(station) {
    // Start from what's stored, so a change made in another tab survives.
    loadFavorites();
    const id = station.id;
    if (favorites[id]) {
      delete favorites[id];
      showToast(`Removed "${station.name}" from favorites`);
    } else {
      favorites[id] = storedStation(station);
      showToast(`Added "${station.name}" to favorites`);
    }
    saveFavorites();
    updateFavoriteButtons(id);

    if (activeOverlay === 'favorites') {
      const hadFocus = favoritesList.contains(document.activeElement);
      renderFavorites();
      if (hadFocus) {
        const target = $(`#favorites-list .btn-fav[data-id="${CSS.escape(String(id))}"]`) || $('#favorites-close');
        if (target) target.focus({ preventScroll: true });
      }
    }
  }

  // Another tab changed favorites: pick them up here too.
  window.addEventListener('storage', (e) => {
    if (e.key !== FAV_KEY) return;
    loadFavorites();
    $$('.btn-fav').forEach((btn) => updateFavoriteButtons(btn.dataset.id));
    updatePlayerFavButton();
    if (activeOverlay === 'favorites') renderFavorites();
  });

  function isFavorite(id) {
    return !!favorites[id];
  }

  function updateFavCount() {
    const count = Object.keys(favorites).length;
    favCountBadge.textContent = count;
    favCountBadge.classList.toggle('hidden', count === 0);
  }

  function updateFavoriteButtons(id) {
    const fav = isFavorite(id);
    $$(`.btn-fav[data-id="${CSS.escape(String(id))}"]`).forEach((btn) => {
      const name = btn.dataset.name || 'station';
      btn.classList.toggle('active', fav);
      btn.setAttribute('aria-pressed', String(fav));
      btn.setAttribute('aria-label', fav ? `Remove ${name} from favorites` : `Add ${name} to favorites`);
      btn.setAttribute('title', fav ? 'Remove from favorites' : 'Add to favorites');
      btn.innerHTML = fav
        ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>'
        : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>';
    });

    if (currentStation && currentStation.id === id) {
      updatePlayerFavButton();
    }
  }

  function updatePlayerFavButton() {
    if (!currentStation) return;
    const fav = isFavorite(currentStation.id);
    heartOutline.classList.toggle('hidden', fav);
    heartFilled.classList.toggle('hidden', !fav);
    if (btnFavPlayer) {
      btnFavPlayer.setAttribute('aria-pressed', String(fav));
      btnFavPlayer.setAttribute('aria-label', fav ? `Remove ${currentStation.name} from favorites` : `Add ${currentStation.name} to favorites`);
      btnFavPlayer.setAttribute('title', fav ? 'Remove from favorites' : 'Add to favorites');
    }
  }

  function renderFavorites() {
    const favList = Object.values(favorites);

    if (favList.length === 0) {
      favoritesList.innerHTML = `
        <div class="empty-state">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>
          <p>No favorites yet</p>
          <span>Tap the heart on any station and it will wait for you here.</span>
        </div>`;
      return;
    }

    favoritesList.innerHTML = '';
    appendStationCards(favoritesList, favList);
  }

  // ===== Render Station Rows =====
  // Rows live inside panels now, so the play target is a real <button>: the
  // whole list is reachable and operable from the keyboard.
  function appendStationCards(container, stations, fullList, options = {}) {
    const frag = document.createDocumentFragment();
    // fullList is the complete list (for prev/next beyond what's rendered)
    const playableList = fullList || stations;
    const offset = Number(options.startIndex) || 0;

    stations.forEach((station, i) => {
      const row = document.createElement('div');
      row.className = 'station-row';
      if (currentStation && currentStation.id === station.id && isPlaying) {
        row.classList.add('playing');
      }
      row.dataset.id = station.id;

      const where = [station.place, station.country].filter(Boolean).join(' · ');
      const fav = isFavorite(station.id);
      const ordinal = String(offset + i + 1).padStart(2, '0');
      const showGlobe = options.showOnGlobe !== false && (station.placeId || station.place);

      row.innerHTML = `
        <button class="station-main" type="button" title="${escapeAttr(station.name)}">
          <span class="station-index" aria-hidden="true">${ordinal}</span>
          <span class="station-cue" aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>
          </span>
          <span class="station-body">
            <span class="station-name">${escapeHtml(station.name)}</span>
            <span class="station-where">${escapeHtml(where)}</span>
          </span>
          <span class="now-playing-indicator" aria-hidden="true">
            <span></span><span></span><span></span><span></span>
          </span>
        </button>
        <div class="station-actions">
          ${showGlobe ? `
            <button class="btn-globe" type="button" aria-label="Show ${escapeAttr(station.place || 'station')} on globe" title="Show on globe">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
            </button>` : ''}
          <button class="btn-fav ${fav ? 'active' : ''}" type="button" data-id="${escapeAttr(station.id)}" data-name="${escapeAttr(station.name)}" aria-pressed="${fav}" aria-label="${fav ? `Remove ${escapeAttr(station.name)} from favorites` : `Add ${escapeAttr(station.name)} to favorites`}" title="${fav ? 'Remove from favorites' : 'Add to favorites'}">
            ${
              fav
                ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>'
                : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>'
            }
          </button>
        </div>`;

      row.addEventListener('click', (e) => {
        if (e.target.closest('.btn-fav')) {
          toggleFavorite(station);
          return;
        }

        currentList = playableList;
        currentIndex = playableList.findIndex((s) => s.id === station.id);

        const globeButton = e.target.closest('.btn-globe');
        if (globeButton) {
          // Navigating an already-playing station must not reload its stream.
          if (!currentStation || currentStation.id !== station.id || (!isPlaying && !isLoading)) {
            playStation(station);
          }
          globeButton.disabled = true;
          globeButton.setAttribute('aria-busy', 'true');
          showStationOnGlobe(station)
            .catch((err) => {
              console.error('Failed to open station on globe:', err);
              showToast('The globe could not be loaded. Please try again.');
            })
            .finally(() => {
              globeButton.disabled = false;
              globeButton.removeAttribute('aria-busy');
            });
          return;
        }

        playStation(station);
        if (options.onSelect) options.onSelect(station);
      });

      frag.appendChild(row);
    });

    container.appendChild(frag);
  }

  // ===== Audio Player =====
  let retryCount = 0;
  let triedSnapshotStream = false;
  // Bumped on every station change or cancel so pending timers/retries from a
  // previous request can tell they are stale and bail out.
  let playGeneration = 0;
  let attemptGeneration = 0;
  let playTimer = 0;
  const MAX_RETRIES = 2;
  const STABLE_PLAYBACK_SECONDS = 10;
  // A longer pause than this resumes live instead of from the old buffer.
  const RESUME_BUFFER_MS = 3000;
  let pausedAt = 0;
  let waveAnimationFrame = 0;
  const waveContext = playerWave ? playerWave.getContext('2d') : null;

  function drawPlayerWave(timestamp = 0) {
    if (!waveContext || !playerWave) return;

    const width = playerWave.clientWidth || 120;
    const height = playerWave.clientHeight || 36;
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    const pixelWidth = Math.max(1, Math.round(width * pixelRatio));
    const pixelHeight = Math.max(1, Math.round(height * pixelRatio));
    if (playerWave.width !== pixelWidth || playerWave.height !== pixelHeight) {
      playerWave.width = pixelWidth;
      playerWave.height = pixelHeight;
    }
    waveContext.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    waveContext.clearRect(0, 0, width, height);

    const centers = [height * 0.2, height * 0.5, height * 0.8];
    const cycles = [1.35, 1.7, 2.05];
    const speeds = [1.15, -0.9, 0.7];
    const amplitudes = [height * 0.105, height * 0.09, height * 0.075];
    const opacities = [0.92, 0.72, 0.5];
    const elapsed = timestamp * 0.001;

    waveContext.lineCap = 'round';
    waveContext.lineJoin = 'round';
    for (let line = 0; line < 3; line++) {
      const phase = elapsed * speeds[line];

      waveContext.beginPath();
      waveContext.lineWidth = 1.35;
      waveContext.globalAlpha = opacities[line];
      waveContext.strokeStyle = '#ffffff';
      waveContext.shadowColor = 'rgba(255, 255, 255, 0.55)';
      waveContext.shadowBlur = isPlaying ? 4 : 0;
      for (let x = 0; x <= width; x += 1.5) {
        const progress = x / width;
        const envelope = Math.pow(Math.sin(Math.PI * progress), 0.7);
        const primary = Math.sin(progress * Math.PI * 2 * cycles[line] + phase);
        const detail = Math.sin(progress * Math.PI * 2 * (cycles[line] * 2.35) - phase * 0.65)
          * 0.18;
        const y = centers[line]
          + (primary + detail) * amplitudes[line] * envelope;
        if (x === 0) waveContext.moveTo(x, y);
        else waveContext.lineTo(x, y);
      }
      waveContext.stroke();
    }
    waveContext.globalAlpha = 1;
    waveContext.shadowBlur = 0;
  }

  function animatePlayerWave(timestamp) {
    waveAnimationFrame = 0;
    drawPlayerWave(timestamp);
    if (isPlaying && !prefersReducedMotion()) {
      waveAnimationFrame = requestAnimationFrame(animatePlayerWave);
    }
  }

  function startPlayerWave() {
    if (!waveAnimationFrame) {
      waveAnimationFrame = requestAnimationFrame(animatePlayerWave);
    }
  }

  function stopPlayerWave() {
    if (waveAnimationFrame) cancelAnimationFrame(waveAnimationFrame);
    waveAnimationFrame = 0;
    drawPlayerWave();
  }

  function playStation(station) {
    currentStation = station;
    playGeneration++;
    clearTimeout(playTimer);
    isLoading = true;
    isPlaying = false;
    retryCount = 0;
    triedSnapshotStream = false;
    updatePlayerUI();

    playerBar.classList.remove('hidden');

    attemptPlay(streamUrl(station));

    try {
      localStorage.setItem(LAST_STATION_KEY, JSON.stringify(storedStation(station)));
    } catch {}

    updateMediaSession(station);
  }

  function pausePlayback() {
    if (isLoading) {
      playGeneration++;
      clearTimeout(playTimer);
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      isLoading = false;
      isPlaying = false;
      if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
      updatePlayerUI();
      stopPlayerWave();
      return;
    }
    if (isPlaying) {
      audio.pause();
    }
  }

  function attemptPlay(url) {
    const generation = playGeneration;
    const attempt = ++attemptGeneration;
    clearTimeout(playTimer);
    audio.pause();
    audio.removeAttribute('src');
    audio.load();

    // Small delay to let the audio element reset
    playTimer = setTimeout(() => {
      if (generation !== playGeneration || attempt !== attemptGeneration) return;
      audio.src = url;
      audio.load();

      const playPromise = audio.play();
      if (playPromise !== undefined) {
        playPromise.catch((err) => {
          if (generation !== playGeneration || attempt !== attemptGeneration) return;
          // An unplayable source also fires the audio 'error' event, which
          // owns retries and the snapshot fallback for that case. AbortError
          // means playback was intentionally paused or superseded.
          if (err.name === 'NotSupportedError' || err.name === 'AbortError') return;
          console.warn('Playback attempt failed:', err.message);

          if (err.name === 'NotAllowedError') {
            isLoading = false;
            isPlaying = false;
            updatePlayerUI();
            showToast('Playback was blocked. Tap play to start listening.');
            return;
          }

          if (retryCount < MAX_RETRIES && currentStation) {
            retryCount++;
            console.log(`Retrying playback (${retryCount}/${MAX_RETRIES})...`);
            playTimer = setTimeout(() => {
              if (generation === playGeneration && attempt === attemptGeneration) attemptPlay(url);
            }, 500 * retryCount);
          } else {
            isLoading = false;
            isPlaying = false;
            updatePlayerUI();
            showToast('Failed to play this station. Try another one.');
          }
        });
      }
    }, 100);
  }

  // Load a station into the player, paused. Browsers block autoplay, and Play
  // on a never-loaded station starts it via playStation.
  function cueStation(station, list = [station], index = 0) {
    currentStation = station;
    currentList = list;
    currentIndex = index;
    playerBar.classList.remove('hidden');
    updatePlayerUI();
    drawPlayerWave();
    updateMediaSession(station);
  }

  // Bring back the last station in the player, paused.
  function restoreLastStation() {
    let station = null;
    try {
      station = JSON.parse(localStorage.getItem(LAST_STATION_KEY) || 'null');
    } catch {}
    if (!station || typeof station !== 'object' || !station.id || !station.name) return;
    cueStation(storedStation(station));
  }

  // Links such as /?place=<id>&station=<id> (from the /radio/ pages) open a
  // place on the globe and cue one of its stations. The parameters are
  // dropped from the address bar once read, so a reload starts fresh.
  async function openFromLink() {
    const params = new URLSearchParams(location.search);
    const placeId = params.get('place');
    const stationId = params.get('station');
    if (!placeId) return;
    params.delete('place');
    params.delete('station');
    const query = params.toString();
    history.replaceState(history.state, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);

    try {
      const place = (await getPlaces()).find((candidate) => candidate.id === placeId);
      if (!place) {
        showToast('That place is no longer on the globe.');
        return;
      }
      await showPlaceOnGlobe(place, { markLocation: true });
      if (!stationId) return;
      const stations = await getPlaceStations(place.id);
      const index = stations.findIndex((station) => station.id === stationId);
      if (index === -1) {
        showToast('That station is no longer on air here.');
        return;
      }
      // The listener may already have started something while this loaded.
      if (isPlaying || isLoading) return;
      cueStation(stations[index], stations, index);
    } catch (err) {
      console.error('Opening link failed:', err);
      showToast('Could not reach the station directory. Please try again.');
    }
  }

  function togglePlayPause() {
    if (!currentStation) return;

    if (isPlaying || isLoading) {
      pausePlayback();
    } else if (Date.now() - pausedAt > RESUME_BUFFER_MS) {
      playStation(currentStation);
    } else if (audio.error || audio.ended || !audio.getAttribute('src')) {
      // The last stream failed, ended or was cancelled while loading; play()
      // on it would fail or hang. currentSrc outlives a removed src.
      playStation(currentStation);
    } else {
      isLoading = true;
      updatePlayerUI();
      const generation = playGeneration;
      audio.play().catch((err) => {
        if (generation !== playGeneration || err.name === 'AbortError') return;
        isLoading = false;
        isPlaying = false;
        updatePlayerUI();
        showToast('Playback failed. Try again.');
      });
    }
  }

  function playPrev() {
    if (currentList.length === 0 || currentIndex <= 0) return;
    currentIndex--;
    playStation(currentList[currentIndex]);
  }

  function playNext() {
    if (currentList.length === 0 || currentIndex >= currentList.length - 1) return false;
    currentIndex++;
    playStation(currentList[currentIndex]);
    return true;
  }

  function updatePlayerUI() {
    if (!currentStation) return;

    playerName.textContent = currentStation.name;
    const metaParts = [currentStation.place, currentStation.country].filter(Boolean);
    playerMeta.textContent = metaParts.join(' / ');

    iconPlay.classList.toggle('hidden', isPlaying || isLoading);
    iconPause.classList.toggle('hidden', !isPlaying || isLoading);
    iconLoading.classList.toggle('hidden', !isLoading);
    playerBar.classList.toggle('is-playing', isPlaying);
    playerBar.classList.toggle('is-loading', isLoading);
    btnPlay.setAttribute('aria-label', isLoading ? 'Loading station' : isPlaying ? 'Pause' : 'Play');
    if (btnPrev) btnPrev.disabled = currentList.length === 0 || currentIndex <= 0;
    if (btnNext) btnNext.disabled = currentList.length === 0 || currentIndex < 0 || currentIndex >= currentList.length - 1;

    updatePlayerFavButton();

    $$('.station-row').forEach((row) => {
      row.classList.toggle('playing', row.dataset.id === currentStation.id && isPlaying);
    });

    if (isPlaying) {
      document.title = `${currentStation.name} - OpenRadio`;
    } else {
      document.title = DEFAULT_TITLE;
    }

    if (syncGlobePlayback) {
      syncGlobePlayback(currentStation, isPlaying || isLoading);
    }
  }

  // Schedule another attempt at the current station; false once out of tries.
  // Counts as loading while it waits, so Pause cancels it.
  function reconnect() {
    // Only a stream that really played earns fresh retries, so one that keeps
    // dropping right after it starts cannot loop forever.
    if (audio.currentTime >= STABLE_PLAYBACK_SECONDS) retryCount = 0;
    if (retryCount >= MAX_RETRIES) return false;
    retryCount++;
    console.log(`Stream dropped, retrying (${retryCount}/${MAX_RETRIES})...`);
    isPlaying = false;
    isLoading = true;
    updatePlayerUI();
    stopPlayerWave();
    const generation = playGeneration;
    clearTimeout(playTimer);
    playTimer = setTimeout(() => {
      if (generation === playGeneration) attemptPlay(streamUrl(currentStation));
    }, 500 * retryCount);
    return true;
  }

  // ===== Audio Events =====
  audio.addEventListener('playing', () => {
    isPlaying = true;
    isLoading = false;
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
    updatePlayerUI();
    startPlayerWave();
  });

  audio.addEventListener('pause', () => {
    pausedAt = Date.now();
    isPlaying = false;
    isLoading = false;
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    updatePlayerUI();
    stopPlayerWave();
  });

  audio.addEventListener('waiting', () => {
    isLoading = true;
    updatePlayerUI();
    stopPlayerWave();
  });

  audio.addEventListener('error', async () => {
    if (!currentStation || !audio.getAttribute('src')) return;

    if (reconnect()) return;

    // Last resort: an archived direct stream URL, from the local snapshot if it
    // is already in memory (never download ~10 MB for a single dead stream) or
    // saved with the station.
    if (!currentStation.streamUrl && !triedSnapshotStream) {
      const saved = snapshot && snapshot.byId.get(currentStation.id);
      const archivedUrl = (saved && saved.streamUrl) || currentStation.archivedStreamUrl;
      if (archivedUrl) {
        triedSnapshotStream = true;
        console.log('Falling back to snapshot stream URL...');
        attemptPlay(proxiedStreamUrl(archivedUrl));
        return;
      }
    }

    isPlaying = false;
    isLoading = false;
    updatePlayerUI();
    showToast('Stream unavailable. Try another station.');
  });

  // Live radio has no end: the server closed the connection. Move on to the
  // next station only when this one will not come back.
  audio.addEventListener('ended', () => {
    if (reconnect()) return;
    if (playNext()) return;
    isPlaying = false;
    isLoading = false;
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    updatePlayerUI();
    stopPlayerWave();
  });

  // ===== Volume =====
  function loadVolume() {
    let saved = null;
    try {
      saved = localStorage.getItem(VOL_KEY);
    } catch {}
    const parsed = saved ? parseInt(saved, 10) : NaN;
    const vol = Number.isFinite(parsed) ? Math.min(100, Math.max(0, parsed)) : 80;
    volumeSlider.value = vol;
    audio.volume = vol / 100;
    volumeSlider.style.setProperty('--volume-level', `${vol}%`);
    updateVolumeIcon();
  }

  // iOS fixes media volume at 1; only the hardware buttons change it.
  const canSetVolume = (() => {
    const probe = document.createElement('audio');
    probe.volume = 0.5;
    return probe.volume === 0.5;
  })();
  if (!canSetVolume && volumeSlider) volumeSlider.hidden = true;

  function setVolume(val) {
    audio.volume = val / 100;
    if (val > 0) audio.muted = false;
    try {
      localStorage.setItem(VOL_KEY, val);
    } catch {}
    volumeSlider.style.setProperty('--volume-level', `${val}%`);
    updateVolumeIcon();
  }

  // `muted` works everywhere, including iOS where `volume` is read-only.
  function toggleMute() {
    if (audio.muted || audio.volume === 0) {
      audio.muted = false;
      if (audio.volume === 0) audio.volume = 0.8;
    } else {
      audio.muted = true;
    }
    volumeSlider.value = audio.muted ? 0 : Math.round(audio.volume * 100);
    volumeSlider.style.setProperty('--volume-level', `${volumeSlider.value}%`);
    updateVolumeIcon();
  }

  function updateVolumeIcon() {
    // Called from init(), so a missing icon must not abort startup.
    if (!volIcon || !volMuteIcon) return;
    const muted = audio.muted || audio.volume === 0;
    volIcon.classList.toggle('hidden', muted);
    volMuteIcon.classList.toggle('hidden', !muted);
    if (btnMute) {
      btnMute.setAttribute('aria-pressed', String(muted));
      btnMute.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
      btnMute.setAttribute('title', muted ? 'Unmute' : 'Mute');
    }
  }

  // ===== Media Session API =====
  function updateMediaSession(station) {
    if (!('mediaSession' in navigator)) return;

    navigator.mediaSession.metadata = new MediaMetadata({
      title: station.name,
      artist: [station.place, station.country].filter(Boolean).join(', ') || 'Internet Radio',
      album: 'OpenRadio',
    });

    navigator.mediaSession.setActionHandler('play', () => { if (!isPlaying && !isLoading) togglePlayPause(); });
    navigator.mediaSession.setActionHandler('pause', () => pausePlayback());
    navigator.mediaSession.setActionHandler('previoustrack', () => playPrev());
    navigator.mediaSession.setActionHandler('nexttrack', () => playNext());
  }

  // ===== Toast =====
  let toastTimeout;
  function showToast(message) {
    let toast = $('.toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'toast';
      toast.setAttribute('role', 'status');
      toast.setAttribute('aria-live', 'polite');
      toast.setAttribute('aria-atomic', 'true');
      document.body.appendChild(toast);
    }

    toast.textContent = message;
    toast.classList.add('show');

    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => {
      toast.classList.remove('show');
    }, 2500);
  }

  // ===== Helpers =====
  function escapeHtml(str) {
    if (!str) return '';
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  function escapeAttr(str) {
    if (str == null) return '';
    return String(str).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function prefersReducedMotion() {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  // ===== Event Listeners =====
  function setupEventListeners() {
    // Elements are null-checked before wiring: a browser holding a cached
    // index.html can load the newest app.js and be missing whatever markup
    // is newest, and one unguarded lookup here would abort the whole
    // function, leaving playback, volume, and keyboard shortcuts unwired.
    if (searchTrigger) searchTrigger.addEventListener('click', () => openPalette());
    if (btnSurprise) btnSurprise.addEventListener('click', surpriseMe);
    if (btnFavorites) btnFavorites.addEventListener('click', toggleFavoritesPanel);
    const favoritesCloseBtn = $('#favorites-close');
    if (favoritesCloseBtn) favoritesCloseBtn.addEventListener('click', closeFavorites);
    const paletteCloseBtn = $('#palette-close');
    if (paletteCloseBtn) paletteCloseBtn.addEventListener('click', closePalette);
    if (scrim) scrim.addEventListener('click', closeOverlay);

    if (paletteInput) {
      paletteInput.addEventListener('input', (e) => runPalette(e.target.value));

      paletteInput.addEventListener('keydown', (e) => {
        switch (e.key) {
          case 'ArrowDown':
            e.preventDefault();
            movePaletteSelection(1);
            break;
          case 'ArrowUp':
            e.preventDefault();
            movePaletteSelection(-1);
            break;
          case 'Enter':
            e.preventDefault();
            choosePalette();
            break;
          case 'Escape':
            e.preventDefault();
            closePalette();
            break;
        }
      });
    }

    if (paletteResults) {
      paletteResults.addEventListener('click', (e) => {
        const row = e.target.closest('.palette-row');
        if (row) choosePalette(Number(row.dataset.idx));
      });

      paletteResults.addEventListener('mousemove', (e) => {
        const row = e.target.closest('.palette-row');
        if (!row) return;
        const idx = Number(row.dataset.idx);
        if (idx === paletteIndex) return;
        paletteIndex = idx;
        paletteResults.querySelectorAll('.palette-row').forEach((el) => {
          const active = Number(el.dataset.idx) === paletteIndex;
          el.classList.toggle('active', active);
          el.setAttribute('aria-selected', String(active));
        });
        syncPaletteActiveDescendant();
      });
    }

    if (btnPlay) btnPlay.addEventListener('click', togglePlayPause);
    if (btnPrev) btnPrev.addEventListener('click', playPrev);
    if (btnNext) btnNext.addEventListener('click', playNext);
    if (btnFavPlayer) {
      btnFavPlayer.addEventListener('click', () => {
        if (currentStation) toggleFavorite(currentStation);
      });
    }

    // Find the station you are hearing on the globe.
    if (btnLocate) {
      btnLocate.addEventListener('click', () => {
        if (!currentStation) return;
        btnLocate.disabled = true;
        btnLocate.setAttribute('aria-busy', 'true');
        showStationOnGlobe(currentStation)
          .catch((err) => {
            console.error('Failed to locate station:', err);
            showToast('The globe could not be loaded. Please try again.');
          })
          .finally(() => {
            btnLocate.disabled = false;
            btnLocate.removeAttribute('aria-busy');
          });
      });
    }

    if (volumeSlider) volumeSlider.addEventListener('input', (e) => setVolume(e.target.value));
    if (btnMute) btnMute.addEventListener('click', toggleMute);

    document.addEventListener('keydown', (e) => {
      // Ctrl/Cmd+K opens search from anywhere, including from inside a field.
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        if (activeOverlay === 'palette') closePalette();
        else openPalette();
        return;
      }

      if (e.key === 'Escape') {
        if (activeOverlay) closeOverlay();
        else if (closeGlobePlace) closeGlobePlace();
        return;
      }

      // Keep Tab focus trapped inside the command palette modal.
      if (activeOverlay === 'palette' && e.key === 'Tab') {
        const box = $('#palette-box');
        if (box) {
          const focusables = Array.from(
            box.querySelectorAll('input:not([disabled]), button:not([disabled]):not([tabindex="-1"]), [href], [tabindex]:not([tabindex="-1"])'),
          ).filter((el) => el.offsetParent !== null);
          if (focusables.length) {
            const first = focusables[0];
            const last = focusables[focusables.length - 1];
            const inside = box.contains(document.activeElement);
            if (e.shiftKey) {
              if (!inside || document.activeElement === first) {
                e.preventDefault();
                last.focus();
              }
            } else if (!inside || document.activeElement === last) {
              e.preventDefault();
              first.focus();
            }
          }
        }
        return;
      }

      // Do not fire background shortcuts while an overlay dialog is open.
      if (activeOverlay) return;

      const tag = e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) return;
      // Leave Cmd/Ctrl/Alt combos (find, save, minimize…) to the browser.
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // A focused map pans with the arrow keys; don't also switch stations.
      if ((e.key || '').startsWith('Arrow') && e.target.closest && e.target.closest('.maplibregl-map')) return;

      const key = e.key && e.key.length === 1 ? e.key.toLowerCase() : e.key;
      switch (key) {
        case ' ':
          // Never steal Space from a focused control: it activates buttons.
          if (e.target.closest('button')) return;
          e.preventDefault();
          togglePlayPause();
          break;
        case 'ArrowLeft':
          playPrev();
          break;
        case 'ArrowRight':
          playNext();
          break;
        case 'ArrowUp':
        case 'ArrowDown':
          e.preventDefault();
          if (volumeSlider) {
            // Step from the real volume: muting parks the slider at 0.
            const step = key === 'ArrowUp' ? 5 : -5;
            volumeSlider.value = Math.min(100, Math.max(0, Math.round(audio.volume * 100) + step));
            setVolume(volumeSlider.value);
          }
          break;
        case 'm':
          toggleMute();
          break;
        case '/':
          e.preventDefault();
          openPalette();
          break;
        case 's':
          surpriseMe();
          break;
        case 'f':
          if (currentStation) toggleFavorite(currentStation);
          break;
      }
    });
  }

  // ===== Start =====
  document.addEventListener('DOMContentLoaded', init);
})();
