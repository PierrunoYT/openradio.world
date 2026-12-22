// Snapshot the Radio Garden directory into public/data/ so the app can keep
// working from a local copy if the API is ever locked down.
//
//   node tools/snapshot.mjs
//
// Produces:
//   public/data/places.json    — all places: { id, title, country, size, boost, geo }
//   public/data/stations.json  — all stations: { id, name, place, placeId, country,
//                                 website, secure, streamUrl }
//
// The crawl is resumable: progress is checkpointed to tools/.snapshot-progress.json
// after every batch, so rerunning an interrupted run continues where it left off.
// A run that completes cleanly deletes the checkpoint, and one older than
// CHECKPOINT_MAX_AGE_MS is ignored, so old data is never republished as new.
//
// Nothing in public/ is written until the whole crawl looks sane: too many
// failed places, or far fewer stations than the current snapshot, stops the run
// with the old data intact. Pass --force to publish such a result anyway.

import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPages } from './build-pages.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = join(ROOT, 'public', 'data');
const PLACES_FILE = join(DATA_DIR, 'places.json');
const STATIONS_FILE = join(DATA_DIR, 'stations.json');
// Kept outside public/ so the checkpoint is never deployed.
const PROGRESS_FILE = join(ROOT, 'tools', '.snapshot-progress.json');

const API_BASE = 'https://radio.garden/api';
// Cloudflare challenges non-browser user agents; identify as a browser
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';
const CONCURRENCY = 6;
const CHECKPOINT_EVERY = 300;
const CHECKPOINT_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_FAILED_PLACES = 0.01; // share of all places
const MIN_KEPT = 0.9; // share of the current snapshot's stations and streams
const FORCE = process.argv.includes('--force');
// Query parameters that look like a credential or a listener session. Such URLs
// are not published; the app plays those stations through /listen?id= instead.
const CREDENTIAL_PARAM = /[?&](token|api_?key|key|session|sid|auth|password|pass)[^=&]*=/i;
const FETCH_TIMEOUT_MS = 15_000;

