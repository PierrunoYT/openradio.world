// Generate the /radio/ directory from the snapshot in public/data/: one static
// page per country and per city, so search engines have a page to rank for
// "radio stations in <place>". Each page links into the app with
// /?place=<id>&station=<id>.
//
//   node tools/build-pages.mjs
//
// Writes public/radio/** (replacing it) and public/sitemap-radio.xml.
// tools/snapshot.mjs runs this after every crawl. The output is committed, so
// deploys need no build step.

import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = join(ROOT, 'public');
const DATA_DIR = join(PUBLIC_DIR, 'data');
const OUT_DIR = join(PUBLIC_DIR, 'radio');
const SITEMAP_FILE = join(PUBLIC_DIR, 'sitemap-radio.xml');

const SITE = 'https://openradio.world';
const OG_IMAGE = `${SITE}/assets/og-image.png?v=atlas-2`;
const OG_IMAGE_ALT = 'A globe showing a green dot for every city broadcasting live radio, beside the OpenRadio wordmark';
const LEGAL_CSS = '/legal.css?v=atlas-1';
const DIRECTORY_CSS = '/directory.css?v=directory-1';
const NEARBY_COUNT = 12;
const DESCRIPTION_MAX = 160;

// Device names Windows refuses as file or folder names, whatever the extension.
const RESERVED_NAMES = /^(con|prn|aux|nul|com\d|lpt\d)$/;
// Letters NFKD does not split into a base letter plus accent.
const LETTER_MAP = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', đ: 'd', ð: 'd', ł: 'l', þ: 'th', ı: 'i' };

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

// Country names that read with "the" in a sentence: "in the United States".
const THE_COUNTRY = /^(United |Bailiwick |Collectivity |Federated |Central African |Democratic Republic |Dominican Republic|Republic of |Isle of |Netherlands$|Philippines$|Comoros$|Seychelles$)|Islands$/;

