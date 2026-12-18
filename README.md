# JJTrains Local

Self-hosted mirror of the Realtime Trains site under the JJTrains brand: embeds live Traksy maps for train headcodes, delivers berth-watch alerts as an installable mobile/desktop PWA, and serves cached snapshots with on-demand live page capture. No npm dependencies, no build step.

- Repository: <https://github.com/notmacroops/JJtrains>
- Render URL: <https://jjtrains.onrender.com> (free Docker web service, see [Deploying](#deploying))
- Everything sits at the repository root: `server.mjs`, `package.json`, `Dockerfile`, `assets/`, `snapshots/`

## Speed and page cleanup

Mirrored pages load only from the app server — the browser never fetches upstream page assets:

- `sanitizeHtml()` in `server.mjs` strips the upstream ad/consent stack before a page is sent or cached: the Quantcast CMP container (`qc-cmp2-container`, which lands as an unstyled block at the top of the page and caused the giant blank gap when `cmp.inmobi.com` is slow or blocked), consent/ad iframes, ad slot boxes (`.ad-unit`, `.ad-wrapper`), third-party script and preload tags, ad bootstrap inline scripts, tracking pixels, and the inline `padding-bottom: 90px` on `<body>` that reserved space for the sticky ad. The RTT theme setter and all local `/assets/js/*` scripts stay.
- `send()` compresses text responses with Brotli or gzip when the browser accepts it and caches the encoded buffers in memory (app.css drops from 528 KB to ~50 KB, app.js from 426 KB to ~118 KB). HTML is rewritten/compressed once per distinct page body via in-memory caches.
- Stale cached live pages use stale-while-revalidate: a cached page older than `RTT_PAGE_TTL_MS` is answered immediately with `x-rtt-local-mirror: live-stale` while one background headless capture refreshes it. Only a page with no cache entry blocks on Chrome; the result is visible on the next request (`live-cache`).
- Result on `/search/simple/gb-nr:LBG` (fresh profile): 21 requests / ~260 KB, all from the app server, DOMContentLoaded ~0.2 s and load ~0.25 s with no failed requests. The original page made 76 requests / ~1.4 MB across 24 hosts.

## Run

```sh
node server.mjs
```

Open http://localhost:3000. Node 20 or newer is required.

The server binds to `0.0.0.0` by default so it works behind a reverse proxy or on a hosting platform. Use `http://localhost:3000` locally.

## Routes

| Route | What it serves |
| --- | --- |
| `/` | Home page |
| `/search`, `/search/detailed/:crs` | Departure boards and station search |
| `/service/:uid/:date/detailed` | Detailed train service |
| `/traksy?headcode=1S41&uid=W12705&date=2026-12-18` | Embedded Traksy live map for a service |
| `/sw.js` | Service worker for notification clicks and PWA install (scope `/`) |
| `/manifest.webmanifest` (also `/manifest.json`) | Web app manifest: `JJTrains Local`, standalone, start URL `/traksy`, 192/512 icons |
| `/__health` | JSON health and cache status |
| `POST /__capture` | Save an HTML snapshot (`name`, `html`) |

Headcodes on service headers and service rows link to `/traksy`. The server resolves the train's current map area from the live service page and opens Traksy at that position; if it cannot resolve, it falls back to Traksy's headcode board, then the live map home.

## Berth watch (embedded map)

On `/traksy`, tap or click any berth on the embedded Traksy map to open the watch picker, then press **Notify me when a train appears here**.