mkdirSync(DATA_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function apiFetch(path, attempt = 1) {
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.status === 403 || res.status === 429) {
      if (attempt > 4) throw new Error(`Blocked (${res.status}) on ${path}`);
      const wait = 15000 * attempt;
      console.log(`  rate limited (${res.status}), backing off ${wait / 1000}s...`);
      await sleep(wait);
      return apiFetch(path, attempt + 1);
    }
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status} on ${path}`);
      if (res.status >= 400 && res.status < 500) err.noRetry = true;
      throw err;
    }
    return await res.json();
  } catch (err) {
    if (err.noRetry || attempt > 4) throw err;
    await sleep(3000 * attempt);
    return apiFetch(path, attempt + 1);
  }
}

// Resolve the listen redirect to the station's real stream URL
async function resolveStream(id, attempt = 1, method = 'HEAD') {
  try {
    const res = await fetch(`${API_BASE}/ara/content/listen/${id}/channel.mp3`, {
      method,
      redirect: 'manual',
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => {});
    if ((res.status === 405 || res.status === 501) && method === 'HEAD') {
      return resolveStream(id, attempt, 'GET');
    }
    if (res.status === 403 || res.status === 429) {
      if (attempt > 4) return null;
      await sleep(15000 * attempt);
      return resolveStream(id, attempt + 1, method);
    }
    if (res.status >= 300 && res.status < 400) {
      return res.headers.get('location');
    }
    return null;
  } catch {
    if (attempt > 4) return null;
    await sleep(3000 * attempt);
    return resolveStream(id, attempt + 1, method);
  }
}

// Run tasks over items with a fixed number of workers
async function pool(items, worker) {
  let next = 0;
  const runners = Array.from({ length: CONCURRENCY }, async () => {
    while (next < items.length) {
      const i = next++;
      await worker(items[i], i);
    }
  });
  await Promise.all(runners);
}

function loadProgress() {
  const fresh = { startedAt: Date.now(), donePlaces: [], stations: {} };
  if (!existsSync(PROGRESS_FILE)) return fresh;
  try {
    const saved = JSON.parse(readFileSync(PROGRESS_FILE, 'utf8'));
    // Checkpoints from before startedAt existed count as expired.
    if (Date.now() - saved.startedAt < CHECKPOINT_MAX_AGE_MS) return saved;
    console.log('Ignoring an expired checkpoint; starting a full crawl.');
  } catch {}
  return fresh;
}

function writeFileAtomic(filePath, content) {
  const tmpPath = `${filePath}.tmp`;
  writeFileSync(tmpPath, content);
  renameSync(tmpPath, filePath);
}

function saveProgress(progress) {
  writeFileAtomic(PROGRESS_FILE, JSON.stringify(progress));
}

// Stop a broken crawl (blocked, or the API changed) from replacing good data.
function assertPublishable(problem) {
  if (!FORCE) throw new Error(`${problem} Nothing in public/ was changed; rerun, or pass --force to publish anyway.`);
  console.warn(`${problem} Publishing anyway (--force).`);
}

function checkAgainstCurrent(all, withStream) {
  if (all.length === 0) assertPublishable('The crawl found no stations.');
  if (!existsSync(STATIONS_FILE)) return;
  const current = JSON.parse(readFileSync(STATIONS_FILE, 'utf8'));
  const currentWithStream = current.filter((s) => s.streamUrl).length;
  if (all.length < current.length * MIN_KEPT) {
    assertPublishable(`Only ${all.length} stations, down from ${current.length}.`);
  }
  if (withStream < currentWithStream * MIN_KEPT) {
    assertPublishable(`Only ${withStream} resolved streams, down from ${currentWithStream}.`);
  }
}

async function main() {
  console.log('=== Phase 1: places ===');
  const placesData = await apiFetch('/ara/content/places');
  const places = placesData.data.list
    .filter((p) => p.title && p.country)
    .map((p) => ({ id: p.id, title: p.title, country: p.country, size: p.size, boost: !!p.boost, geo: p.geo }));
  console.log(`${places.length} places`);

  const progress = loadProgress();
  const donePlaces = new Set(progress.donePlaces);
  const stations = progress.stations; // id -> station record

  console.log('=== Phase 2: stations per place ===');
  const todo = places.filter((p) => !donePlaces.has(p.id));
  console.log(`${todo.length} places to crawl (${donePlaces.size} already done)`);
  let crawled = 0;
  let failedPlaces = 0;

  await pool(todo, async (place) => {
    try {
      const data = await apiFetch(`/ara/content/page/${place.id}/channels`);
      (data.data.content || []).forEach((block) => {
        (block.items || []).forEach((item) => {
          const page = item.page;
          if (!page || page.type !== 'channel') return;
          const id = page.url.split('/').pop();
          stations[id] = {
            id,
            name: page.title,
            place: place.title,
            placeId: place.id,
            country: page.country ? page.country.title : place.country,
            website: page.website || '',
            secure: !!page.secure,
            streamUrl: stations[id] ? stations[id].streamUrl : null,
          };
        });
      });
      donePlaces.add(place.id);
    } catch (err) {
      failedPlaces++;
      console.log(`  FAILED place ${place.title}: ${err.message}`);
    }
    crawled++;
    if (crawled % CHECKPOINT_EVERY === 0) {
      progress.donePlaces = [...donePlaces];
      saveProgress(progress);
      console.log(`  ${crawled}/${todo.length} places, ${Object.keys(stations).length} stations so far`);
    }
  });

  progress.donePlaces = [...donePlaces];
  saveProgress(progress);
  console.log(`${Object.keys(stations).length} stations collected`);
  if (failedPlaces > places.length * MAX_FAILED_PLACES) {
    assertPublishable(`${failedPlaces} of ${places.length} places failed.`);
  }

  console.log('=== Phase 3: resolve stream URLs ===');
  const unresolved = Object.values(stations).filter((s) => !s.streamUrl);
  console.log(`${unresolved.length} streams to resolve`);
  let resolved = 0;

  await pool(unresolved, async (station) => {
    station.streamUrl = await resolveStream(station.id);
    resolved++;
    if (resolved % (CHECKPOINT_EVERY * 4) === 0) {
      saveProgress(progress);
      console.log(`  ${resolved}/${unresolved.length} streams resolved`);
    }
  });

  saveProgress(progress);

  const all = Object.values(stations).map((s) => (
    s.streamUrl && CREDENTIAL_PARAM.test(s.streamUrl) ? { ...s, streamUrl: null } : s
  ));
  const withStream = all.filter((s) => s.streamUrl).length;
  checkAgainstCurrent(all, withStream);
  writeFileAtomic(PLACES_FILE, JSON.stringify(places, null, 2) + '\n');
  writeFileAtomic(STATIONS_FILE, JSON.stringify(all, null, 2) + '\n');

  // Allowlist of stream hosts for the mixed-content proxy (functions/listen.js),
  // including https:// hosts so http -> https redirects stay allowed.
  const streamHosts = new Set();
  for (const s of all) {
    if (!s.streamUrl || !/^https?:\/\//i.test(s.streamUrl)) continue;
    try {
      streamHosts.add(new URL(s.streamUrl).host);
    } catch {}
  }
  writeFileAtomic(join(DATA_DIR, 'stream-hosts.json'), JSON.stringify([...streamHosts].sort(), null, 2) + '\n');

  // The crawl finished cleanly: clear the checkpoint so the next run starts
  // from scratch and picks up added, removed and changed stations. The
  // checkpoint only survives an interrupted or partly failed run.
  if (failedPlaces === 0) {
    rmSync(PROGRESS_FILE, { force: true });
    console.log('Crawl complete; checkpoint deleted, so the next run starts fresh.');
  } else {
    saveProgress(progress);
  }

  console.log('=== Done ===');
  console.log(`${places.length} places -> public/data/places.json`);
  console.log(`${all.length} stations (${withStream} with resolved stream URLs) -> public/data/stations.json`);
  console.log(`${streamHosts.size} stream hosts -> public/data/stream-hosts.json`);

  console.log('=== Phase 4: /radio/ pages ===');
  buildPages();
}

main().catch((err) => {
  console.error('Snapshot failed:', err);
  process.exit(1);
});