function slugify(text) {
  return String(text)
    .toLowerCase()
    .replace(/[ßæœøđðłþı]/g, (ch) => LETTER_MAP[ch])
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

// JSON inside <script> must not be able to close the element.
function jsonLd(data) {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}

function plural(count, word, many = `${word}s`) {
  return `${count.toLocaleString('en-US')} ${count === 1 ? word : many}`;
}

function truncate(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(' '))}…`;
}

function distanceKm([lon1, lat1], [lon2, lat2]) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
}

function appLink(placeId, stationId) {
  const params = new URLSearchParams({ place: placeId });
  if (stationId) params.set('station', stationId);
  return `/?${params}`;
}

// Group the snapshot into countries -> cities -> stations. Only places with
// at least one station get a page.
function buildDirectory(places, stations) {
  const stationsByPlace = new Map();
  for (const station of stations) {
    if (!stationsByPlace.has(station.placeId)) stationsByPlace.set(station.placeId, []);
    stationsByPlace.get(station.placeId).push(station);
  }

  const countriesByName = new Map();
  for (const place of places) {
    const placeStations = stationsByPlace.get(place.id);
    if (!placeStations || placeStations.length === 0) continue;
    placeStations.sort((a, b) => collator.compare(a.name, b.name) || a.id.localeCompare(b.id));
    if (!countriesByName.has(place.country)) {
      countriesByName.set(place.country, {
        name: place.country,
        phrase: THE_COUNTRY.test(place.country) ? `the ${place.country}` : place.country,
        cities: [],
      });
    }
    countriesByName.get(place.country).cities.push({ place, stations: placeStations });
  }

  const countries = [...countriesByName.values()].sort((a, b) => collator.compare(a.name, b.name));
  const countrySlugs = new Map();
  for (const country of countries) {
    country.slug = slugify(country.name) || 'country';
    if (RESERVED_NAMES.test(country.slug)) country.slug += '-radio';
    if (countrySlugs.has(country.slug)) {
      throw new Error(`Countries "${countrySlugs.get(country.slug)}" and "${country.name}" share the slug "${country.slug}"`);
    }
    countrySlugs.set(country.slug, country.name);

    // Most stations first; ties by name, then id, so output is stable.
    country.cities.sort((a, b) => (
      b.stations.length - a.stations.length
      || collator.compare(a.place.title, b.place.title)
      || a.place.id.localeCompare(b.place.id)
    ));
    country.stationCount = country.cities.reduce((sum, city) => sum + city.stations.length, 0);

    // Same-name cities in one country: the one with the most stations keeps
    // the plain slug, the others get their place id appended.
    const taken = new Set();
    for (const city of country.cities) {
      const base = slugify(city.place.title);
      let slug = base && !RESERVED_NAMES.test(base) && !taken.has(base)
        ? base
        : [base, city.place.id.toLowerCase()].filter(Boolean).join('-');
      if (taken.has(slug)) {
        throw new Error(`Cannot give "${city.place.title}" (${city.place.id}) in ${country.name} a unique slug`);
      }
      taken.add(slug);
      city.slug = slug;
      city.country = country;
      city.path = `/radio/${country.slug}/${slug}/`;
    }
    country.path = `/radio/${country.slug}/`;

    for (const city of country.cities) {
      city.nearby = country.cities
        .filter((other) => other !== city)
        .map((other) => ({ city: other, km: distanceKm(city.place.geo, other.place.geo) }))
        .sort((a, b) => a.km - b.km || collator.compare(a.city.place.title, b.city.place.title))
        .slice(0, NEARBY_COUNT)
        .map((entry) => entry.city);
    }
  }
  return countries;
}

function breadcrumbs(trail) {
  const items = trail.map(({ name, path }, i) => ({
    '@type': 'ListItem',
    position: i + 1,
    name,
    item: `${SITE}${path}`,
  }));
  const nav = trail.map(({ name, path }, i) => (
    i === trail.length - 1
      ? `<li aria-current="page">${escapeHtml(name)}</li>`
      : `<li><a href="${path}">${escapeHtml(name)}</a></li>`
  )).join('');
  return {
    html: `<nav class="crumbs" aria-label="Breadcrumb"><ol>${nav}</ol></nav>`,
    data: { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: items },
  };
}

function renderPage({ path, title, description, trail, body }) {
  const url = `${SITE}${path}`;
  const crumbs = breadcrumbs(trail);
  const t = escapeHtml(title);
  const d = escapeHtml(description);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${t}</title>
  <meta name="description" content="${d}" />
  <link rel="canonical" href="${url}" />
  <meta name="theme-color" content="#070908" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="OpenRadio" />
  <meta property="og:url" content="${url}" />
  <meta property="og:title" content="${t}" />
  <meta property="og:description" content="${d}" />
  <meta property="og:image" content="${OG_IMAGE}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:image:alt" content="${OG_IMAGE_ALT}" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${t}" />
  <meta name="twitter:description" content="${d}" />
  <meta name="twitter:image" content="${OG_IMAGE}" />
  <link rel="icon" href="/assets/icon.svg?v=2" type="image/svg+xml" />
  <link rel="icon" href="/assets/favicon-32.png?v=2" type="image/png" sizes="32x32" />
  <link rel="apple-touch-icon" href="/assets/apple-touch-icon.png?v=2" />
  <link rel="manifest" href="/site.webmanifest" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,600;12..96,700&family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;700&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="${LEGAL_CSS}" />
  <link rel="stylesheet" href="${DIRECTORY_CSS}" />
  <script type="application/ld+json">${jsonLd(crumbs.data)}</script>
</head>
<body>
  <header class="legal-topbar">
    <a class="brand" href="/">
      <img src="/assets/icon.svg" alt="" width="24" height="24" aria-hidden="true" />
      OpenRadio
    </a>
    <a class="back-link" href="/">Open the globe &rarr;</a>
  </header>

  <main class="legal-wrap directory">
    ${crumbs.html}
${body}
  </main>

  <nav class="legal-footer-nav" aria-label="Site">
    <a href="/">Home</a>
    <a href="/radio/">All countries</a>
    <a href="/privacy">Privacy Policy</a>
    <a href="/terms">Terms of Use</a>
    <a href="/disclaimer">Disclaimer</a>
    <a href="https://github.com/PierrunoYT/openradio.world" target="_blank" rel="noopener noreferrer">GitHub</a>
  </nav>
</body>
</html>
`;
}

function placeList(cities) {
  const items = cities.map((city) => (
    `<li><a href="${city.path}">${escapeHtml(city.place.title)}</a><span>${city.stations.length}</span></li>`
  )).join('\n      ');
  return `<ul class="directory-list place-list">
      ${items}
    </ul>`;
}

const HOME = { name: 'Home', path: '/' };
const RADIO = { name: 'Radio by country', path: '/radio/' };

function renderIndex(countries) {
  const stationCount = countries.reduce((sum, c) => sum + c.stationCount, 0);
  const cityCount = countries.reduce((sum, c) => sum + c.cities.length, 0);
  const items = countries.map((country) => (
    `<li><a href="${country.path}">${escapeHtml(country.name)}</a><span>${country.stationCount}</span></li>`
  )).join('\n      ');
  return renderPage({
    path: RADIO.path,
    title: 'Radio Stations by Country — Listen Live | OpenRadio',
    description: truncate(
      `Listen live to ${plural(stationCount, 'radio station')} from ${plural(cityCount, 'city', 'cities')} in ${plural(countries.length, 'country', 'countries')}. Free, no signup.`,
      DESCRIPTION_MAX,
    ),
    trail: [HOME, RADIO],
    body: `    <h1>Radio stations by country</h1>
    <p class="legal-updated">${plural(stationCount, 'station')} &middot; ${plural(countries.length, 'country', 'countries')}</p>
    <p class="lead">Live radio from every corner of the world, free and without signup. Pick a country to see its cities, or <a href="/">spin the globe</a> and click any dot to tune in.</p>
    <ul class="directory-list place-list">
      ${items}
    </ul>`,
  });
}