- A watch fires when the berth becomes occupied, or when a different headcode replaces the current one. Delay suffixes such as `+4` do not re-alert.
- Alerts show an in-page toast (and the tab title flashes `●` if the tab is hidden), play one short two-note chime when sound is on, vibrate on Android where supported, and send a device notification when permission is granted. Chimes are bounded (under one second), replace any previous chime, and never loop.
- The **Sound on / Sound off** button in the Watches panel footer mutes or unmutes alert chimes immediately, stops any chime in progress, and persists under `rtt.traksy.sound.v1`. Every headless capture and test browser launches with `--mute-audio`.
- Granted alerts use `ServiceWorkerRegistration.showNotification` on phones/tablets and installed PWAs (mobile UA or standalone display), with a per-berth `tag` so a newer train replaces the older alert, an icon, vibration, and `data.url`. Tapping the notification focuses an open `/traksy` tab and highlights that berth, or opens `/traksy...#rtt-watch=<id>`; the page consumes the hash on load.
- Desktop browsers use `new Notification` with the same per-berth tag. If neither path is available the toast still shows.
- The **Watches** button in the header shows the active count and opens a panel listing each watched berth with its current state and a **Remove** button. On phones this panel and the picker are bottom sheets.
- Watched berths are outlined in cyan on the map. Tapping one again reopens the picker to stop watching.
- Watches are saved in `localStorage` under `rtt.traksy.watches.v1` and restored on the next visit. Each entry stores `{ id, mapKey, berthKey, mapLabel, addedAt }`.
- Notification permission is only requested when you press the notify button, and the watch is added first. If permission is dismissed, the Watches panel footer shows **Enable alerts**. If permission is blocked or unavailable, the watch still works and in-page toasts carry the alert.

### Mobile notifications and PWA

- **Android Chrome / Edge / Samsung Internet (browser tab or installed PWA):** allow notifications on the first watch; alerts arrive through the service worker and vibrate the phone.
- **iPhone / iPad:** iOS 16.4+ delivers web notifications only to web apps added to the Home Screen (**Share → Add to Home Screen**), then opened from the icon. In a normal Safari tab the alerts stay in-page (toast plus title flash). The picker note tells you when a Home Screen install is needed.
- **Install as an app:** `/manifest.webmanifest` sets `name: JJTrains Local`, `short_name: JJTrains`, `start_url: /traksy`, `display: standalone`, theme/background `#051619`, and 192/512 px icons. Mirrored pages and `/traksy` carry the manifest, theme-color, Apple mobile web app meta and apple-touch-icon tags.
- **Secure context:** system notifications and service workers require `https://` or `http://localhost`. On Render (or any HTTPS host/tunnel) this is automatic; plain `http://<lan-ip>` on a phone still loads the map and watches, and falls back to in-page toasts, chime, title flash and vibration (Android), with a note explaining the HTTPS/localhost requirement.
- `/sw.js` is served from scope `/` with `no-store` so it never pins stale pages or map data; it only handles install/activate and notification clicks.

### Responsive layout

`/traksy` fills the viewport with `100dvh` and safe-area insets (`env(safe-area-inset-*)`), prevents double-tap zoom on controls, and keeps 40 px touch targets on phones.

- **≤ 640 px:** header wraps into a compact brand/service row plus full-width action buttons; the watch picker and Watches panel become fixed bottom sheets, scroll internally when tall, and shift up by the current toast height via `--rtt-toast-space` so alerts never cover their buttons. Works down to 320 px and at 360×740 / 390×844.
- **641–960 px:** header splits into two rows with the status strip below; picker and panel stay anchored to the berth inside the map wrapper.
- **> 960 px:** single-row header; picker and panel are absolutely positioned beside the selected berth.
- **Short landscape (max-height 520 px):** status strip hides and spacing compacts so the map stays usable (tested at 844×390).
- `prefers-reduced-motion` disables toast/sheet transitions.

The wrapper proxies `/traksy-bridge.js`, `/locations`, `/live`, `/live/*` and WebSocket upgrades on `/ws/*` to Traksy, rewriting its HTML so the map runs same-origin inside the iframe.

## JJTrains branding

The wordmark and monogram are built from the copied Rift Soft Bold logo font (`cache/assets/fonts/riftsoft-bold-webfont.woff`) with the same rail underline motif as the original site:

