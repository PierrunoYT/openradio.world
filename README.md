# 📻 OpenRadio

**A free internet radio player for listening to worldwide radio stations — right in your browser.**

No accounts, no ads, no tracking. Just open and listen.

![License](https://img.shields.io/badge/license-MIT-blue.svg)
![Dependencies](https://img.shields.io/badge/dependencies-MapLibre-brightgreen.svg)
![Build](https://img.shields.io/badge/build-none_needed-brightgreen.svg)

**GitHub:** [https://github.com/PierrunoYT/openradio.world](https://github.com/PierrunoYT/openradio.world)

---

## Features

- **Thousands of stations in 12,000+ cities** worldwide via the [Radio Garden](https://radio.garden/) API
- **The globe is the app** — A MapLibre globe with tiled satellite imagery and a glowing green dot for every broadcasting city fills the screen and never goes away; spin, zoom, and click a dot to tune in
- **One search for everything** — `Ctrl`/`⌘ K` opens a command palette that ranks cities, countries, and stations together, so finding a place and finding a station are the same gesture
- **Surprise me** — Drops you into a real city somewhere on Earth at random
- **Station panel** — Choosing a city docks its stations beside the globe while the camera flies there, so you never lose your place
- **Favorites** — Save stations locally (persisted in localStorage), reopen them in a sheet over the globe, and keep them in sync across open tabs
- **Picks up where you left off** — The last station you played is back in the player, paused, on your next visit
- **Full Audio Player** — Play/pause, previous/next, volume, mute, and an animated three-line waveform while a station plays
- **Media Session Integration** — Controls appear in your OS notification area and lock screen
- **Keyboard Shortcuts** — Navigate and control playback without touching the mouse
- **Responsive Design** — Works on desktop, tablet, and mobile, including safe-area support for notched phones
- **Installable PWA** — Web app manifest with full icon set, so it can be added to your home screen or dock
- **Country and city pages** — A static page per country and per city under `/radio/` lists its stations for search engines and links straight into the app (`/?place=<id>&station=<id>`)
- **"Atlas" Theme** — Glass chrome floating over the globe: lime marks what you can touch, tally amber marks what is on air, and every number is monospace; Bricolage Grotesque + Inter + JetBrains Mono typography
- **No Build Step** — Plain HTML, CSS, and JavaScript; MapLibre loads from a pinned CDN release
- **Stream Retry Logic** — Automatic retries when a stream fails to start

## Getting Started

### Serve It Locally

The deployed site lives in `public/`. Opening `public/index.html` straight
from disk (`file://`) does not work: browsers block the local `data/` snapshot
fetches. Serve `public/` with any static file server:

```bash
# Python
python -m http.server 8000 --directory public

# Node.js (npx, no install needed)
npx serve public

# PHP
php -S localhost:8000 -t public
```

Then visit `http://localhost:8000`.

To run the Pages Functions (`/api`, `/listen`) locally too, use Wrangler; it
reads `wrangler.toml` and serves on port 8788:

```bash
npx wrangler pages dev
```

## Keyboard Shortcuts

| Key | Action |
|---|---|
| `Ctrl`/`⌘` + `K` | Open search — works from anywhere, including inside a field |
| `/` | Open search |
| `Esc` | Close search, the favorites sheet, or the globe info panel |
| `↑` `↓` `↵` | Move through and pick search results |
| `Space` | Play / Pause |
| `←` | Previous station |
| `→` | Next station |
| `↑` | Volume up |
| `↓` | Volume down |
| `M` | Mute / Unmute |
| `S` | Surprise me — tune in somewhere at random |
| `F` | Toggle favorite |

Single-key shortcuts are ignored while `Ctrl`, `⌘`, or `Alt` is held, so
browser shortcuts like find (`Ctrl`/`⌘` + `F`) still work. When the globe has
keyboard focus, the arrow keys pan it instead.

## Project Structure

```
OpenRadio/
├── public/               # Everything deployed to Cloudflare Pages
│   ├── assets/           # Brand icons, OG link-preview image
│   ├── data/             # Local places, stations, and stream-host snapshots
│   ├── index.html        # App structure, layout, and SEO/social meta
│   ├── style.css         # Dark theme styling and responsive design
│   ├── app.js            # Application logic, API calls, audio player
│   ├── privacy.html      # Privacy Policy
│   ├── terms.html        # Terms of Use
│   ├── disclaimer.html   # Disclaimer
│   ├── 404.html          # Not-found page
│   ├── legal.css         # Shared styling for the legal pages
│   ├── directory.css     # Extra styling for the /radio/ pages
│   ├── radio/            # Generated country and city pages (tools/build-pages.mjs)
│   ├── _headers          # Cloudflare Pages security headers (CSP, framing, referrer)
│   ├── site.webmanifest  # PWA manifest (installable app)
│   ├── robots.txt        # Crawler rules
│   ├── sitemap.xml       # Sitemap index for search engines
│   ├── sitemap-pages.xml # Home and legal pages (hand-maintained)
│   └── sitemap-radio.xml # /radio/ pages (generated)
├── functions/            # Pages Functions: restricted API and audio proxies
├── tools/                # snapshot.mjs crawls into public/data/; build-pages.mjs generates public/radio/
├── wrangler.toml         # Pages config: deploys public/
└── README.md             # This file
```

### Refreshing the snapshot

`public/data/places.json`, `public/data/stations.json`, and the `/listen`
allowlist `public/data/stream-hosts.json` are generated by crawling the Radio
Garden directory:

```bash
node tools/snapshot.mjs
```

The crawl checkpoints its progress to `tools/.snapshot-progress.json`, so an
interrupted run resumes where it stopped. A run that finishes cleanly deletes
the checkpoint, and one older than three days is ignored, so the next run is a
full refresh.

If more than 1% of places fail, or the crawl finds over 10% fewer stations or
streams than the current snapshot, it stops without touching `public/`. Pass
`--force` to publish that result anyway.

A finished crawl then regenerates the `/radio/` country and city pages and
`public/sitemap-radio.xml` from the new snapshot. To rebuild them alone (for
example after changing the page template), run:

```bash
node tools/build-pages.mjs
```

The generated pages are committed, so deploys need no build step. Cloudflare
Pages allows 20,000 files per site on the Free plan; the pages take about
12,500 of them.

## Technology

- **HTML5 Audio** for stream playback
- **Radio Garden API** — the (unofficial) API behind the radio.garden globe
- **Cloudflare Pages Functions** — same-origin JSON and mixed-content audio proxies
- **CSS Grid & Flexbox** for layout
- **CSS Custom Properties** for theming
- **Media Session API** for OS-level media controls
- **localStorage** for favorites, volume, and the last-played station
- **MapLibre GL JS** — globe projection, with a custom WebGL marker layer and GPU id-buffer picking
- **Esri World Imagery** — tiled satellite imagery that increases in detail while zooming
- **Vanilla JavaScript** — no frameworks, no transpilers, no bundlers

## API

OpenRadio uses the internal API behind [Radio Garden](https://radio.garden/), the interactive globe of live radio:

On the deployed HTTPS site, JSON requests pass through a restricted same-origin
Cloudflare Pages Function at `/api`. Plain-HTTP local development uses the
bundled directory snapshots directly, because Radio Garden does not provide
browser CORS access and `python -m http.server` cannot run Pages Functions.

| Endpoint | Purpose |
|---|---|
| `/api/ara/content/places` | All places (cities) with country, coordinates, and station count |
| `/api/ara/content/page/{placeId}/channels` | Stations in a place |
| `/api/search?q=...` | Search stations and places |
| `/listen?id={channelId}` | Follows Radio Garden's `listen/{channelId}/channel.mp3` redirect and streams the audio |
| `/listen?url={streamUrl}` | Streams a snapshot URL; only hosts in `data/stream-hosts.json` are allowed |

> **⚠️ Unofficial API:** The Radio Garden API is **not official** — it is the internal, undocumented API behind radio.garden. It is not affiliated with, endorsed by, or supported by Radio Garden, and it **may be changed, restricted, or removed at any time without notice**. If that happens, parts of OpenRadio may stop working until the app is updated. The `/api` proxy only permits the three JSON endpoints listed above, and `/listen` only fetches Radio Garden's listen redirect or snapshot stream hosts. Both refuse browser requests coming from other sites.
>
> If you run into any problems, please report them via [GitHub Issues](https://github.com/PierrunoYT/openradio.world/issues) or email [pierrebruno@hotmail.ch](mailto:pierrebruno@hotmail.ch).

On the deployed site, live playback goes through `/listen?id=…`, which follows
Radio Garden's `listen` redirect server-side so streams resolve to their current
URL. Snapshot playback uses its archived direct URL, with plain-HTTP streams
routed through `/listen?url=…` (HTTPS streams play directly). Local development
plays the snapshot's stream URLs directly with no proxy; only stations without a
stored stream URL, such as favorites saved on the live site, fall back to Radio
Garden's `listen` URL.

## Browser Support

Any modern browser with HTML5 Audio support:

- Chrome / Edge 80+
- Firefox 78+
- Safari 14+
- Opera 67+

> **Note:** Some radio streams may not work in all browsers due to codec support (e.g., HLS streams). The vast majority of stations use MP3 or AAC which work everywhere.

## Support & Issues

Found a bug, a broken station, or something that stopped working (e.g., after a
Radio Garden API change)? Please contact us directly by opening a
[GitHub Issue](https://github.com/PierrunoYT/openradio.world/issues) — that is
the fastest way to get help. You can also reach us by email at
[pierrebruno@hotmail.ch](mailto:pierrebruno@hotmail.ch).

## Contributing

Contributions are welcome! Feel free to:

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/my-feature`)
3. Commit your changes (`git commit -m "Add my feature"`)
4. Push to the branch (`git push origin feature/my-feature`)
5. Open a Pull Request

## License

This project is licensed under the [MIT License](LICENSE).

---

**OpenRadio** — Free Forever.