function renderCountry(country) {
  const cities = plural(country.cities.length, 'city', 'cities');
  const topCities = country.cities.slice(0, 3).map((city) => city.place.title);
  return renderPage({
    path: country.path,
    title: `Radio Stations in ${country.phrase} — Listen Live | OpenRadio`,
    description: truncate(
      `Listen live to ${plural(country.stationCount, 'radio station')} from ${cities} in ${country.phrase}, including ${topCities.join(', ')}. Free, no signup.`,
      DESCRIPTION_MAX,
    ),
    trail: [HOME, RADIO, { name: country.name, path: country.path }],
    body: `    <h1>Radio stations in ${escapeHtml(country.phrase)}</h1>
    <p class="legal-updated">${plural(country.stationCount, 'station')} &middot; ${cities}</p>
    <p class="lead">Listen live to ${plural(country.stationCount, 'radio station')} from across ${escapeHtml(country.phrase)}, free and without signup. Choose a city to see its stations.</p>
    <h2>Cities in ${escapeHtml(country.phrase)}</h2>
    ${placeList(country.cities)}`,
  });
}

function renderCity(city) {
  const { place, stations, country } = city;
  const name = place.title;
  const count = stations.length;
  const sample = stations.slice(0, 3).map((s) => s.name).join(', ');
  const stationItems = stations.map((station) => (
    `<li><a href="${escapeHtml(appLink(place.id, station.id))}">${escapeHtml(station.name)}</a></li>`
  )).join('\n      ');
  const nearby = city.nearby.length
    ? `
    <h2>Nearby in ${escapeHtml(country.phrase)}</h2>
    ${placeList(city.nearby)}`
    : '';
  return renderPage({
    path: city.path,
    title: `Radio Stations in ${name}, ${country.name} — Listen Live | OpenRadio`,
    description: truncate(
      `Listen live to ${plural(count, 'radio station')} from ${name}, ${country.name}: ${sample}${count > 3 ? ' and more' : ''}. Free, no signup.`,
      DESCRIPTION_MAX,
    ),
    trail: [HOME, RADIO, { name: country.name, path: country.path }, { name, path: city.path }],
    body: `    <h1>Radio stations in ${escapeHtml(name)}</h1>
    <p class="legal-updated">${escapeHtml(country.name)} &middot; ${plural(count, 'station')}</p>
    <p class="lead">Listen live to ${plural(count, 'radio station')} broadcasting from ${escapeHtml(name)}, ${escapeHtml(country.name)}, free and without signup. Pick a station to tune in on the OpenRadio globe.</p>
    <p><a class="cta" href="${escapeHtml(appLink(place.id))}">Open ${escapeHtml(name)} on the globe</a></p>
    <h2>Stations in ${escapeHtml(name)}</h2>
    <ul class="directory-list station-list">
      ${stationItems}
    </ul>${nearby}
    <p class="directory-more"><a href="${country.path}">All ${plural(country.cities.length, 'city', 'cities')} in ${escapeHtml(country.phrase)}</a></p>`,
  });
}

function writePage(path, html) {
  const dir = join(PUBLIC_DIR, ...path.split('/').filter(Boolean));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), html);
}

export function buildPages() {
  const places = JSON.parse(readFileSync(join(DATA_DIR, 'places.json'), 'utf8'));
  const stations = JSON.parse(readFileSync(join(DATA_DIR, 'stations.json'), 'utf8'));
  const countries = buildDirectory(places, stations);

  rmSync(OUT_DIR, { recursive: true, force: true });
  const urls = [RADIO.path];
  writePage(RADIO.path, renderIndex(countries));
  let cityCount = 0;
  for (const country of countries) {
    writePage(country.path, renderCountry(country));
    urls.push(country.path);
    for (const city of country.cities) {
      writePage(city.path, renderCity(city));
      urls.push(city.path);
      cityCount++;
    }
  }

  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((path) => `  <url><loc>${SITE}${path}</loc></url>`).join('\n')}
</urlset>
`;
  writeFileSync(SITEMAP_FILE, sitemap);
  console.log(`${countries.length} country pages and ${cityCount} city pages -> public/radio/`);
  console.log(`${urls.length} URLs -> public/sitemap-radio.xml`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  buildPages();
}