- `assets/svg/jjtrains_logo_large_white_dark.svg` — full **JJTrains** wordmark (used in the `/traksy` header)
- `assets/svg/jjtrains_logo_white_dark.svg` — **JJT** monogram (used in the compact top bar)
- `assets/svg/rtt_logo_*.svg` — same marks placed on the original asset paths so mirrored pages pick them up through their existing CSS
- `assets/img/favicon/jjtrains-favicon.svg`, `jjtrains-favicon-64.png`, `jjtrains-favicon-128.png`, `jjtrains-favicon-192.png`, `jjtrains-favicon-512.png`, plus overrides at the original `favicon-*` paths
- `rewriteHtml()` swaps visible brand strings (`Realtime Trains` → `JJTrains`, `RTT+` → `JJ+`, logo labels), strips the upstream ad/consent stack, and injects the favicon, manifest, theme-color and Apple web-app tags plus a small style block that fits the marks into the existing `.logo` slots and hides any leftover `.qc-cmp2-container` / ad boxes.

Local files under `assets/` shadow anything fetched into `cache/assets/`. `cache/` is generated at runtime and not committed (see `.gitignore`).

## Live capture

Cached snapshots and pages (`snapshots/`, `cache/`) serve immediately. For uncached pages, the server uses headless Chrome/Chromium to capture the live page on demand; stale pages are served at once and refreshed in the background. If no browser is found, cached content still serves; `/__health` reports `"liveCapture": false`.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `CHROME_PATH` | auto-detected | Path to Chrome/Chromium/Edge binary |
| `CHROME_NO_SANDBOX` | `1` when running as root | Adds `--no-sandbox --disable-dev-shm-usage` for containers |
| `RTT_PAGE_TTL_MS` | `600000` | Page cache lifetime before a background refresh (stale entries still serve instantly) |
| `TRAKSY_RESOLVE_CACHE_MS` | `30000` | Traksy position lookup cache |

## Deploying

### Render (free, Docker)

Import the GitHub repo `notmacroops/JJtrains` as a Web Service on Render:

| Setting | Value |
| --- | --- |
| Name | `jjtrains` → `https://jjtrains.onrender.com` |
| Branch | `main` |
| Root Directory | empty (repo root) |
| Runtime / Language | Docker |
| Instance Type | Free |
| Health Check Path | `/__health` |
| Environment variables | none required |

The Dockerfile (`node:22-bookworm-slim` + `chromium`) sets `CHROME_PATH=/usr/bin/chromium` and `CHROME_NO_SANDBOX=1`; the server reads `PORT` from the platform. Free instances use 512 MB RAM, get 750 instance hours per workspace per month, spin down after 15 idle minutes and wake in about a minute on the next request. The filesystem is ephemeral: `cache/` is rebuilt on demand and `snapshots/` comes from the repo.

### Any Node 20+ host

```sh
npm start
```

or

```sh
node server.mjs
```

Works on a VPS, Railway, Fly.io, Coolify, Pterodactyl, etc. The process needs a writable directory for `cache/` and `snapshots/` (the server creates them if missing). Set `PORT` if the platform requires it; most platforms inject `PORT` automatically. For live capture on Linux, install Chromium (`apt install chromium` or `chromium-browser`) or set `CHROME_PATH`.

### Docker

```sh
docker build -t jjtrains-local .
docker run -p 3000:3000 jjtrains-local
```

The included `Dockerfile` installs Chromium and sets the sandbox flags automatically.

### Static hosts

`server.mjs` is required: it injects Traksy links into served pages, proxies the embedded map, and runs the `/traksy` embed. Pure static file hosting (nginx, GitHub Pages) will serve the pages but cannot provide the `/traksy` embed route or live capture.

## Layout

- `server.mjs` — HTTP server, page rewriting/sanitizing, compression, live capture with stale-while-revalidate, Traksy embed, berth watch, responsive `/traksy` shell, `/sw.js` and `/manifest.webmanifest`
- `package.json` — `npm start` and Node engine (`>=20`)
- `Dockerfile` — Node 22 + Chromium image for Render or any container host
- `assets/` — site CSS/JS plus the JJTrains marks and favicons that shadow upstream paths
- `snapshots/` — bundled fallback HTML pages
- `cache/` — generated at runtime: cached live pages, fonts, images, Traksy location index (not committed)
