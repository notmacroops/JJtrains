import http from 'node:http';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(__dirname, '..');
const SOURCE_ASSET_DIR = path.join(WORKSPACE, 'rea-realtimetrains', 'assets');
const LOCAL_ASSET_DIR = path.join(__dirname, 'assets');
const ASSET_ROOTS = [LOCAL_ASSET_DIR, SOURCE_ASSET_DIR];
const SNAPSHOT_DIR = path.join(__dirname, 'snapshots');
const CACHE_DIR = path.join(__dirname, 'cache');
const ASSET_CACHE_DIR = path.join(CACHE_DIR, 'assets');
const PAGE_CACHE_DIR = path.join(CACHE_DIR, 'pages');
const STATIONS_PATH = path.join(CACHE_DIR, 'ajax_search_stations.json');
const LIVE_ORIGIN = 'https://www.realtimetrains.co.uk';
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PAGE_TTL_MS = Number(process.env.RTT_PAGE_TTL_MS || 10 * 60 * 1000);
const MAX_CAPTURES = 2;
const CAPTURE_TIMEOUT_MS = 45000;
// A challenge page that never resolves within this window means the host's IP
// is stuck at Turnstile; stop the capture early and let the fallback answer.
const CAPTURE_STALL_MS = Number(process.env.RTT_CAPTURE_STALL_MS || 9000);
const CAPTURE_BREAKER_MS = Number(process.env.RTT_CAPTURE_BREAKER_MS || 2 * 60 * 1000);
const CAPTURE_DISABLED = process.env.RTT_CAPTURE_DISABLED === '1';
const CAPTURE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';
const CAPTURE_PROFILE_DIR = path.join(CACHE_DIR, 'chrome-profiles');
const TRAKSY_ORIGIN = 'https://traksy.uk';
const TRAKSY_LOCATIONS_PATH = path.join(CACHE_DIR, 'traksy-locations.bin');
const TRAKSY_MAPLOC_PATH = path.join(CACHE_DIR, 'traksy-maplocations.json');
// Map-area lookup for /traksy uses a tighter freshness window than ordinary
// cached pages: a 10-minute-old position can already be on the next map.
const TRAKSY_PAGE_MAX_AGE_MS = 120 * 1000;
const TRAKSY_RESOLVE_CACHE_MS = 30 * 1000;
const TRAKSY_MIRROR_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36';
const TRAKSY_LIVE_HTML_TTL_MS = 5 * 60 * 1000;

fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
fs.mkdirSync(ASSET_CACHE_DIR, { recursive: true });
fs.mkdirSync(PAGE_CACHE_DIR, { recursive: true });

const stations = loadStations();

function loadStations() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATIONS_PATH, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error('[jjtrains] stations seed unavailable:', err.message);
    return [];
  }
}

const CHROME_PATH = findChrome();
// Containers and root shells usually cannot use Chrome's setuid sandbox;
// CHROME_NO_SANDBOX=1 forces the container-friendly flags on any host.
const NO_SANDBOX = process.env.CHROME_NO_SANDBOX === '1' || (typeof process.getuid === 'function' && process.getuid() === 0);

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft\\Edge\\Application\\msedge.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const ALIASES = [
  [/^\/assets\/css\/app-[0-9a-f]+\.css$/i, 'css/app.css'],
  [/^\/assets\/css\/pages-index-[0-9a-f]+\.css$/i, 'css/pages-index.css'],
  [/^\/assets\/js\/app-[0-9a-f]+\.js$/i, 'js/app.js'],
  [/^\/assets\/js\/hp-randstn-[0-9a-f]+\.js$/i, 'js/hp-randstn.js'],
  [/^\/assets\/js\/login-[0-9a-f]+\.js$/i, 'js/login.js'],
  [/^\/assets\/js\/newsletter-[0-9a-f]+\.js$/i, 'js/newsletter.js'],
  [/^\/assets\/js\/train-[0-9a-f]+\.js$/i, 'js/train.js'],
];

const ROUTE_FILES = new Map([
  ['/', 'home.html'],
  ['/search', 'search.html'],
  ['/search/', 'search.html'],
  ['/search/detailed', 'search-detailed.html'],
  ['/search/detailed/', 'search-detailed.html'],
  ['/about', 'about.html'],
  ['/about/', 'about.html'],
  ['/about/developer', 'about-developer.html'],
  ['/about/developer/', 'about-developer.html'],
  ['/help', 'help.html'],
  ['/help/', 'help.html'],
  ['/help/sources', 'help-sources.html'],
  ['/help/sources/', 'help-sources.html'],
  ['/plus', 'plus.html'],
  ['/plus/', 'plus.html'],
  ['/search/vehiclesearch', 'vehiclesearch.html'],
  ['/search/vehiclesearch/', 'vehiclesearch.html'],
  ['/search/fleetsearch', 'fleetsearch.html'],
  ['/search/fleetsearch/', 'fleetsearch.html'],
]);

const EXTRA_HTML = new Map([
  ['/auth/login', noticePage('Sign-in is not wired in the local mirror', 'The real site redirects to accounts.realtimetrains.com. This local mirror keeps the anonymous view: /oauth2/userinfo returns 401 and the front-end uses the anonymous history range.')],
  ['/auth/logout', noticePage('Signed out', 'The local mirror has no account session.')],
]);

function noticePage(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} | JJTrains (local mirror)</title><style>body{font-family:system-ui,Segoe UI,sans-serif;background:#f4f6f8;color:#17212b;margin:0;padding:48px 20px}main{max-width:680px;margin:0 auto;background:#fff;border:1px solid #dde3e8;border-radius:12px;padding:28px 32px;box-shadow:0 8px 30px rgba(0,0,0,.06)}h1{margin-top:0;font-size:24px}p{line-height:1.55;overflow-wrap:anywhere}a{color:#0b63ce}</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${body}</p><p><a href="/">Back to home</a></p></main></body></html>`;
}

function resolveCrs(raw) {
  if (!raw) return null;
  const text = String(raw).trim();
  if (!text) return null;
  if (/^[A-Za-z]{3}$/.test(text) && stations.some((s) => s.crs === text.toUpperCase())) return text.toUpperCase();
  const lower = text.toLowerCase();
  // Exact names come first: parentheses in a real name can look like a CRS
  // (e.g. "Heathrow Airport Terminal 4 (Bus)" whose CRS is HWF, not BUS).
  const exact = stations.find((s) => s.description.toLowerCase() === lower);
  if (exact) return exact.crs;
  const paren = text.match(/\(([A-Za-z]{3})\)\s*$/);
  if (paren) {
    const code = paren[1].toUpperCase();
    const target = stations.find((s) => s.crs === code);
    if (target) {
      const base = text.slice(0, paren.index).trim().toLowerCase();
      if (base && (base === target.description.toLowerCase() || target.description.toLowerCase().includes(base))) return code;
    }
  }
  const starts = stations.filter((s) => s.description.toLowerCase().startsWith(lower));
  if (starts.length === 1) return starts[0].crs;
  const includes = stations.filter((s) => s.description.toLowerCase().includes(lower));
  if (includes.length === 1) return includes[0].crs;
  return null;
}

const TRAKSY_INJECT_BLOCK = String.raw`<!-- rtt-traksy-link -->
<style id="rtt-traksy-style">
  #servicetitle .header a.rtt-traksy-link{color:#2cc5db;text-decoration:none;cursor:pointer}
  #servicetitle .header a.rtt-traksy-link:hover{color:#6fe3f2;text-decoration:underline;text-underline-offset:3px}
  #servicetitle .header a.rtt-traksy-link:focus-visible{color:#6fe3f2;text-decoration:underline;text-underline-offset:3px;outline:1px solid #2cc5db;outline-offset:4px}
  a.service .tid{color:#2cc5db;cursor:pointer}
  a.service:hover .tid{color:#6fe3f2;text-decoration:underline;text-underline-offset:2px}
  a.service .tid:focus-visible{color:#6fe3f2;outline:1px solid #2cc5db;outline-offset:2px}
  body .top-bar-container .top-bar .logo-container.rtt-brand-cluster{display:flex;align-items:center;gap:14px;width:auto;min-width:0;max-width:none;height:52px;margin-left:0;padding:0;background:none}
  .logo-container.rtt-brand-cluster > a:not(.rtt-brand-swap){display:flex;align-items:center;flex:0 0 auto;line-height:0}
  body .top-bar-container .top-bar .logo-container.rtt-brand-cluster .logo{display:block;width:5.5rem;height:2rem;background-size:contain;background-position:left center;background-repeat:no-repeat}
  .rtt-brand-swap{flex:0 0 auto;display:inline-flex;align-items:center;gap:9px;padding:4px 11px 4px 6px;border:1px solid rgba(230,230,230,.28);background:#041215;color:#fefefe;text-decoration:none;font-family:urania,"Helvetica Neue",Helvetica,Arial,sans-serif;font-size:13.5px;font-weight:700;line-height:1;letter-spacing:.09em;text-transform:uppercase;white-space:nowrap;cursor:pointer;transition:background-color .15s ease,border-color .15s ease,color .15s ease}
  .rtt-brand-swap img{display:block;flex:0 0 auto;width:28px;height:28px}
  .rtt-brand-swap:hover{border-color:#2cc5db;background:rgba(44,197,219,.12);color:#fff}
  .rtt-brand-swap:active{background:rgba(44,197,219,.2)}
  .rtt-brand-swap:focus-visible{outline:2px solid #2cc5db;outline-offset:3px}
  @media (min-width:40em){
    body.large-logo .top-bar-container .top-bar .logo-container.rtt-brand-cluster{height:auto;padding:2rem 0}
    body.large-logo .top-bar-container .top-bar .logo-container.rtt-brand-cluster .logo{width:16.125rem;height:3.75rem}
  }
  @media (max-width:639.98px){
    body .top-bar-container .top-bar .logo-container.rtt-brand-cluster{gap:10px}
    .rtt-brand-swap{gap:7px;padding:4px 9px 4px 5px;font-size:12px}
    .rtt-brand-swap img{width:24px;height:24px}
    body .top-bar-container .top-bar .logo-container.rtt-brand-cluster .logo{width:4.75rem;height:1.75rem}
  }
</style>
<script id="rtt-traksy-script">
(function () {
  if (window.__rttTraksyWired) return;
  window.__rttTraksyWired = true;
  var HEADCODE = /^[0-9][A-Z0-9]{3}$/;
  var SERVICE_PATH = new RegExp('^/service/([^/]+)/([0-9]{4}-[0-9]{2}-[0-9]{2})(?:/|$)');
  var SERVICE_HREF = new RegExp('/service/([^/]+)/([0-9]{4}-[0-9]{2}-[0-9]{2})');
  function traksyHref(headcode, uid, date, back) {
    var q = 'headcode=' + encodeURIComponent(headcode) + '&uid=' + encodeURIComponent(uid);
    if (date) q += '&date=' + encodeURIComponent(date);
    if (back) q += '&back=' + encodeURIComponent(back);
    return '/traksy?' + q;
  }
  function serviceRouteInfo() {
    var m = location.pathname.match(SERVICE_PATH);
    if (!m) return null;
    var uid = m[1];
    try { uid = decodeURIComponent(uid); } catch (e) {}
    return { uid: uid, date: m[2] };
  }
  function currentBack() {
    var p = location.pathname;
    try { p = decodeURIComponent(p); } catch (e) {}
    return p + location.search;
  }
  function wireSwap() {
    var container = document.querySelector('.logo-container');
    if (!container) return null;
    var existing = container.querySelector('.rtt-brand-swap');
    if (existing) return existing;
    var logoLink = container.querySelector('a');
    if (!logoLink) return null;
    container.classList.add('rtt-brand-cluster');
    var a = document.createElement('a');
    a.className = 'rtt-brand-swap';
    a.id = 'rtt-swap-traksy';
    a.href = '/traksy';
    a.title = 'Switch to the live Traksy map';
    a.setAttribute('aria-label', 'Switch to Traksy live map');
    var img = document.createElement('img');
    img.src = '/assets/img/traksy-logo.svg';
    img.alt = '';
    img.width = 28;
    img.height = 28;
    var text = document.createElement('span');
    text.textContent = 'Traksy';
    a.appendChild(img);
    a.appendChild(text);
    container.insertBefore(a, logoLink);
    return a;
  }
  function wireServiceHeader() {
    var info = serviceRouteInfo();
    if (!info) return;
    var header = document.querySelector('#servicetitle .header');
    if (!header) return;
    var swap = wireSwap();
    var existing = header.querySelector('a.rtt-traksy-link');
    if (existing) {
      var hcExisting = existing.getAttribute('data-headcode') || (existing.textContent || '').trim();
      if (swap && HEADCODE.test(hcExisting)) swap.href = traksyHref(hcExisting, info.uid, info.date, currentBack());
      return;
    }
    for (var i = 0; i < header.childNodes.length; i++) {
      var node = header.childNodes[i];
      if (node.nodeType !== 3) continue;
      var m = node.nodeValue.match(/^(\s*)([0-9][A-Z0-9]{3})(?![A-Za-z0-9])/);
      if (!m) continue;
      var hc = m[2];
      var a = document.createElement('a');
      a.className = 'rtt-traksy-link';
      a.href = traksyHref(hc, info.uid, info.date, currentBack());
      a.title = 'Show ' + hc + ' on the live Traksy map';
      a.setAttribute('data-headcode', hc);
      a.appendChild(document.createTextNode(hc));
      node.nodeValue = m[1] + node.nodeValue.slice(m[0].length);
      header.insertBefore(a, node);
      if (swap) swap.href = a.href;
      return;
    }
  }
  function wireDetailRows(root) {
    var tids = (root || document).querySelectorAll('a.service .tid');
    for (var i = 0; i < tids.length; i++) {
      var tid = tids[i];
      if (tid.getAttribute('data-traksy') === '1') continue;
      var hc = (tid.textContent || '').trim().toUpperCase();
      if (!HEADCODE.test(hc)) continue;
      var anchor = tid.closest('a.service');
      if (!anchor) continue;
      var m = (anchor.getAttribute('href') || '').match(SERVICE_HREF);
      if (!m) continue;
      tid.setAttribute('data-traksy', '1');
      tid.setAttribute('data-headcode', hc);
      tid.setAttribute('title', 'Show ' + hc + ' on the live Traksy map');
      tid.setAttribute('role', 'link');
      tid.setAttribute('tabindex', '0');
    }
  }
  function rowTraksyTarget(el) {
    if (!el || !el.closest) return null;
    var tid = el.closest('.tid');
    if (!tid) return null;
    var anchor = tid.closest('a.service');
    if (!anchor) return null;
    var hc = (tid.textContent || '').trim().toUpperCase();
    if (!HEADCODE.test(hc)) return null;
    var m = (anchor.getAttribute('href') || '').match(SERVICE_HREF);
    if (!m) return null;
    return traksyHref(hc, m[1], m[2], currentBack());
  }
  document.addEventListener('click', function (e) {
    var href = rowTraksyTarget(e.target);
    if (!href) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) window.open(href, '_blank', 'noopener');
    else location.href = href;
  }, true);
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var href = rowTraksyTarget(e.target);
    if (!href) return;
    e.preventDefault();
    location.href = href;
  }, true);
  function init() { wireSwap(); wireServiceHeader(); wireDetailRows(document); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
</script>`;

// Older cached pages carry a previously injected block; strip it before
// appending the current one so style/script updates reach every cached page.
const TRAKSY_INJECT_RE = /<!-- rtt-traksy-link -->\s*<style id="rtt-traksy-style">[\s\S]*?<\/style>\s*<script id="rtt-traksy-script">[\s\S]*?<\/script>\s*/i;

// Rebrand mirrored pages: the logo/favicon files under assets/ shadow the
// upstream paths, and visible brand strings are swapped to JJTrains. The
// injected style keeps the replacement marks contained inside the fixed
// .logo slots, which were sized for the wider original wordmark.
const BRAND_TEXT_RULES = [
  [/Realtime Trains/g, 'JJTrains'],
  [/RTT&plus;/g, 'JJ&plus;'],
  [/RTT\+/g, 'JJ+'],
  [/Realtime Tickets/g, 'JJTrains Tickets'],
  [/RTT Logo/g, 'JJTrains logo'],
  [/RTT Network/g, 'JJTrains Network'],
  [/RTT Template Version/g, 'JJTrains Template Version'],
];
const BRAND_HEAD_BLOCK = '<link rel="icon" type="image/svg+xml" href="/assets/img/favicon/jjtrains-favicon.svg">'
  + '<link rel="manifest" href="/manifest.webmanifest">'
  + '<meta name="theme-color" content="#051619">'
  + '<meta name="mobile-web-app-capable" content="yes">'
  + '<meta name="apple-mobile-web-app-capable" content="yes">'
  + '<meta name="apple-mobile-web-app-title" content="JJTrains">'
  + '<link rel="apple-touch-icon" href="/assets/img/favicon/favicon-180-9219c090.png">'
  + '<style id="rtt-jj-brand-style">.logo{background-size:contain!important;background-position:left center!important}'
  + '.logo-container .logo{background-size:contain!important;background-position:left center!important}'
  + '.qc-cmp2-container{display:none!important}.ad-unit,.ad-wrapper{display:none!important}</style>';
const BRAND_HEAD_RE = /<link rel="icon" type="image\/svg\+xml" href="\/assets\/img\/favicon\/jjtrains-favicon\.svg">[\s\S]*?<style id="rtt-jj-brand-style">[\s\S]*?<\/style>\s*/i;

function applyBrand(html) {
  let out = html;
  for (const [pattern, replacement] of BRAND_TEXT_RULES) out = out.replace(pattern, replacement);
  return out;
}

// Mirrored pages carry the upstream ad/consent stack: the Quantcast dialog
// markup (which lands unstyled at the top of the document when cmp.inmobi.com
// is slow or blocked), locator iframes, ad slot boxes and third-party script
// bundles. None of it drives the departure boards, so the mirror strips it
// before the page reaches the browser. The RTT theme setter and local scripts
// stay untouched.
const AD_TOKEN_RE = /^(?:ad-unit|ad-wrapper|ad-slot|adslot|qc-cmp2-|tude-|pb-anchor|aditude-|htlad)/i;
const INLINE_AD_RE = /(?:window\.tude\b|tude\.cmd|refreshAdsViaDivMappings|rttInlistAds|dataLayer|gtag\s*\(|var host\s*=\s*['"]realtimetrains\.co\.uk['"]|__tcfapi|qc-cmp|aditude|prebid|googletag)/i;
const LINK_DROP_REL_RE = /^(?:preconnect|dns-prefetch|compression-dictionary|prefetch|modulepreload)$/i;

function tagAttr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = tag.match(re);
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : '';
}

function isAdContainerTag(tag) {
  const cls = tagAttr(tag, 'class');
  if (cls) {
    for (const token of cls.split(/\s+/)) if (token && AD_TOKEN_RE.test(token)) return true;
  }
  const id = tagAttr(tag, 'id');
  return Boolean(id && AD_TOKEN_RE.test(id));
}

function stripBalancedTag(html, tagName, shouldStrip) {
  const openRe = new RegExp(`<${tagName}\\b[^>]*>`, 'gi');
  let last = 0;
  let out = '';
  let m;
  while ((m = openRe.exec(html))) {
    if (m.index < last || !shouldStrip(m[0])) continue;
    const tokenRe = new RegExp(`<(/?)${tagName}\\b[^>]*>`, 'gi');
    tokenRe.lastIndex = openRe.lastIndex;
    let depth = 1;
    let end = -1;
    let t;
    while ((t = tokenRe.exec(html))) {
      if (t[1] === '/') depth -= 1; else depth += 1;
      if (depth === 0) { end = tokenRe.lastIndex; break; }
    }
    if (end < 0) continue;
    out += html.slice(last, m.index);
    last = end;
    openRe.lastIndex = end;
  }
  return last === 0 ? html : out + html.slice(last);
}

function sanitizeHtml(html) {
  let out = html;
  out = stripBalancedTag(out, 'div', isAdContainerTag);
  out = stripBalancedTag(out, 'section', isAdContainerTag);
  out = stripBalancedTag(out, 'aside', isAdContainerTag);
  out = out.replace(/<iframe\b[^>]*>(?:\s*<\/iframe>)?/gi, '');
  out = out.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (tag) => (/qc-cmp/i.test(tag) ? '' : tag));
  out = out.replace(/<img\b[^>]*>/gi, (tag) => {
    const src = tagAttr(tag, 'src').trim();
    return src && /^(?:https?:)?\/\//i.test(src) ? '' : tag;
  });
  out = out.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (tag, attrs, body) => {
    const src = tagAttr(attrs, 'src').trim();
    if (src) {
      if (!src.startsWith('/') || src.startsWith('//')) return '';
      if (/^\/assets\/js\/adinlist-[0-9a-f]+\.js/i.test(src)) return '';
      return tag;
    }
    return INLINE_AD_RE.test(body) ? '' : tag;
  });
  out = out.replace(/<link\b[^>]*>/gi, (tag) => {
    const rel = tagAttr(tag, 'rel').trim();
    const href = tagAttr(tag, 'href').trim();
    if (href && /^(?:https?:)?\/\//i.test(href)) return '';
    if (LINK_DROP_REL_RE.test(rel)) return '';
    return tag;
  });
  out = out.replace(/<body\b[^>]*>/i, (tag) => tag.replace(/\sstyle=(["'])(.*?)\1/i, (all, quote, style) => {
    const cleaned = style
      .replace(/(^|;)\s*padding-bottom\s*:\s*90px\s*(?=;|$)/gi, '$1')
      .replace(/^;+|;+$/g, '')
      .trim();
    return cleaned ? ` style=${quote}${cleaned}${quote}` : '';
  }));
  return out;
}

function localizeMirrorHref(raw) {
  const href = String(raw || '').trim();
  if (!/^(?:https?:)?\/\//i.test(href)) {
    if (href === '/auth/login' || href === '/auth/register') return '/plus/';
    if (href === '/auth/logout') return '/';
    return href;
  }
  let u;
  try {
    u = new URL(href.startsWith('//') ? `https:${href}` : href);
  } catch {
    return href;
  }
  const host = u.hostname.toLowerCase();
  const isRtt = host === 'realtimetrains.co.uk' || host.endsWith('.realtimetrains.co.uk')
    || host === 'realtimetrains.com' || host.endsWith('.realtimetrains.com');
  if (isRtt) {
    if (host === 'www.realtimetrains.co.uk' || host === 'realtimetrains.co.uk') {
      return `${u.pathname || '/'}${u.search}${u.hash}`;
    }
    if (host.startsWith('blog.') || host.startsWith('shop.')) return '/';
    return '/plus/';
  }
  if (host === 'realtimetickets.co.uk' || host.endsWith('.realtimetickets.co.uk')) return '/plus/';
  return href;
}

const REWRITE_CACHE_MAX = 96;
const rewriteCache = new Map();

function rewriteHtmlUncached(html) {
  let out = applyBrand(html
    .split(LIVE_ORIGIN + '/').join('/')
    .split(LIVE_ORIGIN).join('')
    .split('//www.realtimetrains.co.uk/').join('/'));
  out = out.replace(/\bhref=(["'])([^"']*)\1/gi, (all, quote, href) => {
    const local = localizeMirrorHref(href);
    return local === href ? all : `href=${quote}${local}${quote}`;
  });
  out = out.replace(TRAKSY_INJECT_RE, '');
  out = out.replace(new RegExp(BRAND_HEAD_RE.source, 'gi'), '');
  out = sanitizeHtml(out);
  if (/<\/head>/i.test(out)) {
    out = out.replace(/<\/head>/i, () => BRAND_HEAD_BLOCK + '\n</head>');
  }
  if (/<\/body>/i.test(out)) {
    out = out.replace(/<\/body>/i, () => TRAKSY_INJECT_BLOCK + '\n</body>');
  }
  return out;
}

function rewriteHtml(html) {
  const source = typeof html === 'string' ? html : String(html);
  if (source.length < 1024) return rewriteHtmlUncached(source);
  const key = crypto.createHash('sha1').update(source).digest('base64');
  const hit = rewriteCache.get(key);
  if (hit !== undefined) return hit;
  const out = rewriteHtmlUncached(source);
  if (rewriteCache.size >= REWRITE_CACHE_MAX) rewriteCache.delete(rewriteCache.keys().next().value);
  rewriteCache.set(key, out);
  return out;
}

const COMPRESS_MIN_BYTES = 1024;
const COMPRESS_CACHE_MAX = 160;
const COMPRESSIBLE_TYPE_RE = /^(?:text\/(?:html|css|javascript|plain|xml)|application\/(?:javascript|json|xml|xhtml\+xml|rss\+xml|atom\+xml)|image\/svg\+xml)\b/i;
const compressCache = new Map();

function headerValue(headers, name) {
  const want = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === want) return value == null ? '' : String(value);
  }
  return '';
}

function pickEncoding(acceptEncoding) {
  if (!acceptEncoding) return null;
  let br = false;
  let gzip = false;
  for (const part of String(acceptEncoding).split(',')) {
    const bits = part.trim().toLowerCase().split(';');
    const name = bits.shift().trim();
    let q = 1;
    for (const bit of bits) {
      const m = bit.trim().match(/^q=([0-9.]+)$/);
      if (m) q = Number(m[1]);
    }
    if (!(q > 0)) continue;
    if (name === 'br') br = true;
    else if (name === 'gzip' || name === 'x-gzip' || name === '*') gzip = true;
  }
  return br ? 'br' : gzip ? 'gzip' : null;
}

function encodeBody(buf, encoding) {
  const key = crypto.createHash('sha1').update(encoding).update(buf).digest('base64');
  const hit = compressCache.get(key);
  if (hit !== undefined) return hit;
  const out = encoding === 'br'
    ? zlib.brotliCompressSync(buf, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
      },
    })
    : zlib.gzipSync(buf, { level: 6 });
  if (compressCache.size >= COMPRESS_CACHE_MAX) compressCache.delete(compressCache.keys().next().value);
  compressCache.set(key, out);
  return out;
}

function send(res, status, body, headers = {}) {
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const outHeaders = { ...headers };
  const contentType = headerValue(outHeaders, 'content-type');
  const alreadyEncoded = Boolean(headerValue(outHeaders, 'content-encoding'));
  const compressible = !alreadyEncoded
    && status !== 204 && status !== 304
    && buf.length >= COMPRESS_MIN_BYTES
    && COMPRESSIBLE_TYPE_RE.test(contentType);
  if (compressible && res._acceptEncoding !== undefined) {
    const encoding = pickEncoding(res._acceptEncoding);
    if (encoding) {
      buf = encodeBody(buf, encoding);
      outHeaders['content-encoding'] = encoding;
      const vary = headerValue(outHeaders, 'vary');
      if (!/\baccept-encoding\b/i.test(vary)) outHeaders.vary = vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding';
    }
  }
  res.writeHead(status, { ...outHeaders, 'content-length': buf.length });
  res.end(buf);
}

function sendJson(res, status, value, headers = {}) {
  send(res, status, JSON.stringify(value), {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
}

function serveSnapshot(res, filename, extraHeaders = {}) {
  const file = path.join(SNAPSHOT_DIR, path.basename(filename));
  if (!fs.existsSync(file)) return false;
  const html = rewriteHtml(fs.readFileSync(file, 'utf8'));
  send(res, 200, html, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-rtt-local-mirror': 'snapshot',
    ...extraHeaders,
  });
  return true;
}

function listSnapshots() {
  return fs.readdirSync(SNAPSHOT_DIR).filter((f) => f.endsWith('.html')).sort();
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function localAssetPath(pathname) {
  for (const [pattern, relative] of ALIASES) {
    if (pattern.test(pathname)) {
      for (const root of ASSET_ROOTS) {
        const mapped = path.join(root, relative);
        if (fs.existsSync(mapped) && fs.statSync(mapped).isFile()) return mapped;
      }
      return null;
    }
  }
  if (pathname.startsWith('/assets/')) {
    const rel = pathname.slice('/assets/'.length);
    for (const root of ASSET_ROOTS) {
      const base = path.resolve(root);
      const direct = path.resolve(root, rel);
      if (direct.startsWith(base + path.sep) && fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
    }
  }
  return null;
}

async function serveAsset(req, res, pathname) {
  const local = localAssetPath(pathname);
  if (local) {
    const ext = path.extname(local).toLowerCase();
    return send(res, 200, fs.readFileSync(local), {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'public, max-age=3600',
      'x-rtt-local-mirror': 'local-asset',
    });
  }

  const rel = pathname.slice('/assets/'.length);
  const safeRel = rel.split('/').filter((part) => part && part !== '.' && part !== '..').join(path.sep);
  const cachePath = path.resolve(ASSET_CACHE_DIR, safeRel);
  const cacheRoot = path.resolve(ASSET_CACHE_DIR) + path.sep;
  const escaped = cachePath.startsWith(cacheRoot);

  if (escaped && fs.existsSync(cachePath) && fs.statSync(cachePath).isFile()) {
    const ext = path.extname(cachePath).toLowerCase();
    return send(res, 200, fs.readFileSync(cachePath), {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'public, max-age=3600',
      'x-rtt-local-mirror': 'cached-live-asset',
    });
  }

  try {
    const upstream = await fetch(LIVE_ORIGIN + pathname, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
        'accept': '*/*',
        'referer': LIVE_ORIGIN + '/',
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!upstream.ok) {
      console.warn(`[asset] upstream ${upstream.status} for ${pathname}`);
      return send(res, upstream.status === 404 ? 404 : 502, 'asset unavailable', { 'content-type': 'text/plain; charset=utf-8' });
    }
    const bytes = Buffer.from(await upstream.arrayBuffer());
    if (escaped) {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, bytes);
    }
    const ct = upstream.headers.get('content-type') || MIME[path.extname(cachePath).toLowerCase()] || 'application/octet-stream';
    return send(res, 200, bytes, {
      'content-type': ct,
      'cache-control': 'public, max-age=3600',
      'x-rtt-local-mirror': 'live-asset',
    });
  } catch (err) {
    console.warn(`[asset] failed ${pathname}: ${err.message}`);
    return send(res, 502, 'asset unavailable', { 'content-type': 'text/plain; charset=utf-8' });
  }
}

// --- Live page capture through headless Chrome ---------------------------------
// Node-side fetch hits the staged bot-check interstitial (cookie handshakes then
// a Turnstile form) for document routes. Launch headless Chrome, drive it over
// CDP, and wait in real time until the challenge resolves and the rendered page
// settles. One persistent profile per capture slot keeps clearance cookies.

const captureFreeSlots = Array.from({ length: MAX_CAPTURES }, (_, i) => i);
const captureWaiters = [];
const inFlightCaptures = new Map();
let capturePausedUntil = CAPTURE_DISABLED ? Infinity : 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function capturePauseReason() {
  if (CAPTURE_DISABLED) return 'live capture disabled by RTT_CAPTURE_DISABLED';
  const waitSec = Math.max(0, Math.ceil((capturePausedUntil - Date.now()) / 1000));
  return `live capture paused for ${waitSec}s after recent bot-check stall`;
}

function capturePausedError() {
  const err = new Error(capturePauseReason());
  err.paused = true;
  return err;
}

function acquireCaptureSlot() {
  if (captureFreeSlots.length) return Promise.resolve(captureFreeSlots.shift());
  return new Promise((resolve) => captureWaiters.push(resolve));
}

function releaseCaptureSlot(slot) {
  const next = captureWaiters.shift();
  if (next) next(slot);
  else captureFreeSlots.push(slot);
}

function chromeArgs(profileDir) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--metrics-recording-only',
    '--mute-audio',
    '--disable-audio-output',
    '--hide-scrollbars',
    '--disable-session-crashed-bubble',
    '--disable-blink-features=AutomationControlled',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    `--user-agent=${CAPTURE_UA}`,
    '--window-size=1366,900',
  ];
  if (NO_SANDBOX) args.push('--no-sandbox', '--disable-dev-shm-usage');
  args.push('about:blank');
  return args;
}

function looksLikeBotCheck(html) {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '';
  return /just a moment/i.test(title)
    || /JGKE-/.test(html)
    || /checking your browser/i.test(html)
    || /cf-turnstile|ts-form|challenges\.cloudflare\.com/i.test(html);
}

function launchCaptureChrome(profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  const child = spawn(CHROME_PATH, chromeArgs(profileDir), { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  return new Promise((resolve, reject) => {
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error('Chrome did not open its debugging port in time'));
    }, 15000);
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-8192);
      if (settled) return;
      const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (!match) return;
      settled = true;
      clearTimeout(timer);
      resolve({ child, browserWsUrl: match[1], stderr: () => stderr });
    });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Chrome exited before its debugging port was ready (${code ?? signal})`));
    });
  });
}

function openCdp(wsUrl, connectTimeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket === 'undefined') {
      reject(new Error('Node 22 or newer is required for live capture (global WebSocket missing)'));
      return;
    }
    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      reject(err);
      return;
    }
    let nextId = 1;
    let opened = false;
    const pending = new Map();
    const connectTimer = setTimeout(() => {
      if (opened) return;
      try { ws.close(); } catch {}
      reject(new Error('CDP connection timed out'));
    }, connectTimeoutMs);

    ws.addEventListener('open', () => {
      opened = true;
      clearTimeout(connectTimer);
      resolve({
        send(method, params = {}, commandTimeoutMs = 10000) {
          if (ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP socket is closed'));
          const id = nextId++;
          return new Promise((res, rej) => {
            const commandTimer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP ${method} timed out`));
            }, commandTimeoutMs);
            pending.set(id, { res, rej, timer: commandTimer });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          try { ws.close(); } catch {}
        },
      });
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (!msg || !msg.id || !pending.has(msg.id)) return;
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.rej(new Error(msg.error.message || 'CDP command failed'));
      else entry.res(msg.result);
    });

    ws.addEventListener('error', () => {
      if (opened) return;
      clearTimeout(connectTimer);
      reject(new Error('CDP socket error'));
    });

    ws.addEventListener('close', () => {
      if (!opened) {
        clearTimeout(connectTimer);
        reject(new Error('CDP socket closed before it opened'));
      }
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.rej(new Error('CDP socket closed'));
      }
      pending.clear();
    });
  });
}

async function waitForPageTarget(port, browserWsUrl) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(100);
  }
  const browser = await openCdp(browserWsUrl, 3000);
  try {
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' }, 3000);
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = targets.find((t) => t.id === targetId);
    if (page && page.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
  } finally {
    browser.close();
  }
  throw new Error('Chrome page target unavailable');
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

async function cdpEval(pageCdp, expression, timeoutMs = 5000) {
  const result = await pageCdp.send('Runtime.evaluate', { expression, returnByValue: true }, timeoutMs);
  if (result && result.exceptionDetails) throw new Error(result.exceptionDetails.text || 'page evaluation failed');
  return result && result.result ? result.result.value : undefined;
}

async function dumpLiveDom(liveUrl, slot) {
  const profileDir = path.join(CAPTURE_PROFILE_DIR, `slot-${slot}`);
  const { child, browserWsUrl } = await launchCaptureChrome(profileDir);
  let pageCdp = null;
  try {
    const port = new URL(browserWsUrl).port;
    const pageWsUrl = await waitForPageTarget(port, browserWsUrl);
    pageCdp = await openCdp(pageWsUrl);
    await pageCdp.send('Page.enable');
    await pageCdp.send('Runtime.enable');
    try {
      await pageCdp.send('Emulation.setUserAgentOverride', { userAgent: CAPTURE_UA });
    } catch {}
    const nav = await pageCdp.send('Page.navigate', { url: liveUrl });
    if (nav && nav.errorText) throw new Error(`navigation failed: ${nav.errorText}`);

    const stateExpression = `(() => {
      const root = document.documentElement;
      const html = root ? root.outerHTML : '';
      const title = document.title || '';
      const bodyText = document.body ? (document.body.innerText || '').slice(0, 4000) : '';
      const challenge = /just a moment|checking your browser/i.test(title + '\\n' + bodyText)
        || /JGKE-/.test(html)
        || Boolean(document.querySelector('form#ts-form, .cf-turnstile, script[src*="challenges.cloudflare.com"]'));
      const refresh = Boolean(document.querySelector('meta[http-equiv="refresh"]'));
      return { href: location.href, ready: document.readyState, title, length: html.length, challenge, refresh };
    })()`;

    const started = Date.now();
    const deadline = started + CAPTURE_TIMEOUT_MS;
    let lastState = null;
    let lastSignature = '';
    let stableSince = 0;
    let settledSince = 0;
    let challengeSince = 0;

    while (Date.now() < deadline - 3500) {
      await sleep(250);
      let state;
      try {
        state = await cdpEval(pageCdp, stateExpression, 4000);
      } catch {
        lastSignature = '';
        stableSince = 0;
        settledSince = 0;
        continue;
      }
      if (!state || !state.href || !/^https?:/i.test(state.href)) continue;
      lastState = state;
      const settled = state.ready === 'complete' && !state.challenge && !state.refresh && state.length > 1000;
      if (!settled) {
        lastSignature = '';
        stableSince = 0;
        settledSince = 0;
        if (state.challenge) {
          const now = Date.now();
          if (!challengeSince) challengeSince = now;
          if (now - challengeSince >= CAPTURE_STALL_MS) {
            throw new Error(`bot check stalled for ${now - challengeSince}ms (title="${state.title}" url="${state.href}")`);
          }
        } else {
          challengeSince = 0;
        }
        continue;
      }
      challengeSince = 0;
      const now = Date.now();
      if (!settledSince) settledSince = now;
      const signature = `${state.href}|${state.length}|${state.title}`;
      if (signature !== lastSignature) {
        lastSignature = signature;
        stableSince = now;
        continue;
      }
      if (now - stableSince < 700 && now - settledSince < 2500) continue;
      const html = await cdpEval(pageCdp, 'document.documentElement.outerHTML', 5000);
      if (typeof html === 'string' && html.length > 1000) {
        return /^<!doctype/i.test(html) ? html : `<!DOCTYPE html>\n${html}`;
      }
    }
    const detail = lastState
      ? `title="${lastState.title}" url="${lastState.href}" challenge=${lastState.challenge} refresh=${lastState.refresh}`
      : 'no document';
    throw new Error(`headless capture timed out (${detail})`);
  } finally {
    if (pageCdp) pageCdp.close();
    // Ask Chrome to shut down cleanly so cookies and the slot profile are flushed.
    try {
      const browserCdp = await openCdp(browserWsUrl, 2000);
      try {
        await browserCdp.send('Browser.close', {}, 1500).catch(() => {});
      } finally {
        browserCdp.close();
      }
    } catch {}
    const exited = await waitForExit(child, 1800);
    if (!exited) {
      try { child.kill(); } catch {}
      await waitForExit(child, 1000);
    }
  }
}

function pageCachePaths(target) {
  const key = crypto.createHash('sha256').update(target).digest('hex').slice(0, 32);
  return {
    key,
    html: path.join(PAGE_CACHE_DIR, key + '.html'),
    meta: path.join(PAGE_CACHE_DIR, key + '.json'),
  };
}

function writeFileAtomic(file, data) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function startCapture(target, liveUrl, paths) {
  let promise = inFlightCaptures.get(paths.key);
  if (promise) return promise;
  promise = (async () => {
    if (Date.now() < capturePausedUntil) throw capturePausedError();
    const slot = await acquireCaptureSlot();
    try {
      const raw = await dumpLiveDom(liveUrl, slot);
      if (!raw || raw.length < 2000 || !/<html[\s>]/i.test(raw)) throw new Error('empty document from headless capture');
      if (looksLikeBotCheck(raw)) throw new Error('headless capture still saw the interstitial');
      const html = rewriteHtml(raw);
      writeFileAtomic(paths.html, html);
      writeFileAtomic(paths.meta, JSON.stringify({ url: liveUrl, capturedAt: new Date().toISOString() }, null, 2));
      return html;
    } catch (err) {
      if (/stalled|timed out|interstitial/i.test(err.message)) {
        capturePausedUntil = Math.max(capturePausedUntil, Date.now() + CAPTURE_BREAKER_MS);
        console.warn(`[capture] pausing live capture for ${Math.round(CAPTURE_BREAKER_MS / 1000)}s after: ${err.message}`);
      }
      throw err;
    } finally {
      releaseCaptureSlot(slot);
    }
  })();
  inFlightCaptures.set(paths.key, promise);
  const clear = () => {
    if (inFlightCaptures.get(paths.key) === promise) inFlightCaptures.delete(paths.key);
  };
  promise.then(clear, clear);
  return promise;
}

async function getLivePage(target, maxAgeMs = PAGE_TTL_MS, options = {}) {
  const liveUrl = LIVE_ORIGIN + target;
  const paths = pageCachePaths(target);
  const now = Date.now();
  let cachedHtml = null;
  let cacheAge = Infinity;
  if (fs.existsSync(paths.html)) {
    try {
      cachedHtml = fs.readFileSync(paths.html, 'utf8');
      cacheAge = Math.max(0, now - fs.statSync(paths.html).mtimeMs);
    } catch {
      cachedHtml = null;
    }
  }
  if (cachedHtml !== null && cacheAge < maxAgeMs) {
    return { html: cachedHtml, source: 'live-cache', ageMs: Math.round(cacheAge) };
  }

  // Stale-while-revalidate: once a page has been captured, a stale entry is
  // answered straight from disk while a single background capture refreshes
  // it. Only a page with no cache entry (or a caller that asks to wait) blocks
  // on headless Chrome.
  if (cachedHtml !== null && !options.waitForFresh) {
    if (!inFlightCaptures.has(paths.key) && Date.now() >= capturePausedUntil) {
      startCapture(target, liveUrl, paths).catch((err) => {
        if (err.paused) return;
        console.warn(`[capture] background refresh failed for ${liveUrl} (${err.message}); keeping stale cache`);
      });
    }
    return { html: cachedHtml, source: 'live-stale', ageMs: Math.round(cacheAge) };
  }

  const promise = startCapture(target, liveUrl, paths);
  try {
    const html = await promise;
    return { html, source: 'live-capture', ageMs: 0 };
  } catch (err) {
    if (err.paused) throw err;
    if (cachedHtml !== null) {
      console.warn(`[capture] failed for ${liveUrl} (${err.message}); serving stale cache`);
      return { html: cachedHtml, source: 'live-stale', ageMs: Math.round(cacheAge) };
    }
    throw err;
  }
}

// --- National Rail live-board fallback ---------------------------------------
// Realtime Trains fronts its pages with a Cloudflare Turnstile check that
// datacenter hosts cannot clear. When live capture is paused or fails, station
// boards come from National Rail's server-rendered live boards instead (their
// __NEXT_DATA__ payload carries the full board: times, expected platform,
// operator, delay reasons). NRE's trainUid is the same service UID RTT and
// Traksy use, so rows link straight to /service/gb-nr:<uid>/<date>; when that
// route is captured too, the service page falls back to Traksy's train sheet.

const NRE_ORIGIN = 'https://www.nationalrail.co.uk';
const NRE_BOARD_TTL_MS = Number(process.env.RTT_NRE_TTL_MS || 60 * 1000);
const NRE_FETCH_TIMEOUT_MS = 15000;
const TRAKSY_TRAIN_TTL_MS = 60 * 1000;
const nreBoardCache = new Map();
const nreBoardInFlight = new Map();
const traksyTrainCache = new Map();
const traksyTrainInFlight = new Map();

const ukTimeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const ukDateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' });
const ukDateLabelFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' });

function ukHHMM(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  try { return ukTimeFmt.format(d); } catch { return d.toISOString().slice(11, 16); }
}

function ukDateOf(iso) {
  if (!iso) return ukToday();
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return ukToday();
  try { return ukDateFmt.format(d); } catch { return d.toISOString().slice(0, 10); }
}

function ukDateLabel(date) {
  const d = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return date;
  try { return ukDateLabelFmt.format(d); } catch { return date; }
}

function plainText(html) {
  return decodeEntitiesLite(String(html || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function stationDisplayName(crs, fallback) {
  if (fallback) return fallback;
  const hit = stations.find((s) => s.crs === crs);
  if (!hit) return crs;
  return cleanStationLabel(hit.description || hit.name || crs);
}

function normalizeNreService(svc, direction) {
  const primary = direction === 'arrivals' ? (svc.arrivalInfo || svc.departureInfo) : (svc.departureInfo || svc.arrivalInfo);
  const jd = svc.journeyDetails || {};
  const fallbackInfo = direction === 'arrivals' ? jd.arrivalInfo : jd.departureInfo;
  const timing = primary || fallbackInfo || {};
  const schedIso = timing.scheduled || null;
  const estIso = timing.estimated || null;
  const actIso = timing.actual || null;
  const status = svc.status || {};
  const origin = Array.isArray(svc.origin) ? svc.origin[0] : null;
  const destination = Array.isArray(svc.destination) ? svc.destination[0] : null;
  const trainUid = String(svc.trainUid || '').trim().toUpperCase();
  const arrTiming = svc.arrivalInfo || {};
  const depTiming = svc.departureInfo || {};
  const fromStop = jd.from || {};
  const toStop = jd.to || {};
  return {
    trainUid,
    rid: String(svc.rid || ''),
    operator: (svc.operator && svc.operator.name) || '',
    operatorCode: String((svc.operator && svc.operator.code) || '').trim().toUpperCase(),
    originName: (origin && origin.locationName) || '',
    destinationName: (destination && destination.locationName) || '',
    destinationVia: String((destination && destination.via) || '').replace(/^via\s+/i, ''),
    platform: svc.platform == null ? '' : String(svc.platform).trim(),
    cancelled: Boolean(svc.isCancelled) || status.status === 'Cancelled',
    statusCode: status.status || '',
    cancelReason: (status.cancel && status.cancel.description) || '',
    schedIso,
    estIso,
    actIso,
    sched: ukHHMM(schedIso),
    est: ukHHMM(estIso),
    act: ukHHMM(actIso),
    arrSchedIso: arrTiming.scheduled || null,
    arrEstIso: arrTiming.estimated || null,
    arrActIso: arrTiming.actual || null,
    arrSched: ukHHMM(arrTiming.scheduled),
    arrEst: ukHHMM(arrTiming.estimated),
    arrAct: ukHHMM(arrTiming.actual),
    depSchedIso: depTiming.scheduled || null,
    depEstIso: depTiming.estimated || null,
    depActIso: depTiming.actual || null,
    depSched: ukHHMM(depTiming.scheduled),
    depEst: ukHHMM(depTiming.estimated),
    depAct: ukHHMM(depTiming.actual),
    fromCrs: String(fromStop.crs || '').toUpperCase(),
    toCrs: String(toStop.crs || '').toUpperCase(),
    isFirstStop: Boolean(fromStop.isFirstStop),
    isLastStop: Boolean(toStop.isLastStop),
    headcode: '',
    date: ukDateOf(schedIso),
    stops: Number.isFinite(jd.stops) ? jd.stops : null,
  };
}

function normalizeNreBoard(fr, crs, direction) {
  const raw = Array.isArray(fr.services) ? fr.services : [];
  return {
    crs,
    direction,
    stationName: (fr.departureStation && fr.departureStation.locationName) || '',
    generatedAt: fr.generatedAt || '',
    messages: (Array.isArray(fr.nrccMessages) ? fr.nrccMessages : [])
      .map((m) => ({ severity: String((m && m.severity) || ''), text: plainText(m && m.message) }))
      .filter((m) => m.text),
    services: raw.map((svc) => normalizeNreService(svc, direction)).filter((svc) => svc.sched || svc.trainUid),
  };
}

async function fetchNreBoard(crs, direction) {
  const url = `${NRE_ORIGIN}/live-trains/${direction === 'arrivals' ? 'arrivals' : 'departures'}/${encodeURIComponent(crs)}/`;
  const res = await fetch(url, {
    headers: {
      'user-agent': CAPTURE_UA,
      accept: 'text/html,application/xhtml+xml',
      'accept-language': 'en-GB,en;q=0.9',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(NRE_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`NRE board HTTP ${res.status}`);
  const html = await res.text();
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);
  if (!m) throw new Error('NRE board payload missing');
  let data;
  try { data = JSON.parse(m[1]); } catch { throw new Error('NRE board payload unreadable'); }
  const fr = data && data.props && data.props.pageProps && data.props.pageProps.fetchResults;
  if (!fr || !Array.isArray(fr.services)) throw new Error('NRE board payload empty');
  return normalizeNreBoard(fr, crs, direction);
}

async function getNreBoard(crs, direction) {
  const key = `${crs}|${direction}`;
  const now = Date.now();
  const hit = nreBoardCache.get(key);
  if (hit && hit.expires > now) return { board: hit.board, source: 'nre-live', ageMs: now - hit.fetchedAt };
  let pending = nreBoardInFlight.get(key);
  if (!pending) {
    pending = fetchNreBoard(crs, direction);
    nreBoardInFlight.set(key, pending);
  }
  try {
    const board = await pending;
    const fetchedAt = Date.now();
    nreBoardCache.set(key, { board, fetchedAt, expires: fetchedAt + NRE_BOARD_TTL_MS });
    if (nreBoardCache.size > 120) nreBoardCache.delete(nreBoardCache.keys().next().value);
    return { board, source: 'nre-live', ageMs: 0 };
  } catch (err) {
    if (hit) {
      console.warn(`[nre] board fetch failed for ${key} (${err.message}); serving stale board`);
      return { board: hit.board, source: 'nre-stale', ageMs: Date.now() - hit.fetchedAt };
    }
    throw err;
  } finally {
    if (nreBoardInFlight.get(key) === pending) nreBoardInFlight.delete(key);
  }
}

const NRE_FALLBACK_STYLE = `<style id="nre-fallback-style">
  html{display:block!important}
  body>.spacer{flex:0 0 1rem}
  body#train_detailed #servicetitle h3 > small{display:block;line-height:1.1}
  body#train_detailed #servicetitle > .toc > small{display:block;line-height:1.1}
  body#train_detailed #menu > .nre-svc-menu{display:block}
  .nre-board-empty{padding:1rem;margin:0}
  .callout.nre-messages{margin:0 0 .75rem}
  .callout.nre-messages p{margin:0 0 .35rem;font-size:.9rem;line-height:1.45}
  .callout.nre-messages p:last-child{margin-bottom:0}
  .nre-svc-actions{display:flex;flex-wrap:wrap;gap:.5rem;margin:0}
  .nre-svc-actions .button{margin:0}
  .nre-svc-menu .nre-svc-actions{flex-direction:column}
  .nre-svc-menu .nre-svc-actions .button{width:100%}
  @media (max-width:39.9375em){.nre-svc-actions{flex-direction:column}.nre-svc-actions .button{width:100%}}
</style>`;

const fallbackShellCache = new Map();

function loadFallbackShell(name) {
  if (!fallbackShellCache.has(name)) {
    const file = path.join(SNAPSHOT_DIR, name);
    if (!fs.existsSync(file)) throw new Error(`fallback shell ${name} missing`);
    fallbackShellCache.set(name, fs.readFileSync(file, 'utf8'));
  }
  return fallbackShellCache.get(name);
}

function findMatchingDivClose(html, openIdx) {
  const re = /<\/?div\b[^>]*>/gi;
  re.lastIndex = openIdx;
  let depth = 0;
  let m;
  while ((m = re.exec(html))) {
    if (m[0][1] === '/') depth -= 1; else depth += 1;
    if (depth === 0) return { start: m.index, end: re.lastIndex };
  }
  return null;
}

function replaceOuterDiv(html, openIdx, replacement) {
  const close = findMatchingDivClose(html, openIdx);
  if (!close) return html;
  return html.slice(0, openIdx) + replacement + html.slice(close.end);
}

function retargetShellHead(html, { title, description, canonicalPath }) {
  const headEnd = html.search(/<\/head>/i);
  if (headEnd < 0) return html;
  let head = html.slice(0, headEnd);
  const rest = html.slice(headEnd);
  const titleEsc = escapeHtml(title);
  const descEsc = escapeHtml(description);
  head = head.replace(/<title>[\s\S]*?<\/title>/i, `<title>${titleEsc}</title>`);
  head = head.replace(/<meta\s+(name|property)="((?:description|og:description|twitter:description))"\s+content="[^"]*"\s*\/?>/gi, (all, attr, key) => `<meta ${attr}="${key}" content="${descEsc}">`);
  head = head.replace(/<meta\s+(name|property)="((?:title|og:title|twitter:title))"\s+content="[^"]*"\s*\/?>/gi, (all, attr, key) => `<meta ${attr}="${key}" content="${titleEsc}">`);
  head = head.replace(/<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/gi, `<meta property="og:url" content="${escapeHtml(canonicalPath)}">`);
  head = head.replace(/<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/gi, `<link rel="canonical" href="${escapeHtml(canonicalPath)}">`);
  return head + NRE_FALLBACK_STYLE + '\n' + rest;
}

function nreStatusText(svc, direction) {
  if (svc.cancelled) {
    const reason = svc.cancelReason.replace(/\.$/, '').trim();
    return reason ? `Cancelled (${reason})` : 'Cancelled';
  }
  const doneVerb = direction === 'arrivals' ? 'Arrived' : 'Departed';
  if (svc.act) return `${doneVerb} at ${svc.act}`;
  const schedMs = svc.schedIso ? Date.parse(svc.schedIso) : NaN;
  const estMs = svc.estIso ? Date.parse(svc.estIso) : NaN;
  if (svc.est && Number.isFinite(estMs)) {
    const deltaMin = Number.isFinite(schedMs) ? Math.round((estMs - schedMs) / 60000) : 0;
    if (deltaMin !== 0) return `Expected at ${svc.est}`;
    return 'On time';
  }
  if (svc.statusCode === 'Late') return 'Delayed';
  return 'On time';
}

function nreRowHtml(svc, direction) {
  const mainName = direction === 'arrivals' ? (svc.originName || '') : (svc.destinationName || '');
  const via = direction === 'arrivals' ? '' : (svc.destinationVia || '');
  const seclineBits = [svc.operator || 'Train service'];
  if (via) seclineBits.push(`via ${via}`);
  let platformHtml;
  if (svc.cancelled) {
    platformHtml = '<div class="platform"><i class="glyphicons glyphicons-triangle-alert"></i></div>';
  } else {
    platformHtml = `<div class="platform c"><span class="${svc.act ? 'a' : 'ex'} ">${escapeHtml(svc.platform)}</span></div>`;
  }
  const href = svc.trainUid ? `/service/gb-nr:${encodeURIComponent(svc.trainUid)}/${svc.date}` : '/search/';
  const timeLabel = svc.sched.replace(':', '');
  return `<a class="service ${svc.cancelled ? 'cancelled' : ''}" href="${href}"><div class="time">${escapeHtml(timeLabel)}</div><div class="notion"></div><div class="location"><span>${escapeHtml(mainName || 'Service')}</span><div class="addl">${escapeHtml(nreStatusText(svc, direction))}<div class="secline">${escapeHtml(seclineBits.join(' · '))}</div></div></div><div class="platformbox">${platformHtml}</div></a>`;
}

function boardUpsellHtml(name, crs, arrivals) {
  const crsParam = arrivals ? 'destination_crs' : 'origin_crs';
  return `<a href="/plus/?utm_source=rtt&amp;utm_medium=web&amp;utm_content=link&amp;${crsParam}=${encodeURIComponent(crs)}" class="service ticket-upsell"><div class="time"><icon class="glyphicons glyphicons-ticket"></icon></div><div class="upsell-text">Buy tickets from ${escapeHtml(name)}<span class="show-for-medium"> through JJTrains Tickets, our ticket portal</span></div></a>`;
}

const NRE_DETAIL_TITLEROW_HTML = `<div class="titlerow show-for-medium">
  <div class="stp">STP</div>
  <div class="time plan a">Plan Arr</div>
  <div class="time real a">Act Arr</div>
  <div class="location o">Origin</div>
  <div class="platform">Pl</div>
  <div class="tid">ID</div>
  <div class="toc">TOC</div>
  <div class="location d">Destination</div>
  <div class="time plan d">Plan Dep</div>
  <div class="time real d">Act Dep</div>
  <div class="cars"><span tooltip="Cars"><i class="glyphicons glyphicons-train"></i></span></div>
</div>`;

function nreClock(raw) {
  return String(raw || '').replace(':', '');
}

function nreRealtimeClass(schedIso, estIso, actIso) {
  const realIso = actIso || estIso;
  if (!schedIso || !realIso) return '';
  const schedMs = Date.parse(schedIso);
  const realMs = Date.parse(realIso);
  if (!Number.isFinite(schedMs) || !Number.isFinite(realMs)) return '';
  const deltaMin = (realMs - schedMs) / 60000;
  if (deltaMin >= 1) return 'late';
  if (deltaMin <= -1) return 'early';
  return 'rt';
}

function nreDetailedRowHtml(svc, crs) {
  const cancelled = svc.cancelled;
  const originHere = svc.isFirstStop && svc.fromCrs === crs;
  const destHere = svc.isLastStop && svc.toCrs === crs;
  const arrClass = cancelled ? 'canx' : nreRealtimeClass(svc.arrSchedIso, svc.arrEstIso, svc.arrActIso);
  const depClass = cancelled ? 'canx' : nreRealtimeClass(svc.depSchedIso, svc.depEstIso, svc.depActIso);
  const arrReal = svc.arrAct || svc.arrEst;
  const depReal = svc.depAct || svc.depEst;
  const varied = cancelled || ['late', 'early'].includes(arrClass) || ['late', 'early'].includes(depClass);
  const stp = varied ? 'VAR' : 'WTT';
  const platform = svc.platform
    ? `<div class="platform c act ">${escapeHtml(svc.platform)}</div>`
    : '<div class="platform">-</div>';
  const originCell = originHere
    ? '<div class="location o ts">Starts here</div>'
    : `<div class="location o "><span>${escapeHtml(svc.originName || '')}</span></div>`;
  const destinationCell = destHere
    ? '<div class="location d ts">Terminates here</div>'
    : `<div class="location d "><span>${escapeHtml(svc.destinationName || '')}</span></div>`;
  const arrPlan = svc.arrSched
    ? `<div class="time plan a gbtt">${escapeHtml(nreClock(svc.arrSched))}</div>`
    : '<div class="time plan a ts"></div>';
  const depPlan = svc.depSched
    ? `<div class="time plan d gbtt ">${escapeHtml(nreClock(svc.depSched))}</div>`
    : '<div class="time plan d wtt ts"></div>';
  const arrRealCell = cancelled
    ? '<div class="time real a canx h"><span>Cancel</span></div>'
    : arrReal
      ? `<div class="time real a act c ${arrClass}">${escapeHtml(nreClock(arrReal))}</div>`
      : '<div class="time real a"></div>';
  const depRealCell = cancelled
    ? '<div class="time real d canx"><span>Cancel</span></div>'
    : depReal
      ? `<div class="time real d act c ${depClass}">${escapeHtml(nreClock(depReal))}</div>`
      : '<div class="time real d exp "></div>';
  const href = svc.trainUid ? `/service/gb-nr:${encodeURIComponent(svc.trainUid)}/${svc.date}/detailed#allox_id=0` : '/search/';
  return `<a class="service ${originHere ? 'origin' : ''}${cancelled ? ' cancelled' : ''}" href="${href}">`
    + `<div class="stp ${varied ? 'diff' : ''}">${stp}</div>`
    + arrPlan + arrRealCell + originCell + platform
    + `<div class="tid">${escapeHtml(svc.headcode || '')}</div>`
    + `<div class="toc">${escapeHtml(svc.operatorCode || '')}</div>`
    + destinationCell + depPlan + depRealCell
    + '<div class="cars c"></div><div class="classname"></div><div class="lb lb1"></div><div class="lb lb2"></div><div class="lb lb3"></div></a>';
}

async function enrichBoardHeadcodes(board) {
  const pending = board.services.filter((svc) => svc.trainUid && svc.date && !svc.headcode);
  let cursor = 0;
  const worker = async () => {
    while (cursor < pending.length) {
      const svc = pending[cursor++];
      try {
        const { parsed } = await getTraksyTrain(svc.trainUid, svc.date);
        if (parsed && parsed.headcode) svc.headcode = parsed.headcode;
      } catch {
        // The detailed table still renders without a headcode.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
}

function renderNreDetailedBoardPage({ crs, direction, board }) {
  const arrivals = direction === 'arrivals';
  const tpl = loadFallbackShell('detailed-LBG.html');
  const name = stationDisplayName(crs, board.stationName);
  const boardLabel = arrivals ? 'Live Arrivals' : 'Live Departures';
  const pageTitle = `${name} Detailed Timetable & Movements | JJTrains`;
  const description = `Live ${arrivals ? 'arrivals' : 'departures'} from ${name}, with early platform information, train lengths and disruption info. Train times and running information from JJTrains.`;
  const simpleHref = `/search/simple/gb-nr:${crs}${arrivals ? '/arrivals' : ''}`;
  const detailedHref = `/search/detailed/gb-nr:${crs}${arrivals ? '/arrivals' : ''}`;
  let out = retargetShellHead(tpl, { title: pageTitle, description, canonicalPath: detailedHref });
  out = out.replace(/<body\b[^>]*>/i, '<body class="detail search panels" id="search_detailed" style="padding-bottom: 90px;">');
  const headerHtml = `<div class="header-view">
  <div class="header-text">
    <h3>
      ${escapeHtml(name)}
      <small>${boardLabel}</small>
    </h3>
  </div>
  <div class="toggle-box">
    <div class="toggle"><a href="${simpleHref}">Simple</a><div class="active">Detailed</div></div>
  </div>
</div>`;
  const headerIdx = out.indexOf('<div class="header-view">');
  if (headerIdx < 0) throw new Error('detailed board shell header-view missing');
  out = replaceOuterDiv(out, headerIdx, headerHtml);
  out = out.split('gb-nr:LBG').join(`gb-nr:${crs}`);
  out = out.replace(/origin_crs=LBG/g, `origin_crs=${crs}`).replace(/destination_crs=LBG/g, `destination_crs=${crs}`);
  out = out.replace(/Buy tickets from London Bridge/g, `Buy tickets from ${escapeHtml(name)}`);
  const messagesHtml = board.messages.map((m) => `<p>${m.severity ? `<strong>${escapeHtml(m.severity)}:</strong> ` : ''}${escapeHtml(m.text)}</p>`).join('');
  if (messagesHtml) {
    const marker = '<div class="callout condensed">';
    const mi = out.indexOf(marker);
    if (mi >= 0) out = out.slice(0, mi) + `<div class="callout warning nre-messages">${messagesHtml}</div>\n` + out.slice(mi);
  }
  const rows = board.services.map((svc) => nreDetailedRowHtml(svc, crs)).join('');
  const inner = NRE_DETAIL_TITLEROW_HTML + (rows || `<p class="nre-board-empty">No live ${arrivals ? 'arrivals' : 'departures'} showing for ${escapeHtml(name)} right now. Try the <a href="${detailedHref}">board again</a> in a minute.</p>`);
  const slIdx = out.indexOf('<div class="servicelist');
  const slClose = slIdx >= 0 ? findMatchingDivClose(out, slIdx) : null;
  if (!slClose) throw new Error('detailed board shell servicelist missing');
  const slOpenEnd = out.indexOf('>', slIdx) + 1;
  out = out.slice(0, slOpenEnd) + inner + out.slice(slClose.start);
  out = out.replace(/(<input\b[^>]*\bname="location"[^>]*\bvalue=")[^"]*(")/i, (all, pre, post) => `${pre}${escapeHtml(name)}${post}`);
  return out;
}

function renderNreBoardPage({ crs, direction, detailed, board }) {
  if (detailed) return renderNreDetailedBoardPage({ crs, direction, board });
  const arrivals = direction === 'arrivals';
  const tpl = loadFallbackShell(arrivals ? 'simple-LBG-arrivals.html' : 'simple-LBG.html');
  const name = stationDisplayName(crs, board.stationName);
  const boardLabel = arrivals ? 'Live Arrivals' : 'Live Departures';
  const pageTitle = `${name} ${boardLabel} & Train Times | JJTrains`;
  const description = `Live ${arrivals ? 'arrivals' : 'departures'} from ${name}, with early platform information, train lengths and disruption info. Train times and running information from JJTrains.`;
  const simpleHref = `/search/simple/gb-nr:${crs}${arrivals ? '/arrivals' : ''}`;
  const detailedHref = `/search/detailed/gb-nr:${crs}${arrivals ? '/arrivals' : ''}`;
  const boardBase = detailed ? '/search/detailed' : '/search/simple';
  const toggleDirection = arrivals
    ? `<a href="${boardBase}/gb-nr:${crs}">Departures</a><div class="active">Arrivals</div>`
    : `<div class="active">Departures</div><a href="${boardBase}/gb-nr:${crs}/arrivals">Arrivals</a>`;
  const toggleView = detailed
    ? `<a href="${simpleHref}">Simple</a><div class="active">Detailed</div>`
    : `<div class="active">Simple</div><a href="${detailedHref}">Detailed</a>`;
  const headerHtml = `<div class="header-view">
  <div class="header-text">
    <h3>
      ${escapeHtml(name)}
      <small>${boardLabel}</small>
    </h3>
  </div>
  <div class="toggle-box">
    <div class="toggle">${toggleDirection}</div>
    <div class="toggle">${toggleView}</div>
  </div>
</div>`;
  const rows = board.services.map((svc) => nreRowHtml(svc, direction)).join('');
  const inner = boardUpsellHtml(name, crs, arrivals) + (rows || `<p class="nre-board-empty">No live ${arrivals ? 'arrivals' : 'departures'} showing for ${escapeHtml(name)} right now. Try the <a href="${simpleHref}">board again</a> in a minute.</p>`);
  let out = retargetShellHead(tpl, { title: pageTitle, description, canonicalPath: detailed ? detailedHref : simpleHref });
  out = out.replace(/<body\b[^>]*>/i, `<body class="simple search panels${arrivals ? ' arrivals' : ''}" id="search_simple">`);
  const headerIdx = out.indexOf('<div class="header-view">');
  if (headerIdx < 0) throw new Error('board shell header-view missing');
  out = replaceOuterDiv(out, headerIdx, headerHtml);
  const messagesHtml = board.messages.map((m) => `<p>${m.severity ? `<strong>${escapeHtml(m.severity)}:</strong> ` : ''}${escapeHtml(m.text)}</p>`).join('');
  if (messagesHtml) {
    const marker = '<div class="callout condensed">';
    const mi = out.indexOf(marker);
    if (mi >= 0) out = out.slice(0, mi) + `<div class="callout warning nre-messages">${messagesHtml}</div>\n` + out.slice(mi);
  }
  const slIdx = out.indexOf('<div class="servicelist">');
  const slClose = slIdx >= 0 ? findMatchingDivClose(out, slIdx) : null;
  if (!slClose) throw new Error('board shell servicelist missing');
  const slOpenEnd = out.indexOf('>', slIdx) + 1;
  out = out.slice(0, slOpenEnd) + inner + out.slice(slClose.start);
  out = out.replace(/(<input\b[^>]*\bname="location"[^>]*\bvalue=")[^"]*(")/i, (all, pre, post) => `${pre}${escapeHtml(name)}${post}`);
  return out;
}

// --- Traksy train-sheet fallback for /service/... ----------------------------

function splitTraksyTimeCell(cell) {
  const raw = String(cell || '');
  const wttMatch = raw.match(/<div class="wtt">([\s\S]*?)<\/div>/i);
  const wtt = wttMatch ? plainText(wttMatch[1]).replace(/\s+½/g, '½') : '';
  const rest = raw.replace(/<div class="wtt">[\s\S]*?<\/div>/i, '');
  const realtime = plainText(rest).replace(/\s+½/g, '½');
  return { realtime, wtt };
}

function parseTraksyDelayCode(code) {
  const c = String(code || '').replace(/\s+/g, '');
  if (!c) return { kind: '', display: '', minutes: 0 };
  if (/^OT$/i.test(c)) return { kind: 'nil', display: '', minutes: 0 };
  const m = c.match(/^(\d+)?(½)?([EL])$/i);
  if (!m) return { kind: '', display: c, minutes: 0 };
  const late = m[3].toUpperCase() === 'L';
  const magnitude = Number(m[1] || '0') + (m[2] ? 0.5 : 0);
  if (!magnitude) return { kind: '', display: '', minutes: 0 };
  return {
    kind: late ? 'late' : 'early',
    display: '',
    minutes: (late ? 1 : -1) * magnitude,
    code: c,
  };
}

const RAIL_FRACTION_MINUTES = { '¼': 0.25, '½': 0.5, '¾': 0.75 };

function railTimeMinutes(raw) {
  const text = String(raw || '').replace(/\s+/g, '');
  const m = text.match(/^(\d{1,2}):(\d{2})([¼½¾])?$/);
  if (!m) return NaN;
  return Number(m[1]) * 60 + Number(m[2]) + (RAIL_FRACTION_MINUTES[m[3]] || 0);
}

// RTT prints service times as four digits with optional quarter marks.
function railTimeHHMMFrac(raw) {
  const mins = railTimeMinutes(raw);
  if (!Number.isFinite(mins)) return String(raw || '').replace(/\s+/g, '').replace(':', '');
  return railMinutesHHMMFrac(mins);
}

function railTimeHHMM(raw) {
  const mins = railTimeMinutes(raw);
  if (!Number.isFinite(mins)) return String(raw || '').replace(/\s+/g, '').replace(':', '');
  return railMinutesHHMM(mins);
}

function railMinutesHHMM(total) {
  const mins = ((Math.floor(total) % 1440) + 1440) % 1440;
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}${String(mins % 60).padStart(2, '0')}`;
}

function railMinutesHHMMFrac(total) {
  let quarters = Math.round(total * 4) / 4;
  quarters = ((quarters % 1440) + 1440) % 1440;
  const whole = Math.floor(quarters);
  const frac = quarters - whole;
  const mark = frac === 0.25 ? '¼' : frac === 0.5 ? '½' : frac === 0.75 ? '¾' : '';
  return `${String(Math.floor(whole / 60)).padStart(2, '0')}${String(whole % 60).padStart(2, '0')}${mark}`;
}

function formatRailDelayMinutes(minutes) {
  const value = Number(minutes) || 0;
  const whole = Math.floor(Math.abs(value) + 1e-9);
  return `${value < 0 ? '-' : '+'}${whole}`;
}

function railDelayVisual(delayInfo) {
  const kind = delayInfo && delayInfo.kind ? delayInfo.kind : '';
  const minutes = Number(delayInfo && delayInfo.minutes) || 0;
  const magnitude = Math.abs(minutes);
  if (!kind) return { cls: '', text: '', show: false, minutes };
  if (magnitude < 2) return { cls: 'nil', text: '', show: false, minutes };
  return {
    cls: magnitude >= 5 ? (minutes > 0 ? 'late' : 'early') : 'rt',
    text: formatRailDelayMinutes(minutes),
    show: true,
    minutes,
  };
}

function rttDateLabel(date) {
  const m = String(date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(date || '');
}

function stationNameForCrs(crs) {
  if (!crs) return '';
  const hit = stations.find((s) => s.crs === crs);
  return hit ? cleanStationLabel(hit.description || hit.name || '') : '';
}

function parseTraksyTrainPage(html, uid, date) {
  const text = String(html || '');
  const headMatch = text.match(/<h3>\s*<span class="headcode">([^<]*)<\/span>\s*\/\s*<span class="train-uid">([^<]*)<\/span>/i);
  const headcode = headMatch ? plainText(headMatch[1]).toUpperCase() : '';
  const h1 = text.match(/<h1 class="train">([\s\S]*?)<\/h1>/i);
  let departTime = '';
  let from = '';
  let to = '';
  if (h1) {
    departTime = plainText((h1[1].match(/<span class="train-time">([\s\S]*?)<\/span>/i) || [])[1] || '');
    from = plainText((h1[1].match(/<span class="from loc">([\s\S]*?)<\/span>/i) || [])[1] || '');
    to = plainText((h1[1].match(/<span class="to loc">([\s\S]*?)<\/span>/i) || [])[1] || '');
  }
  const operator = plainText((text.match(/<div class="operator"[^>]*>([\s\S]*?)<\/div>/i) || [])[1] || '');
  const stops = [];
  const tbodyRe = /<tbody class="(stop|pass)([^"]*)">([\s\S]*?)<\/tbody>/gi;
  let m;
  while ((m = tbodyRe.exec(text))) {
    const kind = m[1].toLowerCase();
    const tr = (m[3].match(/<tr[^>]*>([\s\S]*?)<\/tr>/i) || [])[1] || '';
    const cells = [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((x) => x[1]);
    if (cells.length < 6) continue;
    const name = plainText(cells[0]);
    if (!name) continue;
    const crsMatch = cells[0].match(/\/stations\/gb\/([A-Z0-9]{3})#/i);
    const platform = plainText((cells[1].match(/<span class="plat">([\s\S]*?)<\/span>/i) || [])[1] || '');
    const pathCode = plainText((cells[1].match(/<span class="wtt">([\s\S]*?)<\/span>/i) || [])[1] || '');
    const arriveParts = splitTraksyTimeCell(cells[2]);
    const departParts = splitTraksyTimeCell(cells[4]);
    const arriveDelay = plainText((cells[3].match(/<div class="delay[^"]*">([\s\S]*?)<\/div>/i) || [])[1] || '');
    const departDelay = plainText((cells[5].match(/<div class="delay[^"]*">([\s\S]*?)<\/div>/i) || [])[1] || '');
    const passCell = /^pass$/i.test(departParts.realtime) || /^pass$/i.test(arriveParts.realtime);
    const pass = kind === 'pass' || passCell;
    const arr = arriveParts.realtime || arriveParts.wtt;
    const dep = pass ? '' : (departParts.realtime || departParts.wtt);
    stops.push({
      pass,
      current: /\bcurrent\b/i.test(m[2] || ''),
      name,
      crs: crsMatch ? crsMatch[1].toUpperCase() : '',
      platform,
      pathCode,
      arr,
      arrWtt: arriveParts.realtime ? arriveParts.wtt : '',
      dep,
      depWtt: departParts.realtime ? departParts.wtt : '',
      arrDelay: arriveDelay.trim(),
      depDelay: departDelay.trim(),
      passCell,
    });
  }
  return {
    headcode: headcode || uid.toUpperCase(),
    uid: uid.toUpperCase(),
    date,
    departTime,
    from,
    to,
    operator,
    stops,
  };
}

async function fetchTraksyTrain(uid, date) {
  const url = `${TRAKSY_ORIGIN}/train/gb/${encodeURIComponent(uid)}/${encodeURIComponent(date)}`;
  const res = await fetch(url, {
    headers: { 'user-agent': TRAKSY_MIRROR_UA, accept: 'text/html' },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Traksy train HTTP ${res.status}`);
  const html = await res.text();
  const parsed = parseTraksyTrainPage(html, uid, date);
  if (!parsed.stops.length) throw new Error('Traksy train sheet had no stops');
  return parsed;
}

async function getTraksyTrain(uid, date) {
  const key = `${uid}|${date}`;
  const now = Date.now();
  const hit = traksyTrainCache.get(key);
  if (hit && hit.expires > now) return { parsed: hit.parsed, source: 'traksy-schedule', ageMs: now - hit.fetchedAt };
  let pending = traksyTrainInFlight.get(key);
  if (!pending) {
    pending = fetchTraksyTrain(uid, date);
    traksyTrainInFlight.set(key, pending);
  }
  try {
    const parsed = await pending;
    const fetchedAt = Date.now();
    traksyTrainCache.set(key, { parsed, fetchedAt, expires: fetchedAt + TRAKSY_TRAIN_TTL_MS });
    if (traksyTrainCache.size > 160) traksyTrainCache.delete(traksyTrainCache.keys().next().value);
    return { parsed, source: 'traksy-schedule', ageMs: 0 };
  } catch (err) {
    if (hit) {
      console.warn(`[traksy] train fetch failed for ${key} (${err.message}); serving stale schedule`);
      return { parsed: hit.parsed, source: 'traksy-schedule-stale', ageMs: Date.now() - hit.fetchedAt };
    }
    throw err;
  } finally {
    if (traksyTrainInFlight.get(key) === pending) traksyTrainInFlight.delete(key);
  }
}

const SVC_SIMPLE_TITLEROWS_HTML = `<div class="titlerow">
  <div class="lor"></div>
  <div class="location"></div>
  <div class="platform"></div>
  <div class="gbtt title h">Planned</div>
  <div class="realtime title">Realtime</div>
</div>
<div class="titlerow">
  <div class="lor"></div>
  <div class="location">Location</div>
  <div class="platform">Pl</div>
  <div class="gbtt arr h">Arr</div>
  <div class="gbtt dep h">Dep</div>
  <div class="realtime arr">Arr</div>
  <div class="realtime dep">Dep</div>
  <div class="realtime delay">Dly</div>
</div>`;

const SVC_DETAILED_TITLEROWS_HTML = `<div class="titlerow">
  <div class="location"></div>
  <div class="platform"></div>
  <div class="gbtt title">GBTT</div>
  <div class="wtt title">WTT</div>
  <div class="realtime title"><span class="hide-for-medium">RTT</span><span class="show-for-medium">Realtime</span></div>
  <div class="route title">Route</div>
</div>
<div class="titlerow">
  <div class="location">Location</div>
  <div class="platform">Pl</div>
  <div class="gbtt"><div class="arr">Arr</div><div class="dep">Dep</div></div>
  <div class="wtt"><div class="arr">Arr</div><div class="dep">Dep</div></div>
  <div class="realtime"><div class="arr">Arr</div><div class="dep">Dep</div></div>
  <div class="delay">Dly</div>
  <div class="route"><div class="path">Path</div><div class="line">Line</div></div>
</div>`;

function traksyDelayInfo(stop) {
  const arrDelay = parseTraksyDelayCode(stop.arrDelay);
  const depDelay = parseTraksyDelayCode(stop.depDelay);
  return { arrDelay, depDelay, effective: depDelay.kind ? depDelay : arrDelay };
}

function traksyDirectionDelay(info, which) {
  if (which === 'arr') return info.arrDelay.kind ? info.arrDelay : info.depDelay;
  return info.depDelay.kind ? info.depDelay : info.arrDelay;
}

// RTT marks a scheduled public call as "Not stopping" when the train passes
// without a platform. On Traksy those rows have an empty platform, an arrival
// delay, and no departure delay (other stops either carry a platform or have
// both arrival and departure delay codes).
function traksyIsPassStation(stop) {
  if (!stop.crs || stop.pass) return false;
  if (stop.platform) return false;
  if (!stop.arr || !stop.dep) return false;
  const arrKind = parseTraksyDelayCode(stop.arrDelay).kind;
  const depKind = parseTraksyDelayCode(stop.depDelay).kind;
  return Boolean(arrKind) && !depKind;
}

function inferCrsForPassRow(stop) {
  if (stop.crs) return stop.crs;
  const key = normalizeStationName(stop.name);
  if (!key) return '';
  const hit = stations.find((s) => normalizeStationName(s.description || s.name || '') === key);
  return hit ? hit.crs : '';
}

function traksyRowIdentity(stop) {
  const crs = stop.crs || inferCrsForPassRow(stop);
  const fullName = crs ? stationNameForCrs(crs) : '';
  const plainLabel = fullName || stop.name;
  return { crs, plainLabel, detailLabel: crs ? `${plainLabel} [${crs}]` : plainLabel };
}

function traksyLinkHtml(stop, date, mode, time, label, simple) {
  const crs = stop.crs || inferCrsForPassRow(stop);
  const hhmm = String(time || '').replace(':', '').replace(/[^0-9]/g, '').slice(0, 4);
  const href = crs ? `/search/${mode}/gb-nr:${crs}/${date}${hhmm ? '/' + hhmm : ''}` : '';
  if (!href) return `<span class="name">${escapeHtml(label)}</span>`;
  const inner = simple && crs
    ? `<span class="crs" aria-hidden="true">${crs}</span>${escapeHtml(label)}`
    : escapeHtml(label);
  return `<a href="${href}" class="name" rel="nofollow">${inner}</a>`;
}

function traksyPlatformHtml(platform) {
  return platform
    ? `<div class="platform c act ">${escapeHtml(platform)}</div>`
    : '<div class="platform"></div>';
}

function traksyPassPlatform(stop) {
  const code = String(stop.pathCode || '').trim();
  if (/^\d+[A-Za-z]?$/.test(code)) return code;
  const plat = String(stop.platform || '').trim();
  return /^\d+[A-Za-z]?$/.test(plat) ? plat : '';
}

function traksyActualOnBase(base, delayInfo, detailed) {
  const mins = railTimeMinutes(base);
  if (!Number.isFinite(mins)) return '';
  const delta = delayInfo && delayInfo.kind ? Number(delayInfo.minutes) || 0 : 0;
  return detailed ? railMinutesHHMMFrac(mins + delta) : railMinutesHHMM(mins + delta);
}

function traksyPublicActual(stop, which, detailed) {
  const info = traksyDelayInfo(stop);
  const passStation = traksyIsPassStation(stop);
  if (which === 'dep') {
    const base = passStation ? (stop.depWtt || stop.dep) : stop.dep;
    return traksyActualOnBase(base, traksyDirectionDelay(info, 'dep'), detailed);
  }
  return traksyActualOnBase(stop.arr, traksyDirectionDelay(info, 'arr'), detailed);
}

function traksyPassActual(stop, detailed) {
  const info = traksyDelayInfo(stop);
  return traksyActualOnBase(stop.arrWtt || stop.arr, traksyDirectionDelay(info, 'arr'), detailed);
}

function traksyRealtimeClass(delayInfo, actual) {
  if (!actual) return '';
  const visual = railDelayVisual(delayInfo);
  return visual.show ? visual.cls : 'rt';
}

function traksyDelayHtml(delayInfo, publicRow) {
  const visual = railDelayVisual(delayInfo);
  if (visual.show) return `<div class="delay ${visual.cls}">${visual.text}</div>`;
  if (publicRow) return '<div class="delay nil"></div>';
  return delayInfo && delayInfo.kind ? '<div class="delay nil"></div>' : '<div class="delay"></div>';
}

function traksySimpleRow(stop, date, fallbackTime, index, total) {
  const info = traksyDelayInfo(stop);
  const passStation = traksyIsPassStation(stop);
  const lor = index === 0 ? 'lo' : index === total - 1 ? 'lt' : 'li';
  const { plainLabel } = traksyRowIdentity(stop);
  const nameHtml = traksyLinkHtml(stop, date, 'simple', stop.dep || stop.arr || fallbackTime, plainLabel, true);
  const platformHtml = passStation ? '<div class="platform"></div>' : traksyPlatformHtml(stop.platform);
  const gbttArr = railTimeHHMM(stop.arr);
  const gbttDep = railTimeHHMM(stop.dep);
  const gbttHtml = `<div class="gbtt arr h${gbttArr ? ' c' : ' '}">${escapeHtml(gbttArr)}</div><div class="gbtt dep h${gbttDep ? ' c' : ' '}">${escapeHtml(gbttDep)}</div>`;
  if (passStation) {
    return `<div class="location call public  "><div class="lor ${lor}     "></div><div class="location">${nameHtml}</div>${platformHtml}${gbttHtml}<div class="realtime cancel">Not stopping</div></div>`;
  }
  const arrActual = traksyPublicActual(stop, 'arr', false);
  const depActual = traksyPublicActual(stop, 'dep', false);
  const arrCls = traksyRealtimeClass(traksyDirectionDelay(info, 'arr'), arrActual);
  const depCls = traksyRealtimeClass(traksyDirectionDelay(info, 'dep'), depActual);
  const arrHtml = arrActual ? `<div class="realtime arr ${arrCls} act">${escapeHtml(arrActual)}</div>` : '<div class="realtime arr"></div>';
  const depHtml = depActual ? `<div class="realtime dep ${depCls} act">${escapeHtml(depActual)}</div>` : '<div class="realtime dep"></div>';
  const visual = railDelayVisual(info.effective);
  const delayHtml = visual.show ? `<div class="realtime delay ${visual.cls}">${visual.text}</div>` : '<div class="realtime delay"></div>';
  return `<div class="location call public  "><div class="lor ${lor}     "></div><div class="location">${nameHtml}</div>${platformHtml}${gbttHtml}${arrHtml}${depHtml}${delayHtml}</div>`;
}

function traksyDetailedPublicRow(stop, date, fallbackTime) {
  const info = traksyDelayInfo(stop);
  const passStation = traksyIsPassStation(stop);
  const { detailLabel } = traksyRowIdentity(stop);
  const nameHtml = traksyLinkHtml(stop, date, 'detailed', stop.dep || stop.arr || fallbackTime, detailLabel, false);
  const platformHtml = traksyPlatformHtml(stop.platform);
  const gbttArr = railTimeHHMM(stop.arr);
  const gbttDep = railTimeHHMM(stop.dep);
  const wttArr = railTimeHHMMFrac(stop.arrWtt || stop.arr);
  const wttDep = railTimeHHMMFrac(stop.depWtt || stop.dep);
  const gbttHtml = `<div class="gbtt"><div class="arr h${gbttArr ? ' c' : ' '}">${escapeHtml(gbttArr)}</div><div class="dep h${gbttDep ? ' c' : ' '}">${escapeHtml(gbttDep)}</div></div>`;
  const wttHtml = `<div class="wtt"><div class="arr">${escapeHtml(wttArr)}</div><div class="dep">${escapeHtml(wttDep)}</div></div>`;
  let realtimeHtml;
  if (passStation) {
    const depActual = traksyPublicActual(stop, 'dep', true);
    const depCls = traksyRealtimeClass(traksyDirectionDelay(info, 'dep'), depActual);
    const depHtml = depActual
      ? `<div class="dep ${depCls} act"><span tooltip="TD">${escapeHtml(depActual)}</span></div>`
      : '<div class="dep"></div>';
    realtimeHtml = `<div class="realtime"><div class="pass">pass</div>${depHtml}</div>`;
  } else {
    const arrActual = traksyPublicActual(stop, 'arr', true);
    const depActual = traksyPublicActual(stop, 'dep', true);
    const arrCls = traksyRealtimeClass(traksyDirectionDelay(info, 'arr'), arrActual);
    const depCls = traksyRealtimeClass(traksyDirectionDelay(info, 'dep'), depActual);
    const arrHtml = arrActual
      ? `<div class="arr ${arrCls} act"><span tooltip="TD">${escapeHtml(arrActual)}</span></div>`
      : '<div class="arr"></div>';
    const depHtml = depActual
      ? `<div class="dep ${depCls} act"><span tooltip="TD">${escapeHtml(depActual)}</span></div>`
      : '<div class="dep"></div>';
    realtimeHtml = `<div class="realtime">${arrHtml}${depHtml}</div>`;
  }
  return `<div class="location call public  "><div class="location">${nameHtml}</div>${platformHtml}${gbttHtml}${wttHtml}${realtimeHtml}${traksyDelayHtml(info.effective, true)}<div class="route"><div class="path"></div><div class="line"></div></div></div>`;
}

function traksyDetailedPassRow(stop, date, fallbackTime) {
  const info = traksyDelayInfo(stop);
  const { detailLabel } = traksyRowIdentity(stop);
  const passTime = stop.arrWtt || stop.arr || '';
  const nameHtml = traksyLinkHtml(stop, date, 'detailed', passTime || fallbackTime, detailLabel, false);
  const platformHtml = traksyPlatformHtml(traksyPassPlatform(stop));
  const delayInfo = traksyDirectionDelay(info, 'arr');
  const hasDelay = Boolean(delayInfo.kind);
  const actual = traksyPassActual(stop, true);
  const rtCls = traksyRealtimeClass(delayInfo, actual);
  const realtimeHtml = hasDelay && actual
    ? `<div class="realtime"><div class="pass">pass</div><div class="dep ${rtCls} act"><span tooltip="TD">${escapeHtml(actual)}</span></div></div>`
    : '<div class="realtime"><div class="pass">pass</div><div class="noreport">No report</div></div>';
  return `<div class="location   pass "><div class="location">${nameHtml}</div>${platformHtml}<div class="gbtt"><div class="arr h"></div><div class="dep h"></div></div><div class="wtt"><div class="pass">pass</div><div class="dep">${escapeHtml(railTimeHHMMFrac(passTime))}</div></div>${realtimeHtml}${traksyDelayHtml(delayInfo, false)}<div class="route"><div class="path"></div><div class="line"></div></div></div>`;
}

function traksySimpleMenu() {
  return `<div class="callout"><ul>
  <li><i class="glyphicons glyphicons-user"></i>Standard class only seating</li>
  <li><i class="glyphicons glyphicons-card-diamonds"></i>Reservations available</li>
</ul></div>`;
}

function traksyDetailedMenu(ctx) {
  return `<div class="callout infopanel"><ul>
  <li><i class="glyphicons glyphicons-database"></i>UID ${escapeHtml(ctx.uidClean)}, identity ${escapeHtml(ctx.headcode)}<br>Schedule from the Traksy train sheet</li>
  <li><i class="glyphicons glyphicons-calendar"></i>${escapeHtml(ctx.dateLabel)}</li>
  <li><i class="glyphicons glyphicons-folder-open"></i>Service details from the Traksy train sheet</li>
</ul></div>
<div class="callout infopanel"><ul>
  <li><i class="glyphicons glyphicons-train"></i>${escapeHtml(ctx.operator)}</li>
  <li><i class="glyphicons glyphicons-user"></i>Standard class only seating</li>
  <li><i class="glyphicons glyphicons-card-diamonds"></i>Reservations available</li>
</ul></div>
<div class="callout infopanel"><ul>
  <li><i class="glyphicons glyphicons-clock"></i>Live running via Traksy</li>
  <li><i class="glyphicons glyphicons-globe"></i><a href="${escapeHtml(ctx.mapHref)}">Open live map</a></li>
  ${ctx.backHref ? `<li><i class="glyphicons glyphicons-arrow-left"></i><a href="${escapeHtml(ctx.backHref)}">Back to board</a></li>` : ''}
</ul></div>
<div id="data-toggle"><div id="data-show"><a href="#">Show train information ⇣</a></div><div id="data-hide" style="display: none"><a href="#">Hide train information ⇡</a></div></div>`;
}

function traksyServiceContext({ uid, date, parsed, detailed, backHref }) {
  const uidClean = uid.replace(/^gb-nr:/i, '').toUpperCase();
  const headcode = parsed.headcode || uidClean;
  const departTime = String(parsed.departTime || '').replace(/[^0-9]/g, '').slice(0, 4);
  const from = parsed.from || '';
  const to = parsed.to || '';
  const routeTitle = [from, to].filter(Boolean).join(' to ') || headcode;
  const dateLabel = rttDateLabel(date);
  const operator = parsed.operator || 'Train operator';
  const servicePath = `gb-nr:${uidClean}`;
  const titlePrefix = detailed ? `${headcode} ` : '';
  const timePrefix = departTime ? `${departTime} ` : '';
  const pageTitle = `${titlePrefix}${timePrefix}${routeTitle} on ${dateLabel} | JJTrains`;
  const description = `Real-time running for ${titlePrefix}${timePrefix}departure from ${from} to ${to} on ${dateLabel}. Timings, platforms and delays from JJTrains.`;
  const canonicalPath = `/service/${servicePath}/${date}${detailed ? '/detailed' : ''}`;
  const mapHref = `/traksy?headcode=${encodeURIComponent(headcode)}&uid=${encodeURIComponent(uidClean)}&date=${encodeURIComponent(date)}`;
  const today = ukToday();
  const whenLabel = date === today ? 'Departing today' : date > today ? `Departing on ${dateLabel}` : `Departed on ${dateLabel}`;
  const headerHtml = `${detailed ? `${escapeHtml(headcode)} ` : ''}${departTime ? `${escapeHtml(departTime)} ` : ''}${from ? escapeHtml(from) : ''}${to ? ` <small>to</small> ${escapeHtml(to)}` : ''}`;
  return { uidClean, headcode, departTime, from, to, routeTitle, dateLabel, operator, servicePath, pageTitle, description, canonicalPath, mapHref, whenLabel, headerHtml, backHref };
}

function traksyServiceTitleHtml(ctx) {
  return `<div id="servicetitle">
  <div><h3>
    <div class="header" role="text">${ctx.headerHtml}</div><small>${escapeHtml(ctx.whenLabel)}</small>
  </h3></div>
  <div class="toc h3" role="text"><small class="show-for-medium">operated by</small><div>${escapeHtml(ctx.operator)}</div></div>
</div>`;
}

function prepareTraksyServiceShell(ctx, detailed) {
  const tpl = loadFallbackShell('service-Y20544.html');
  let out = retargetShellHead(tpl, {
    title: ctx.pageTitle,
    description: ctx.description,
    canonicalPath: ctx.canonicalPath,
  });
  out = out.replace(/<body\b[^>]*>/i, detailed
    ? '<body class="train detail panels pax rt" id="train_detailed">'
    : '<body class="train detail gridpanels rt" id="train_simple">');
  const dgIdx = out.indexOf('id="traindiagram-parent-container"');
  if (dgIdx >= 0) {
    const gridStart = out.lastIndexOf('<div class="grid-container">', dgIdx);
    if (gridStart >= 0) {
      const close = findMatchingDivClose(out, gridStart);
      if (close) out = out.slice(0, gridStart) + out.slice(close.end);
    }
  }
  const titleIdx = out.indexOf('<div id="servicetitle">');
  if (titleIdx < 0) throw new Error('service shell servicetitle missing');
  return replaceOuterDiv(out, titleIdx, traksyServiceTitleHtml(ctx));
}

function traksyReplacePaneGrid(out, paneGridHtml) {
  const menuIdx = out.indexOf('id="menu"');
  const paneGridStart = menuIdx >= 0 ? out.lastIndexOf('<div class="grid-container">', menuIdx) : -1;
  if (paneGridStart < 0) throw new Error('service shell pane grid missing');
  return replaceOuterDiv(out, paneGridStart, paneGridHtml);
}

function renderTraksySimpleServicePage({ uid, date, parsed, backHref }) {
  const ctx = traksyServiceContext({ uid, date, parsed, detailed: false, backHref });
  let out = prepareTraksyServiceShell(ctx, false);
  const stops = parsed.stops.filter((stop) => !stop.pass);
  const rows = stops.map((stop, index) => traksySimpleRow(stop, date, ctx.departTime, index, stops.length)).join('');
  const paneGridHtml = `<div class="grid-container">
  <div class="panelcontainer small-right">
    <div id="train-status"></div>
    <div class="panel large" id="detailpane">
      <div class="callout service">
        <div class="locationlist">
          ${SVC_SIMPLE_TITLEROWS_HTML}
          ${rows}
        </div>
        <div class="alter-type"><a href="/service/${ctx.servicePath}/${date}/detailed" class="button secondary hollow">Go to detailed version</a></div>
      </div>
    </div>
    <div id="menu" class="panel small detail-info">
      ${traksySimpleMenu()}
    </div>
  </div>
</div>`;
  return traksyReplacePaneGrid(out, paneGridHtml);
}

function renderTraksyDetailedServicePage({ uid, date, parsed, backHref }) {
  const ctx = traksyServiceContext({ uid, date, parsed, detailed: true, backHref });
  let out = prepareTraksyServiceShell(ctx, true);
  const rows = parsed.stops
    .map((stop) => (stop.pass ? traksyDetailedPassRow(stop, date, ctx.departTime) : traksyDetailedPublicRow(stop, date, ctx.departTime)))
    .join('');
  const paneGridHtml = `<div class="grid-container">
  <div class="panelcontainer">
    <div id="menu" class="panel small detail-info">
      ${traksyDetailedMenu(ctx)}
    </div>
    <div class="panel large" id="detailpane">
      <div class="callout service">
        <div class="locationlist">
          ${SVC_DETAILED_TITLEROWS_HTML}
          ${rows}
        </div>
        <div class="alter-type"><a href="/service/${ctx.servicePath}/${date}" class="button secondary hollow">Go to simple version</a></div>
      </div>
    </div>
  </div>
</div>`;
  return traksyReplacePaneGrid(out, paneGridHtml);
}

function renderTraksyServicePage({ uid, date, parsed, backHref, detailed = false }) {
  return detailed
    ? renderTraksyDetailedServicePage({ uid, date, parsed, backHref })
    : renderTraksySimpleServicePage({ uid, date, parsed, backHref });
}

function safeBoardBackHref(req) {
  const ref = String(req.headers.referer || '');
  if (!ref) return '';
  try {
    const u = new URL(ref);
    if (u.host !== req.headers.host) return '';
    const p = u.pathname + u.search;
    if (/^\/search\/(?:simple|detailed)\/gb-nr:[A-Za-z0-9]+(?:\/arrivals)?\/?(?:\?[^\s"'<>]*)?$/i.test(p)) return p;
  } catch {}
  return '';
}

async function serveLivePage(res, target, extraHeaders = {}) {
  if (!CHROME_PATH) {
    return send(res, 503, noticePage('Live capture unavailable', 'No Chrome/Edge executable was found for on-demand page capture. Only pre-captured snapshots are being served.'), { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-rtt-local-mirror': 'capture-unavailable', ...extraHeaders });
  }
  try {
    const { html, source, ageMs } = await getLivePage(target);
    send(res, 200, rewriteHtml(html), {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-rtt-local-mirror': source,
      'x-rtt-capture-age-ms': String(ageMs ?? 0),
      ...extraHeaders,
    });
  } catch (err) {
    if (!err.paused) console.warn(`[capture] failed for ${target}: ${err.message}`);
    sendCaptureFailure(res, target, err);
  }
}

function sendLiveHtml(res, html, source, ageMs, extraHeaders = {}) {
  return send(res, 200, rewriteHtml(html), {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-rtt-local-mirror': source,
    'x-rtt-capture-age-ms': String(ageMs ?? 0),
    ...extraHeaders,
  });
}

async function serveStationBoard(res, { target, crs, direction, detailed, snapshotNames = [] }) {
  let failure = null;
  if (CHROME_PATH && Date.now() >= capturePausedUntil) {
    try {
      const { html, source, ageMs } = await getLivePage(target);
      return sendLiveHtml(res, html, source, ageMs);
    } catch (err) {
      failure = err;
      if (!err.paused) console.warn(`[capture] failed for ${target}: ${err.message}`);
    }
  } else if (CHROME_PATH) {
    failure = capturePausedError();
  }
  if (/^[A-Z]{3}$/.test(crs)) {
    try {
      const { board, source, ageMs } = await getNreBoard(crs, direction);
      if (detailed) await enrichBoardHeadcodes(board);
      return sendLiveHtml(res, renderNreBoardPage({ crs, direction, detailed, board }), source, ageMs);
    } catch (err) {
      console.warn(`[nre] board fallback failed for ${crs} ${direction}: ${err.message}`);
      failure = failure || err;
    }
  }
  for (const name of snapshotNames) {
    if (serveSnapshot(res, name, { 'x-rtt-local-mirror': 'snapshot-fallback' })) return;
  }
  return sendCaptureFailure(res, target, failure || new Error('no live data source available'));
}

async function serveServicePage(res, { req, target, uid, date, detailed = false, snapshotNames = [] }) {
  let failure = null;
  if (CHROME_PATH && Date.now() >= capturePausedUntil) {
    try {
      const { html, source, ageMs } = await getLivePage(target);
      return sendLiveHtml(res, html, source, ageMs);
    } catch (err) {
      failure = err;
      if (!err.paused) console.warn(`[capture] failed for ${target}: ${err.message}`);
    }
  } else if (CHROME_PATH) {
    failure = capturePausedError();
  }
  const cleanUid = uid.replace(/^gb-nr:/i, '');
  if (/^[A-Za-z0-9_-]{2,24}$/.test(cleanUid) && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    try {
      const { parsed, source, ageMs } = await getTraksyTrain(cleanUid, date);
      const html = renderTraksyServicePage({ uid: cleanUid, date, parsed, backHref: safeBoardBackHref(req), detailed });
      return sendLiveHtml(res, html, source, ageMs);
    } catch (err) {
      console.warn(`[traksy] service fallback failed for ${cleanUid}/${date}: ${err.message}`);
      failure = failure || err;
    }
  }
  for (const name of snapshotNames) {
    if (serveSnapshot(res, name, { 'x-rtt-local-mirror': 'snapshot-fallback' })) return;
  }
  return sendCaptureFailure(res, target, failure || new Error('no live data source available'));
}

function sendCaptureFailure(res, target, err) {
  send(res, 502, noticePage('Could not load that page', `The live board for <code>${escapeHtml(target)}</code> could not be loaded just now (${escapeHtml(err.message)}). <a href="">Reload</a> to try again, or <a href="/search/">search for another station</a>.`), {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-rtt-local-mirror': 'capture-failed',
  });
}

const LIVE_PAGE_PREFIXES = ['/search/', '/service/', '/about', '/help', '/plus', '/vehicles/', '/fleet/', '/tocs/', '/stations/', '/locations/', '/news', '/engineers/', '/timings/', '/map'];

function isGenericLiveRoute(pathname) {
  return LIVE_PAGE_PREFIXES.some((prefix) => pathname === prefix.replace(/\/$/, '') || pathname.startsWith(prefix));
}

function knownCapturedStations() {
  const crs = new Set();
  for (const file of listSnapshots()) {
    let m = file.match(/^(?:simple|detailed)-([A-Z0-9]{3})(?:-arrivals)?\.html$/i);
    if (m) crs.add(m[1].toUpperCase());
  }
  return [...crs].sort();
}

function notFound(res, pathname) {
  const crsList = knownCapturedStations();
  const stationLinks = crsList.map((crs) => {
    const station = stations.find((s) => s.crs === crs);
    const name = station ? station.description : crs;
    return `<li><a href="/search/simple/gb-nr:${crs}">${escapeHtml(name)} (${crs}) departures</a> · <a href="/search/simple/gb-nr:${crs}/arrivals">arrivals</a> · <a href="/search/detailed/gb-nr:${crs}">detailed</a></li>`;
  }).join('');
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Not found | JJTrains (local mirror)</title><style>body{font-family:system-ui,Segoe UI,sans-serif;background:#f4f6f8;color:#17212b;margin:0;padding:48px 20px}main{max-width:760px;margin:0 auto;background:#fff;border:1px solid #dde3e8;border-radius:12px;padding:28px 32px;box-shadow:0 8px 30px rgba(0,0,0,.06)}h1{margin-top:0;font-size:24px}code{background:#eef2f5;padding:2px 6px;border-radius:4px}a{color:#0b63ce}li{line-height:1.8}</style></head><body><main><h1>No route or snapshot for this path</h1><p><code>${escapeHtml(pathname)}</code></p><p>Captured stations in this local mirror:</p><ul>${stationLinks || '<li>(none)</li>'}</ul><p>Any other station or service page is captured live on first request (about 5 seconds) and cached. Try searching from <a href="/">the home page</a> or <a href="/search/detailed/">detailed search</a>.</p><p><a href="/">Home</a> · <a href="/search/">Search</a> · <a href="/about/">About</a> · <a href="/help/">Help</a> · <a href="/plus/">JJ+</a></p></main></body></html>`;
  send(res, 404, html, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// --- Traksy live-map embedding ------------------------------------------------
// The Traksy map URL is /live/M+<mapId>+<locationRef>+0+<headcode>. mapId and
// locationRef come from /locations (protobuf) joined with the mapLocations
// pairs the Traksy app stores in localStorage. The current map area for a train
// is derived from the last reported row on its Realtime Trains service page.

function decodeEntitiesLite(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function normalizeStationName(raw) {
  return decodeEntitiesLite(raw)
    .replace(/\[[A-Z0-9]{3}\]\s*$/i, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\bjn\b\.?/g, 'junction')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function cleanStationLabel(raw) {
  return decodeEntitiesLite(raw).replace(/\s*\[[A-Z0-9]{3}\]\s*$/i, '').trim();
}

function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [Number(result), pos];
    shift += 7n;
    if (shift > 63n) throw new Error('varint too long');
  }
  throw new Error('truncated varint');
}

function readProtoFields(buf) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    let tag;
    [tag, pos] = readVarint(buf, pos);
    const field = tag >> 3;
    const wire = tag & 7;
    if (wire === 0) {
      let value;
      [value, pos] = readVarint(buf, pos);
      out.push([field, 'varint', value]);
    } else if (wire === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      if (pos + len > buf.length) throw new Error('truncated length-delimited field');
      out.push([field, 'bytes', buf.subarray(pos, pos + len)]);
      pos += len;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) throw new Error('truncated fixed32 field');
      out.push([field, 'fixed32', buf.subarray(pos, pos + 4)]);
      pos += 4;
    } else if (wire === 1) {
      if (pos + 8 > buf.length) throw new Error('truncated fixed64 field');
      out.push([field, 'fixed64', buf.subarray(pos, pos + 8)]);
      pos += 8;
    } else {
      throw new Error('unsupported wire type ' + wire);
    }
  }
  return out;
}

function buildTraksyIndex() {
  try {
    if (!fs.existsSync(TRAKSY_LOCATIONS_PATH) || !fs.existsSync(TRAKSY_MAPLOC_PATH)) return null;
    const mapIdByLocation = new Map(JSON.parse(fs.readFileSync(TRAKSY_MAPLOC_PATH, 'utf8')));
    const entries = [];
    let id = -1;
    for (const [field, wire, value] of readProtoFields(fs.readFileSync(TRAKSY_LOCATIONS_PATH))) {
      if (field !== 1 || wire !== 'bytes') continue;
      let delta = 0;
      const loc = {};
      for (const [f, w, v] of readProtoFields(value)) {
        if (f === 8) delta = v;
        else if (w === 'bytes') loc[f] = v.toString('utf8');
        else loc[f] = v;
      }
      id += 1 + delta;
      const mapId = mapIdByLocation.get(id);
      if (!Number.isInteger(mapId) || !loc[5] || !loc[3]) continue;
      entries.push({ id, mapId, ref: String(loc[3]), name: String(loc[5]), type: Number(loc[7] || 0) });
    }
    const byName = new Map();
    for (const entry of entries) {
      const key = normalizeStationName(entry.name);
      if (!key) continue;
      const list = byName.get(key);
      if (list) list.push(entry);
      else byName.set(key, [entry]);
    }
    for (const list of byName.values()) {
      list.sort((a, b) => (a.type === 50 ? 0 : 1) - (b.type === 50 ? 0 : 1) || a.id - b.id);
    }
    return { entries, byName };
  } catch (err) {
    console.warn(`[traksy] location index unavailable: ${err.message}`);
    return null;
  }
}

const traksyIndex = buildTraksyIndex();
const traksyPositionCache = new Map();

function lookupTraksyLocation(name) {
  if (!traksyIndex) return null;
  const key = normalizeStationName(name);
  if (!key) return null;
  const list = traksyIndex.byName.get(key);
  return list && list.length ? list[0] : null;
}

function lookupTraksyStopLocation(stop) {
  if (stop.crs) {
    const fullName = stationNameForCrs(stop.crs);
    if (fullName) {
      const hit = lookupTraksyLocation(fullName);
      if (hit) return hit;
    }
  }
  return lookupTraksyLocation(stop.name);
}

function parseRttRows(html) {
  const rows = [];
  for (const chunk of html.split('<div class="location ').slice(1)) {
    const quote = chunk.indexOf('"');
    if (quote < 0 || quote > 160) continue;
    const cls = chunk.slice(0, quote);
    const nameMatch = chunk.match(/<a\b[^>]*\bclass="name"[^>]*>([\s\S]*?)<\/a>/);
    if (!nameMatch) continue;
    const name = decodeEntitiesLite(nameMatch[1].replace(/<[^>]+>/g, '')).trim();
    if (!name) continue;
    const rtStart = chunk.indexOf('<div class="realtime">');
    let actual = false;
    if (rtStart >= 0) {
      const delayAt = chunk.indexOf('<div class="delay', rtStart + 20);
      const rt = chunk.slice(rtStart, delayAt > rtStart ? delayAt : rtStart + 900);
      actual = /class="[^"]*\brt act\b[^"]*"/.test(rt);
    }
    rows.push({ cls, name, actual, call: /\bcall public\b/.test(cls) });
  }
  return rows;
}

function ukToday() {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

async function resolveTraksyPositionFromSchedule(uid, date, headcodeHint) {
  let train;
  try {
    train = await getTraksyTrain(uid, date);
  } catch (err) {
    console.warn(`[traksy] schedule unavailable for ${uid}/${date}: ${err.message}`);
    return null;
  }
  const parsed = train.parsed || {};
  const stops = Array.isArray(parsed.stops) ? parsed.stops : [];
  if (!stops.length) return null;
  const rows = stops.map((stop) => {
    const arrKind = parseTraksyDelayCode(stop.arrDelay).kind;
    const depKind = parseTraksyDelayCode(stop.depDelay).kind;
    return {
      name: stop.name,
      call: !stop.pass,
      current: Boolean(stop.current),
      actual: Boolean(stop.current) || Boolean(arrKind) || Boolean(depKind),
      hit: lookupTraksyStopLocation(stop),
    };
  });

  let lastActual = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].current) { lastActual = i; break; }
  }
  if (lastActual < 0) {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].actual) { lastActual = i; break; }
    }
  }

  let pick = null;
  let basis = 'origin';
  if (lastActual >= 0) {
    let prev = -1;
    let next = -1;
    for (let i = lastActual; i >= 0; i--) {
      if (rows[i].hit) { prev = i; break; }
    }
    for (let i = lastActual + 1; i < rows.length; i++) {
      if (rows[i].hit) { next = i; break; }
    }
    if (prev >= 0 && next >= 0 && rows[prev].hit.mapId !== rows[next].hit.mapId) {
      pick = { index: next, hit: rows[next].hit };
    } else if (prev >= 0) {
      pick = { index: prev, hit: rows[prev].hit };
    } else if (next >= 0) {
      pick = { index: next, hit: rows[next].hit };
    }
    if (pick) basis = 'reported';
  }
  if (!pick) {
    basis = 'origin';
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].call && rows[i].hit) { pick = { index: i, hit: rows[i].hit }; break; }
    }
    if (!pick) {
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].hit) { pick = { index: i, hit: rows[i].hit }; break; }
      }
    }
  }
  if (!pick) return null;

  return {
    ok: true,
    headcode: String(parsed.headcode || headcodeHint || uid).toUpperCase(),
    mapId: pick.hit.mapId,
    ref: pick.hit.ref,
    mapName: pick.hit.name,
    basis,
    pickAhead: basis === 'reported' && pick.index > lastActual,
    lastReported: lastActual >= 0 ? cleanStationLabel(rows[lastActual].name) : null,
    positionRow: cleanStationLabel(rows[pick.index].name),
    origin: parsed.from || '',
    destination: parsed.to || '',
    rttSource: train.source,
    pageAgeMs: train.ageMs,
  };
}

async function resolveTraksyPosition(uidRaw, dateRaw, headcodeHint) {
  if (!traksyIndex) return { ok: false, reason: 'index-missing' };
  const uid = String(uidRaw || '').replace(/^gb-nr:/i, '').trim();
  const date = String(dateRaw || '').trim();
  if (!/^[A-Za-z0-9_-]{2,24}$/.test(uid)) return { ok: false, reason: 'bad-uid' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, reason: 'bad-date' };

  const cacheKey = `${uid}|${date}|${headcodeHint || ''}`;
  const cached = traksyPositionCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.value;

  const target = `/service/gb-nr:${uid}/${date}/detailed`;
  let page = null;
  try {
    page = await getLivePage(target, TRAKSY_PAGE_MAX_AGE_MS, { waitForFresh: true });
  } catch (err) {
    console.warn(`[traksy] RTT page unavailable for ${target}: ${err.message}; using Traksy schedule`);
  }

  let value = null;
  if (page) {
    let headcode = '';
    let origin = '';
    let destination = '';
    const headerMatch = page.html.match(/<div class="header" role="text">([\s\S]*?)<\/div>/);
    if (headerMatch) {
      const text = decodeEntitiesLite(headerMatch[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      const hm = text.match(/^([0-9][A-Z0-9]{3})\b/);
      if (hm) headcode = hm[1];
      const om = text.match(/^[0-9][A-Z0-9]{3}\s+(?:\d{2,4}\s+)?(.*?)\s+to\s+(.*)$/i);
      if (om) {
        origin = om[1].trim();
        destination = om[2].trim();
      }
    }
    if (!headcode) headcode = String(headcodeHint || '').toUpperCase();

    const rows = parseRttRows(page.html);
    const hits = rows.map((row) => lookupTraksyLocation(row.name));
    let lastActual = -1;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].actual) { lastActual = i; break; }
    }

    let pick = null;
    let basis = '';
    if (lastActual >= 0) {
      basis = 'reported';
      let prev = -1;
      let next = -1;
      for (let i = lastActual; i >= 0; i--) {
        if (hits[i]) { prev = i; break; }
      }
      for (let i = lastActual + 1; i < rows.length; i++) {
        if (hits[i]) { next = i; break; }
      }
      if (prev >= 0 && next >= 0 && hits[prev].mapId !== hits[next].mapId) {
        pick = { index: next, hit: hits[next] };
      } else if (prev >= 0) {
        pick = { index: prev, hit: hits[prev] };
      } else if (next >= 0) {
        pick = { index: next, hit: hits[next] };
      }
    } else {
      basis = 'origin';
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].call && hits[i]) { pick = { index: i, hit: hits[i] }; break; }
      }
      if (!pick) {
        for (let i = 0; i < rows.length; i++) {
          if (hits[i]) { pick = { index: i, hit: hits[i] }; break; }
        }
      }
    }

    value = pick
      ? {
          ok: true,
          headcode,
          mapId: pick.hit.mapId,
          ref: pick.hit.ref,
          mapName: pick.hit.name,
          basis,
          pickAhead: basis === 'reported' && pick.index > lastActual,
          lastReported: lastActual >= 0 ? cleanStationLabel(rows[lastActual].name) : null,
          positionRow: cleanStationLabel(rows[pick.index].name),
          origin,
          destination,
          rttSource: page.source,
          pageAgeMs: page.ageMs,
        }
      : { ok: false, reason: 'no-position', headcode, origin, destination };
  }

  if (!value || !value.ok) {
    const fallback = await resolveTraksyPositionFromSchedule(uid, date, headcodeHint || (value && value.headcode) || '');
    if (fallback && fallback.ok) value = fallback;
  }
  if (!value) value = { ok: false, reason: 'rtt-unavailable' };

  if (traksyPositionCache.size > 400) traksyPositionCache.clear();
  traksyPositionCache.set(cacheKey, { expires: Date.now() + TRAKSY_RESOLVE_CACHE_MS, value });
  return value;
}

// --- Same-origin Traksy live-map proxy ---------------------------------------
// The /traksy iframe is served from /live/* on this origin so the wrapper can
// read the berth DOM, mark watched berths and show the "notify me" picker.
// Traksy's own scripts/styles load from traksy.uk directly, /locations comes
// from the local protobuf cache, and the live feed websocket is tunnelled
// through /ws/* to wss://traksy.uk so document.location.host stays ours.

const TRAKSY_BRIDGE_JS = String.raw`(function () {
  if (window.__rttTraksyBridge) return;
  window.__rttTraksyBridge = true;
  var NativeWebSocket = window.WebSocket;
  function normalizeSocketUrl(raw) {
    try {
      var u = new URL(String(raw), location.href);
      if (u.host === location.host && u.pathname.indexOf('/ws/') === 0) {
        u.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      }
      return u.toString();
    } catch (e) { return raw; }
  }
  function BridgedWebSocket(url, protocols) {
    var target = normalizeSocketUrl(url);
    return protocols === undefined ? new NativeWebSocket(target) : new NativeWebSocket(target, protocols);
  }
  BridgedWebSocket.prototype = NativeWebSocket.prototype;
  ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(function (k) { BridgedWebSocket[k] = NativeWebSocket[k]; });
  window.WebSocket = BridgedWebSocket;
  var nativeFetch = window.fetch ? window.fetch.bind(window) : null;
  if (nativeFetch) {
    window.fetch = function (input, init) {
      try {
        var u = typeof input === 'string' ? new URL(input, location.href) : (input && input.url ? new URL(input.url, location.href) : null);
        if (u && u.origin === location.origin && u.pathname.indexOf('/errors/') === 0) {
          return Promise.resolve(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
        }
      } catch (e) {}
      return nativeFetch(input, init);
    };
  }
})();`;

const traksyLiveHtmlCache = new Map();

function rewriteTraksyLiveHtml(raw) {
  let html = String(raw);
  // The service worker would intercept every root-relative URL on our origin.
  html = html.replace(/<script\b[^>]*>(?:(?!<\/script>)[\s\S])*?navigator\.serviceWorker\.register(?:(?!<\/script>)[\s\S])*?<\/script>/gi, '');
  // Root-relative subresources must load from traksy.uk, not from our origin.
  html = html.replace(/\b(href|src)=(['"])\/(?!\/)/gi, (m, attr, quote) => `${attr}=${quote}${TRAKSY_ORIGIN}/`);
  html = html.replace(/<\/head>/i, () => `<style>.unsupported{display:none!important}</style><script src="/traksy-bridge.js"></script></head>`);
  return html;
}

async function serveTraksyLive(req, res, url) {
  const upstreamPath = url.pathname + url.search;
  const now = Date.now();
  const cached = traksyLiveHtmlCache.get(upstreamPath);
  let html;
  if (cached && cached.expires > now) {
    html = cached.html;
  } else {
    try {
      const upstream = await fetch(TRAKSY_ORIGIN + upstreamPath, {
        headers: {
          'user-agent': TRAKSY_MIRROR_UA,
          'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'en-GB,en;q=0.9',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(15000),
      });
      if (!upstream.ok) {
        console.warn(`[traksy-live] upstream ${upstream.status} for ${upstreamPath}`);
        return send(res, upstream.status === 404 ? 404 : 502, noticePage('Traksy map unavailable', `Traksy returned ${upstream.status} for <code>${escapeHtml(upstreamPath)}</code>. Try refreshing the page.`), { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      }
      html = rewriteTraksyLiveHtml(await upstream.text());
      traksyLiveHtmlCache.set(upstreamPath, { html, expires: now + TRAKSY_LIVE_HTML_TTL_MS });
      if (traksyLiveHtmlCache.size > 40) {
        const oldest = traksyLiveHtmlCache.keys().next().value;
        traksyLiveHtmlCache.delete(oldest);
      }
    } catch (err) {
      console.warn(`[traksy-live] fetch failed for ${upstreamPath}: ${err.message}`);
      return send(res, 502, noticePage('Traksy map unavailable', `Could not reach traksy.uk for <code>${escapeHtml(upstreamPath)}</code> (${escapeHtml(err.message)}). Try refreshing the page.`), { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    }
  }
  send(res, 200, html, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-rtt-local-mirror': 'traksy-live-proxy',
  });
}

let traksyLocationsBytes = null;
async function serveTraksyLocations(req, res) {
  if (!traksyLocationsBytes) {
    if (fs.existsSync(TRAKSY_LOCATIONS_PATH)) {
      traksyLocationsBytes = fs.readFileSync(TRAKSY_LOCATIONS_PATH);
    } else {
      try {
        const upstream = await fetch(`${TRAKSY_ORIGIN}/locations`, {
          headers: { 'user-agent': TRAKSY_MIRROR_UA, 'accept': '*/*' },
          signal: AbortSignal.timeout(15000),
        });
        if (!upstream.ok) return send(res, 502, 'locations unavailable', { 'content-type': 'text/plain; charset=utf-8' });
        traksyLocationsBytes = Buffer.from(await upstream.arrayBuffer());
      } catch (err) {
        console.warn(`[traksy-live] /locations failed: ${err.message}`);
        return send(res, 502, 'locations unavailable', { 'content-type': 'text/plain; charset=utf-8' });
      }
    }
  }
  send(res, 200, traksyLocationsBytes, {
    'content-type': 'application/x-protobuf',
    'cache-control': 'public, max-age=3600',
    'x-rtt-local-mirror': 'traksy-locations',
  });
}

function handleTraksySocketUpgrade(req, socket, head) {
  let pathname = '';
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!/^\/ws\/[A-Za-z0-9_-]+$/.test(pathname) || !key) {
    socket.destroy();
    return;
  }
  const upstream = tls.connect({ host: 'traksy.uk', port: 443, servername: 'traksy.uk' });
  upstream.once('secureConnect', () => {
    const lines = [
      `GET ${pathname} HTTP/1.1`,
      'Host: traksy.uk',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      `Sec-WebSocket-Version: ${req.headers['sec-websocket-version'] || '13'}`,
      'Origin: https://traksy.uk',
      `User-Agent: ${TRAKSY_MIRROR_UA}`,
    ];
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  socket.setTimeout(0);
  socket.setNoDelay(true);
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.destroy());
  upstream.on('error', () => socket.destroy());
  upstream.on('close', () => socket.destroy());
}

// Client-side berth watch UI embedded in the /traksy wrapper page.
const TRAKSY_WATCH_JS = String.raw`(function () {
  'use strict';
  var STORE_KEY = 'rtt.traksy.watches.v1';
  var SOUND_KEY = 'rtt.traksy.sound.v1';
  var ICON = '/assets/img/favicon/favicon-128-fe240911.png';
  var BADGE = '/assets/img/favicon/favicon-32-e2f594ea.png';
  var frame = document.getElementById('rtt-map');
  var frameWrap = frame ? frame.parentElement : null;
  if (!frame || !frameWrap) return;
  var areaLabel = frameWrap.getAttribute('data-area') || 'live map';
  var btn = document.getElementById('rtt-watches-btn');
  var countEl = document.getElementById('rtt-watch-count');
  var panel = document.getElementById('rtt-watch-panel');
  var listEl = document.getElementById('rtt-watch-list');
  var footEl = document.getElementById('rtt-watch-foot');
  var pick = document.getElementById('rtt-pick');
  var pickTitle = document.getElementById('rtt-pick-title');
  var pickState = document.getElementById('rtt-pick-state');
  var pickSub = document.getElementById('rtt-pick-sub');
  var pickBtn = document.getElementById('rtt-pick-notify');
  var pickNote = document.getElementById('rtt-pick-note');
  var pickX = document.getElementById('rtt-pick-x');
  var toastsEl = document.getElementById('rtt-toasts');
  if (!btn || !countEl || !panel || !listEl || !pick || !pickBtn || !toastsEl) return;
  var noteEl = document.getElementById('rtt-note');
  var headingEl = document.getElementById('rtt-heading');
  var subEl = document.getElementById('rtt-sub');
  var codeEl = document.getElementById('rtt-code');
  var openLink = document.getElementById('rtt-open-traksy');
  var watchMapEl = document.getElementById('rtt-watch-map');

  var baseTitle = document.title;
  var UA = String(navigator.userAgent || '');
  var IS_IOS = /iP(hone|ad|od)/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile|Silk|Kindle|Opera Mini/i.test(UA) || IS_IOS || Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);

  var FRAME_CSS = [
    'body.map #main > section.map.schedule svg.map g.berth{cursor:pointer}',
    'body.map #main > section.map.schedule svg.map g.berth>rect{cursor:pointer}',
    'body.map #main > section.map.schedule svg.map g.berth:hover>rect{stroke:#2cc5db !important;stroke-width:2px !important}',
    'body.map #main > section.map.schedule svg.map g.berth.rtt-watched>rect{fill:#08303c !important;stroke:#2cc5db !important;stroke-width:2.6px !important;animation:rttWatchPulse 1.9s ease-in-out infinite}',
    '@keyframes rttWatchPulse{0%,100%{stroke-opacity:1}50%{stroke-opacity:.35}}'
  ].join('\n');

  var doc = null;
  var win = null;
  var observer = null;
  var pollTimer = null;
  var mapKey = '';
  var activeBerth = null;
  var activePickWatched = null;
  var baselines = Object.create(null);
  var mapWatches = [];
  var liveNotes = [];
  var pendingFocusId = null;
  var touchStartInfo = null;
  var watches = loadWatches();
  var soundOn = loadSoundPref();

  // ---- notifications -------------------------------------------------------
  var swReadyPromise = null;
  if ('serviceWorker' in navigator && window.isSecureContext !== false) {
    try {
      swReadyPromise = navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(function () {
        return navigator.serviceWorker.ready;
      }).catch(function () { return null; });
    } catch (e) { swReadyPromise = null; }
  }
  if (navigator.serviceWorker && navigator.serviceWorker.addEventListener) {
    navigator.serviceWorker.addEventListener('message', function (ev) {
      var data = ev.data || {};
      if (!data || data.type !== 'rtt-watch-open') return;
      var w = data.watchId ? findWatch(data.watchId) : null;
      if (!w && data.mapKey === mapKey && data.berthKey) w = findWatch(watchId(mapKey, data.berthKey));
      if (w) focusWatch(w);
    });
  }
  function isStandalone() {
    try {
      return Boolean(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;
    } catch (e) { return false; }
  }
  function isCompact() {
    try {
      return Boolean(window.matchMedia && window.matchMedia('(max-width: 640px)').matches);
    } catch (e) { return window.innerWidth <= 640; }
  }
  function notificationPermission() {
    try {
      if (window.isSecureContext === false) return 'insecure';
      if (!('Notification' in window)) return 'unsupported';
      return Notification.permission;
    } catch (e) { return 'unsupported'; }
  }
  function requestNotifyPermission() {
    return new Promise(function (resolve) {
      var settled = false;
      function done(p) {
        if (settled) return;
        settled = true;
        resolve(p === 'granted' || p === 'denied' ? p : 'default');
      }
      var req;
      try {
        req = Notification.requestPermission(done);
      } catch (e) { done(notificationPermission()); return; }
      if (req && typeof req.then === 'function') {
        req.then(done, function () { done(notificationPermission()); });
      }
    });
  }
  var audioCtx = null;
  var audioMaster = null;
  var activeChime = [];
  function loadSoundPref() {
    try { return localStorage.getItem(SOUND_KEY) !== '0'; } catch (e) { return true; }
  }
  function saveSoundPref() {
    try { localStorage.setItem(SOUND_KEY, soundOn ? '1' : '0'); } catch (e) {}
  }
  function getAudio() {
    if (audioCtx) return audioCtx;
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      audioCtx = new AC();
      audioMaster = audioCtx.createGain();
      audioMaster.gain.value = 1;
      audioMaster.connect(audioCtx.destination);
    } catch (e) { audioCtx = null; audioMaster = null; }
    return audioCtx;
  }
  function stopChime() {
    var list = activeChime;
    activeChime = [];
    for (var i = 0; i < list.length; i++) {
      try { list[i].o.stop(); } catch (e) {}
      try { list[i].o.disconnect(); list[i].g.disconnect(); } catch (e) {}
    }
  }
  function unlockAudio() {
    if (!soundOn) return;
    var ac = getAudio();
    if (!ac) return;
    try {
      if (ac.state === 'suspended' && ac.resume) ac.resume();
      if (!ac.__rttPrimed) {
        ac.__rttPrimed = true;
        var o = ac.createOscillator();
        var g = ac.createGain();
        g.gain.value = 0.0001;
        o.connect(g);
        g.connect(audioMaster);
        o.start();
        o.stop(ac.currentTime + 0.02);
      }
    } catch (e) {}
  }
  function playChime() {
    if (!soundOn) return;
    var ac = getAudio();
    if (!ac || !audioMaster) return;
    try {
      if (ac.state === 'suspended' && ac.resume) ac.resume();
      stopChime();
      var t0 = ac.currentTime + 0.03;
      var notes = [880, 1174.66];
      for (var i = 0; i < notes.length; i++) {
        var o = ac.createOscillator();
        var g = ac.createGain();
        o.type = 'sine';
        o.frequency.value = notes[i];
        var t = t0 + i * 0.16;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.16, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
        o.connect(g);
        g.connect(audioMaster);
        o.start(t);
        o.stop(t + 0.32);
        activeChime.push({ o: o, g: g });
      }
    } catch (e) {}
  }
  function inPageLine() {
    return soundOn ? 'Alerts show in-page with sound.' : 'Alerts show in-page (sound off).';
  }
  function footSoundLine() {
    return soundOn ? 'In-page alerts with sound are on.' : 'In-page alerts are on (sound off).';
  }
  function vibrate(pattern) {
    try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) {}
  }
  function pickNoteFor(perm) {
    if (perm === 'granted') return { text: 'Alerts are on. You will get a notification when a train appears here.', warn: false };
    if (perm === 'insecure') return { text: 'Device notifications need HTTPS or localhost. ' + inPageLine(), warn: true };
    if (perm === 'denied') return { text: 'Notifications are blocked in browser settings. ' + inPageLine(), warn: true };
    if (IS_IOS && !isStandalone()) return { text: 'On iPhone/iPad, add this page to your Home Screen (Share \u2192 Add to Home Screen) to get device notifications. ' + inPageLine(), warn: true };
    if (perm === 'unsupported') return { text: 'This browser has no system notifications. ' + inPageLine(), warn: true };
    return { text: 'You will be asked to allow notifications.', warn: false };
  }
  function watchNoteFor(perm) {
    if (perm === 'granted') return { text: 'Watching this berth. Alerts are on for this device.', warn: false };
    var n = pickNoteFor(perm);
    return { text: 'Watching this berth. ' + n.text, warn: n.warn };
  }
  function renderFoot() {
    if (!footEl) return;
    while (footEl.firstChild) footEl.removeChild(footEl.firstChild);
    var perm = notificationPermission();
    var txt = document.createElement('span');
    txt.className = 'rtt-foot-text';
    var msg;
    if (!mapWatches.length) msg = 'Tap a berth on the map, then \u201CNotify me when a train appears here\u201D.';
    else if (perm === 'granted') msg = 'Alerts on. Tap a berth to watch or unwatch it.';
    else if (perm === 'default') msg = 'Notifications are off. Turn them on to get device alerts.';
    else if (perm === 'insecure') msg = 'Device alerts need HTTPS or localhost. ' + footSoundLine();
    else if (perm === 'denied') msg = 'Notifications are blocked in browser settings. ' + footSoundLine();
    else if (IS_IOS && !isStandalone()) msg = 'Add to Home Screen to unlock device notifications on iPhone/iPad. ' + footSoundLine();
    else msg = 'This browser has no system notifications. ' + footSoundLine();
    txt.textContent = msg;
    footEl.appendChild(txt);
    if (!mapWatches.length) return;
    var actions = document.createElement('div');
    actions.className = 'rtt-foot-actions';
    if (perm === 'default') {
      var eb = document.createElement('button');
      eb.type = 'button';
      eb.className = 'rtt-mini rtt-foot-btn';
      eb.id = 'rtt-enable-alerts';
      eb.textContent = 'Enable alerts';
      eb.addEventListener('click', function (ev) {
        ev.stopPropagation();
        unlockAudio();
        requestNotifyPermission().then(function (res) {
          var n = watchNoteFor(res);
          if (activeBerth) setPickNote(n.text, n.warn);
          renderFoot();
        });
      });
      actions.appendChild(eb);
    }
    var sb = document.createElement('button');
    sb.type = 'button';
    sb.className = 'rtt-mini rtt-foot-btn';
    sb.id = 'rtt-sound-toggle';
    sb.textContent = soundOn ? 'Sound on' : 'Sound off';
    sb.setAttribute('aria-pressed', String(soundOn));
    sb.addEventListener('click', function (ev) {
      ev.stopPropagation();
      soundOn = !soundOn;
      saveSoundPref();
      if (!soundOn) stopChime(); else unlockAudio();
      renderFoot();
    });
    actions.appendChild(sb);
    footEl.appendChild(actions);
  }
  function flashTitle(title) {
    if (!document.hidden) return;
    try { document.title = '\u25CF ' + title; } catch (e) {}
  }
  function restoreTitle() {
    if (document.title !== baseTitle) {
      try { document.title = baseTitle; } catch (e) {}
    }
  }
  function showSystemNotification(w, title, body) {
    if (notificationPermission() !== 'granted') return;
    var data = {
      url: location.pathname + location.search + '#rtt-watch=' + encodeURIComponent(w.id),
      watchId: w.id,
      mapKey: w.mapKey,
      berthKey: w.berthKey,
      title: title,
      body: body
    };
    var opts = {
      body: body,
      tag: 'rtt-berth-' + w.id,
      renotify: true,
      icon: ICON,
      badge: BADGE,
      vibrate: [140, 60, 140],
      data: data
    };
    function viaSw() {
      if (!swReadyPromise) return Promise.reject(new Error('sw unavailable'));
      return swReadyPromise.then(function (reg) {
        if (!reg || typeof reg.showNotification !== 'function') throw new Error('showNotification unavailable');
        return reg.showNotification(title, opts);
      });
    }
    function viaCtor() {
      try {
        var n = new Notification(title, { body: body, tag: opts.tag, renotify: true, icon: ICON, badge: BADGE, vibrate: opts.vibrate, data: data });
        liveNotes.push(n);
        if (liveNotes.length > 12) liveNotes.shift();
        n.onclick = function () {
          try { window.focus(); } catch (e) {}
          focusWatch(w);
          try { n.close(); } catch (e) {}
        };
        return Promise.resolve(n);
      } catch (e) { return Promise.reject(e); }
    }
    var preferSw = IS_MOBILE || isStandalone();
    var first = preferSw ? viaSw : viaCtor;
    var second = preferSw ? viaCtor : viaSw;
    first().catch(function () { return second(); }).catch(function () {});
  }

  // ---- storage -------------------------------------------------------------
  function loadWatches() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return [];
      var arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      return arr.filter(function (w) {
        return w && typeof w.id === 'string' && typeof w.mapKey === 'string' && /^berth-\d+$/.test(String(w.berthKey));
      });
    } catch (e) { return []; }
  }
  function saveWatches() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(watches)); } catch (e) {}
  }
  function watchId(mk, bk) { return mk + '#' + bk; }
  function findWatch(id) {
    for (var i = 0; i < watches.length; i++) if (watches[i].id === id) return watches[i];
    return null;
  }
  function refreshMapWatches() {
    mapWatches = [];
    for (var i = 0; i < watches.length; i++) if (watches[i].mapKey === mapKey) mapWatches.push(watches[i]);
  }

  // ---- berth helpers -------------------------------------------------------
  function berthKeyOf(g) {
    if (!g) return '';
    var m = String(g.getAttribute('class') || '').match(/\bberth-\d+\b/g);
    if (m && m.length) {
      m.sort(function (a, b) { return parseInt(a.slice(6), 10) - parseInt(b.slice(6), 10); });
      return m[0];
    }
    var t = g.querySelector('tspan[id^="berth-"]');
    return t && /^berth-\d+$/.test(t.id) ? t.id : '';
  }
  function labelForKey(key) {
    var n = String(key).replace(/^berth-/, '');
    return 'Berth ' + n;
  }
  function findBerthEl(key) {
    if (!doc || !/^berth-\d+$/.test(key)) return null;
    return doc.querySelector('#main g.berth.' + key);
  }
  function readBerth(el) {
    if (!el) return null;
    var occ = el.classList.contains('occupied');
    var parts = [];
    var spans = el.querySelectorAll('tspan');
    for (var i = 0; i < spans.length; i++) {
      var s = String(spans[i].textContent || '').replace(/\s+/g, ' ').trim();
      if (!s) continue;
      // Traksy appends delay/status suffixes (e.g. "2L20 +3", "5A12 Empty").
      var head = s.split(' ')[0].toUpperCase();
      if (head && parts.indexOf(head) < 0) parts.push(head);
    }
    if (!parts.length && occ) {
      var t = String(el.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) parts.push(t.split(' ')[0].toUpperCase());
    }
    var code = parts.join(' + ');
    return { occ: occ || !!code, code: code };
  }

  // ---- map identity --------------------------------------------------------
  function computeMapKey() {
    var p = '';
    try { p = win.location.pathname || ''; } catch (e) { p = frame.getAttribute('src') || ''; }
    var parts = p.split('/').filter(Boolean);
    if (parts[0] === 'live' && parts[1]) {
      var t = parts[1].split('+');
      if (t[0] === 'M' && t.length >= 4) return 'M+' + t[1] + '+' + t[2] + '+' + t[3];
      return parts[0] + '/' + parts[1];
    }
    return p || 'live';
  }

  // ---- iframe attach / detach ---------------------------------------------
  function injectStyle() {
    if (!doc || !doc.head || doc.getElementById('rtt-watch-style')) return;
    var s = doc.createElement('style');
    s.id = 'rtt-watch-style';
    s.textContent = FRAME_CSS;
    doc.head.appendChild(s);
  }
  function attach() {
    detach();
    var d, w;
    try { d = frame.contentDocument; w = frame.contentWindow; } catch (e) { return; }
    if (!d || !w || !d.body) return;
    doc = d;
    win = w;
    mapKey = computeMapKey();
    pendingFocusId = null;
    refreshMapWatches();
    injectStyle();
    d.addEventListener('click', onFrameClick, true);
    d.addEventListener('touchstart', onFrameTouchStart, { capture: true, passive: true });
    d.addEventListener('touchend', onFrameTouchEnd, { capture: true, passive: true });
    d.addEventListener('touchcancel', onFrameTouchCancel, { capture: true, passive: true });
    w.addEventListener('keydown', onFrameKey, true);
    w.addEventListener('scroll', schedulePositionPick, true);
    w.addEventListener('resize', schedulePositionPick, true);
    try {
      observer = new MutationObserver(function () { tick(); });
      observer.observe(d.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'], characterData: true });
    } catch (e) {}
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(tick, 1500);
    syncWatchedClasses();
    renderAll();
    focusFromHash();
    tick();
  }
  function detach() {
    if (observer) { try { observer.disconnect(); } catch (e) {} observer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (doc) {
      try {
        doc.removeEventListener('click', onFrameClick, true);
        doc.removeEventListener('touchstart', onFrameTouchStart, true);
        doc.removeEventListener('touchend', onFrameTouchEnd, true);
        doc.removeEventListener('touchcancel', onFrameTouchCancel, true);
      } catch (e) {}
    }
    if (win) {
      try {
        win.removeEventListener('keydown', onFrameKey, true);
        win.removeEventListener('scroll', schedulePositionPick, true);
        win.removeEventListener('resize', schedulePositionPick, true);
      } catch (e) {}
    }
    doc = null;
    win = null;
    activeBerth = null;
    activePickWatched = null;
    touchStartInfo = null;
    baselines = Object.create(null);
    if (pick) pick.hidden = true;
  }

  function syncWatchedClasses() {
    if (!doc) return;
    var want = Object.create(null);
    for (var i = 0; i < mapWatches.length; i++) {
      want[mapWatches[i].berthKey] = true;
      var el = findBerthEl(mapWatches[i].berthKey);
      if (el && !el.classList.contains('rtt-watched')) el.classList.add('rtt-watched');
    }
    var marked = doc.querySelectorAll('#main g.berth.rtt-watched');
    for (var j = 0; j < marked.length; j++) {
      var k = berthKeyOf(marked[j]);
      if (!want[k]) marked[j].classList.remove('rtt-watched');
    }
  }

  // ---- watch state / alerts ------------------------------------------------
  function tick() {
    if (!doc || !win) return;
    if (pendingFocusId) {
      var pw = findWatch(pendingFocusId);
      if (!pw) pendingFocusId = null;
      else if (pw.mapKey === mapKey && findBerthEl(pw.berthKey)) {
        pendingFocusId = null;
        focusWatch(pw);
      }
    }
    for (var i = 0; i < mapWatches.length; i++) {
      var w = mapWatches[i];
      var el = findBerthEl(w.berthKey);
      if (!el) continue;
      if (!el.classList.contains('rtt-watched')) el.classList.add('rtt-watched');
      var now = readBerth(el);
      if (!now) continue;
      var prev = baselines[w.id];
      if (!prev) { baselines[w.id] = now; continue; }
      if (now.occ && now.code && (!prev.occ || prev.code !== now.code)) {
        baselines[w.id] = now;
        fireAlert(w, now.code);
      } else if (!now.occ) {
        baselines[w.id] = now;
      } else if (!prev.occ) {
        baselines[w.id] = now;
      }
    }
    if (!panel.hidden) refreshPanelLive();
    if (activeBerth && !pick.hidden) refreshPickLive();
  }

  function fireAlert(w, code) {
    var label = labelForKey(w.berthKey);
    var where = w.mapLabel || areaLabel;
    var title = 'Train ' + code + ' at ' + label;
    var body = 'Just appeared on the ' + where + ' live map.';
    playChime();
    vibrate([140, 60, 140]);
    showToast(w, title, body);
    showSystemNotification(w, title, body);
    flashTitle(title);
  }

  function showToast(w, title, body) {
    var t = document.createElement('div');
    t.className = 'rtt-toast';
    t.setAttribute('role', 'status');
    var b = document.createElement('b');
    b.textContent = title;
    var s = document.createElement('span');
    s.textContent = body;
    t.appendChild(b);
    t.appendChild(s);
    t.addEventListener('click', function () { removeToast(t); focusWatch(w); });
    toastsEl.appendChild(t);
    while (toastsEl.children.length > 3) toastsEl.removeChild(toastsEl.firstChild);
    syncToastSpace();
    setTimeout(function () { removeToast(t); }, 15000);
  }
  function syncToastSpace() {
    try {
      var h = toastsEl.children.length ? toastsEl.offsetHeight + 8 : 0;
      document.documentElement.style.setProperty('--rtt-toast-space', h + 'px');
    } catch (e) {}
  }
  function removeToast(t) {
    if (t && t.parentElement) t.parentElement.removeChild(t);
    syncToastSpace();
  }
  function focusWatch(w) {
    if (!w || !findWatch(w.id)) return;
    if (w.mapKey !== mapKey || !doc) { pendingFocusId = w.id; return; }
    var el = findBerthEl(w.berthKey);
    if (!el) { pendingFocusId = w.id; return; }
    pendingFocusId = null;
    try {
      var r = el.getBoundingClientRect();
      var fw = win.innerWidth || frame.clientWidth || 0;
      var fh = win.innerHeight || frame.clientHeight || 0;
      var off = r.width === 0 || r.height === 0 || r.right < 20 || r.left > fw - 20 || r.bottom < 20 || r.top > fh - 20;
      if (off) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
    } catch (e) {}
  }
  function focusFromHash() {
    var m = /[#&]rtt-watch=([^&]+)/.exec(location.hash || '');
    if (!m) return;
    var id = '';
    try { id = decodeURIComponent(m[1]); } catch (e) { return; }
    var w = findWatch(id);
    if (!w) return;
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {}
    pendingFocusId = w.id;
    if (doc) focusWatch(w);
  }

  // ---- adding / removing ---------------------------------------------------
  function addWatch(key, el) {
    var id = watchId(mapKey, key);
    if (findWatch(id)) return;
    var now = readBerth(el) || { occ: false, code: '' };
    watches.push({ id: id, mapKey: mapKey, berthKey: key, mapLabel: areaLabel, addedAt: Date.now() });
    saveWatches();
    baselines[id] = now;
    refreshMapWatches();
    syncWatchedClasses();
    renderAll();
  }
  function removeWatch(id) {
    var kept = [];
    for (var i = 0; i < watches.length; i++) if (watches[i].id !== id) kept.push(watches[i]);
    watches = kept;
    saveWatches();
    delete baselines[id];
    refreshMapWatches();
    syncWatchedClasses();
    renderAll();
  }
  function renderAll() {
    renderPanel();
    if (activeBerth && !pick.hidden) refreshPickLive();
  }

  // ---- panel ---------------------------------------------------------------
  function renderPanel() {
    while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
    countEl.textContent = String(mapWatches.length);
    btn.classList.toggle('is-on', mapWatches.length > 0);
    btn.setAttribute('aria-label', mapWatches.length ? 'Watched berths: ' + mapWatches.length : 'Watched berths');
    renderFoot();
    if (!mapWatches.length) {
      var empty = document.createElement('li');
      empty.className = 'rtt-watch-empty';
      empty.textContent = 'No watched berths on this map yet. Tap a berth on the live map, then choose Notify me.';
      listEl.appendChild(empty);
      return;
    }
    for (var i = 0; i < mapWatches.length; i++) {
      (function (w) {
        var li = document.createElement('li');
        li.className = 'rtt-watch-item';
        li.setAttribute('data-watch-id', w.id);
        var info = document.createElement('span');
        info.className = 'rtt-watch-info';
        var name = document.createElement('span');
        name.className = 'rtt-watch-name';
        name.textContent = labelForKey(w.berthKey);
        var nowEl = document.createElement('span');
        nowEl.className = 'rtt-watch-now';
        info.appendChild(name);
        info.appendChild(nowEl);
        var rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'rtt-mini';
        rm.textContent = 'Remove';
        rm.setAttribute('aria-label', 'Stop watching ' + labelForKey(w.berthKey));
        rm.addEventListener('click', function (ev) {
          ev.stopPropagation();
          removeWatch(w.id);
        });
        li.appendChild(info);
        li.appendChild(rm);
        listEl.appendChild(li);
        paintWatchNow(li, w);
      })(mapWatches[i]);
    }
  }
  function paintWatchNow(li, w) {
    var nowEl = li.querySelector('.rtt-watch-now');
    if (!nowEl) return;
    var el = findBerthEl(w.berthKey);
    var now = readBerth(el);
    var txt;
    var occ = false;
    if (!el) txt = 'Not visible on this map';
    else if (now && now.occ && now.code) { txt = 'Train ' + now.code + ' there now'; occ = true; }
    else txt = 'Empty \u00b7 watching for a train';
    if (nowEl.textContent !== txt) nowEl.textContent = txt;
    nowEl.classList.toggle('is-occupied', occ);
  }
  function refreshPanelLive() {
    var items = listEl.querySelectorAll('.rtt-watch-item');
    for (var i = 0; i < items.length; i++) {
      var w = findWatch(items[i].getAttribute('data-watch-id'));
      if (w) paintWatchNow(items[i], w);
    }
  }

  // ---- berth picker --------------------------------------------------------
  function berthFromTarget(t) {
    var g = t && t.closest ? t.closest('g.berth') : null;
    if (g && g.closest && g.closest('#main')) return g;
    return null;
  }
  function handleBerthTap(g) {
    var key = berthKeyOf(g);
    if (!key) return;
    if (!pick.hidden && activeBerth && activeBerth.key === key) return;
    openPick(g);
  }
  function onFrameClick(ev) {
    var g = berthFromTarget(ev.target);
    if (g) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      ev.stopPropagation();
      handleBerthTap(g);
      return;
    }
    hidePick();
  }
  function onFrameTouchStart(ev) {
    if (!ev.touches || ev.touches.length !== 1) { touchStartInfo = null; return; }
    var t = ev.touches[0];
    touchStartInfo = { x: t.clientX, y: t.clientY, at: Date.now() };
  }
  function onFrameTouchEnd(ev) {
    if (!touchStartInfo) return;
    var st = touchStartInfo;
    touchStartInfo = null;
    if (!ev.changedTouches || ev.changedTouches.length !== 1) return;
    var t = ev.changedTouches[0];
    var dx = t.clientX - st.x;
    var dy = t.clientY - st.y;
    if (Date.now() - st.at > 800 || dx * dx + dy * dy > 144) return;
    var el = null;
    try { el = doc.elementFromPoint(t.clientX, t.clientY); } catch (e) { el = null; }
    var g = berthFromTarget(el || ev.target);
    if (g) handleBerthTap(g);
  }
  function onFrameTouchCancel() { touchStartInfo = null; }
  function onFrameKey(ev) {
    if (ev.key === 'Escape') hidePick();
  }
  function openPick(g) {
    var key = berthKeyOf(g);
    if (!key) return;
    unlockAudio();
    activeBerth = { key: key, el: g };
    activePickWatched = null;
    if (panel && !panel.hidden) {
      panel.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
    }
    pickTitle.textContent = labelForKey(key);
    pickSub.textContent = 'Live map \u00b7 ' + areaLabel;
    pick.hidden = false;
    updatePickState();
    var watchingNow = paintPickButton();
    var perm = notificationPermission();
    if (watchingNow) {
      var wn = watchNoteFor(perm);
      setPickNote(wn.text, wn.warn);
    } else {
      var pn = pickNoteFor(perm);
      setPickNote(pn.text, pn.warn);
    }
    positionPick();
  }
  function hidePick() {
    activeBerth = null;
    activePickWatched = null;
    if (pick) pick.hidden = true;
  }
  function setPickNote(text, warn) {
    if (!pickNote) return;
    pickNote.textContent = text || '';
    pickNote.hidden = !text;
    pickNote.className = 'rtt-pick-note' + (warn ? ' is-warn' : '');
  }
  function updatePickState() {
    if (!activeBerth || !pickState) return;
    var now = readBerth(activeBerth.el);
    var occ = Boolean(now && now.occ && now.code);
    var txt = occ ? 'Occupied now \u00b7 ' + now.code : 'Empty now';
    if (pickState.textContent !== txt) pickState.textContent = txt;
    pickState.className = 'rtt-pick-state' + (occ ? ' is-occupied' : '');
  }
  function paintPickButton() {
    if (!activeBerth) return false;
    var watching = Boolean(findWatch(watchId(mapKey, activeBerth.key)));
    if (watching) {
      pickBtn.textContent = 'Stop watching this berth';
      pickBtn.className = 'rtt-btn rtt-pick-btn';
    } else {
      pickBtn.textContent = 'Notify me when a train appears here';
      pickBtn.className = 'rtt-btn rtt-btn-primary rtt-pick-btn';
    }
    activePickWatched = watching;
    return watching;
  }
  function refreshPickLive() {
    if (!activeBerth || !doc) return;
    var el = findBerthEl(activeBerth.key);
    if (el) activeBerth.el = el;
    updatePickState();
    var watching = Boolean(findWatch(watchId(mapKey, activeBerth.key)));
    if (watching !== activePickWatched) paintPickButton();
    positionPick();
  }
  function positionPick() {
    if (pick.hidden || !activeBerth || !activeBerth.el) return;
    if (isCompact()) {
      pick.style.left = '';
      pick.style.top = '';
      return;
    }
    var frameRect, wrapRect, r;
    try {
      frameRect = frame.getBoundingClientRect();
      wrapRect = frameWrap.getBoundingClientRect();
      r = activeBerth.el.getBoundingClientRect();
    } catch (e) { return; }
    var ox = frameRect.left - wrapRect.left;
    var oy = frameRect.top - wrapRect.top;
    var fw = frameRect.width;
    var fh = frameRect.height;
    var pw = pick.offsetWidth || 300;
    var ph = pick.offsetHeight || 150;
    var visible = r.width > 0 && r.height > 0 && r.right > 0 && r.left < fw && r.bottom > 0 && r.top < fh;
    if (!visible) { hidePick(); return; }
    var left = ox + r.left + r.width / 2 - pw / 2;
    if (left < 8) left = 8;
    if (left > wrapRect.width - pw - 8) left = Math.max(8, wrapRect.width - pw - 8);
    var top = oy + r.bottom + 10;
    if (top + ph > wrapRect.height - 8) top = oy + r.top - ph - 10;
    if (top < 8) top = 8;
    pick.style.left = Math.round(left) + 'px';
    pick.style.top = Math.round(top) + 'px';
  }
  var posRaf = 0;
  function schedulePositionPick() {
    if (pick.hidden) return;
    if (posRaf) return;
    if (window.requestAnimationFrame) {
      posRaf = window.requestAnimationFrame(function () { posRaf = 0; positionPick(); });
    } else {
      posRaf = setTimeout(function () { posRaf = 0; positionPick(); }, 16);
    }
  }

  function onPickButton() {
    if (!activeBerth) return;
    unlockAudio();
    var key = activeBerth.key;
    var id = watchId(mapKey, key);
    var existing = findWatch(id);
    if (existing) {
      removeWatch(id);
      paintPickButton();
      setPickNote('Stopped watching ' + labelForKey(key) + '.', false);
      return;
    }
    var el = activeBerth.el;
    addWatch(key, el);
    paintPickButton();
    var permNow = notificationPermission();
    if (permNow !== 'default') {
      var wn = watchNoteFor(permNow);
      setPickNote(wn.text, wn.warn);
      positionPick();
      return;
    }
    var wd = watchNoteFor('default');
    setPickNote(wd.text, wd.warn);
    positionPick();
    requestNotifyPermission().then(function (res) {
      renderFoot();
      if (activeBerth && activeBerth.key === key) {
        var done = watchNoteFor(res);
        setPickNote(done.text, done.warn);
        positionPick();
      }
    });
  }

  // ---- live position refresh ------------------------------------------------
  var POSITION_POLL_MS = 20000;
  var positionQuery = location.search || '';
  var canPollPosition = typeof fetch === 'function' && /[?&]uid=/.test(positionQuery);
  var positionPollTimer = 0;
  var positionInFlight = false;
  var lastPositionSrc = frame.getAttribute('src') || '';

  function setText(el, text) {
    if (el && typeof text === 'string' && el.textContent !== text) el.textContent = text;
  }
  function applyPositionView(view) {
    if (!view || typeof view !== 'object') return;
    setText(noteEl, view.note);
    if (typeof view.area === 'string' && view.area) {
      areaLabel = view.area;
      if (frameWrap.getAttribute('data-area') !== areaLabel) frameWrap.setAttribute('data-area', areaLabel);
      setText(watchMapEl, areaLabel);
    }
    setText(headingEl, view.heading);
    if (subEl && typeof view.subheading === 'string') {
      setText(subEl, view.subheading);
      subEl.hidden = !view.subheading;
    }
    if (codeEl && typeof view.headcode === 'string' && view.headcode) setText(codeEl, view.headcode);
    if (openLink && typeof view.externalSrc === 'string' && view.externalSrc && openLink.getAttribute('href') !== view.externalSrc) {
      openLink.setAttribute('href', view.externalSrc);
    }
    if (typeof view.title === 'string' && view.title) {
      baseTitle = view.title;
      if (!document.hidden) restoreTitle();
    }
    if (typeof view.iframeSrc === 'string' && view.iframeSrc && view.iframeSrc !== lastPositionSrc) {
      lastPositionSrc = view.iframeSrc;
      if (!pick.hidden) hidePick();
      frame.src = view.iframeSrc;
    }
  }
  function pollPosition() {
    if (!canPollPosition || document.hidden || positionInFlight) return;
    positionInFlight = true;
    fetch('/traksy/position' + positionQuery, {
      headers: { accept: 'application/json' },
      cache: 'no-store',
      credentials: 'same-origin'
    }).then(function (r) {
      return r.ok ? r.json() : null;
    }).then(function (view) {
      if (view && view.ok) applyPositionView(view);
    }).catch(function () {}).then(function () {
      positionInFlight = false;
    });
  }
  function startPositionPoll() {
    if (!canPollPosition || positionPollTimer) return;
    positionPollTimer = setInterval(pollPosition, POSITION_POLL_MS);
  }

  // ---- events --------------------------------------------------------------
  function primeAudio() { unlockAudio(); }
  document.addEventListener('pointerdown', primeAudio, { capture: true, passive: true });
  document.addEventListener('touchend', primeAudio, { capture: true, passive: true });
  document.addEventListener('keydown', primeAudio, { capture: true, passive: true });
  window.addEventListener('pagehide', stopChime);
  btn.addEventListener('click', function (ev) {
    ev.stopPropagation();
    var open = panel.hidden;
    panel.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (open) {
      hidePick();
      renderPanel();
    }
  });
  pickBtn.addEventListener('click', onPickButton);
  if (pickX) pickX.addEventListener('click', function (ev) { ev.stopPropagation(); hidePick(); });
  panel.addEventListener('click', function (ev) { ev.stopPropagation(); });
  pick.addEventListener('click', function (ev) { ev.stopPropagation(); });
  document.addEventListener('click', function () {
    if (!panel.hidden) {
      panel.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
    }
    if (!pick.hidden) hidePick();
  });
  document.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Escape') return;
    if (!pick.hidden) hidePick();
    if (!panel.hidden) {
      panel.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
    }
  });
  window.addEventListener('resize', schedulePositionPick);
  window.addEventListener('orientationchange', function () {
    setTimeout(function () { schedulePositionPick(); }, 250);
  });
  window.addEventListener('hashchange', focusFromHash);
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) { restoreTitle(); tick(); pollPosition(); }
  });
  window.addEventListener('pageshow', function (ev) {
    if (ev && ev.persisted) pollPosition();
  });
  window.addEventListener('online', pollPosition);
  window.addEventListener('storage', function (ev) {
    if (ev.key !== STORE_KEY && ev.key !== null) return;
    watches = loadWatches();
    baselines = Object.create(null);
    refreshMapWatches();
    syncWatchedClasses();
    renderAll();
  });
  frame.addEventListener('load', attach);

  // ---- boot ----------------------------------------------------------------
  renderPanel();
  focusFromHash();
  startPositionPoll();
  try {
    var fd = frame.contentDocument;
    if (fd && fd.readyState === 'complete' && fd.body) attach();
  } catch (e) {}
})();`;

const TRAKSY_SW_JS = String.raw`(function () {
  'use strict';
  self.addEventListener('install', function () { self.skipWaiting(); });
  self.addEventListener('activate', function (event) { event.waitUntil(self.clients.claim()); });
  self.addEventListener('notificationclick', function (event) {
    var n = event.notification || {};
    var data = n.data || {};
    var rawUrl = typeof data.url === 'string' && data.url.charAt(0) === '/' ? data.url : '/traksy';
    var watchId = String(data.watchId || '');
    try { event.notification.close(); } catch (e) {}
    event.waitUntil((async function () {
      var all = [];
      try { all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true }); } catch (e) {}
      for (var i = 0; i < all.length; i++) {
        var c = all[i];
        var u;
        try { u = new URL(c.url); } catch (e) { continue; }
        if (u.origin !== self.location.origin) continue;
        if (u.pathname !== '/traksy' && u.pathname !== '/traksy/') continue;
        try { if (typeof c.focus === 'function') await c.focus(); } catch (e) {}
        try {
          c.postMessage({
            type: 'rtt-watch-open',
            watchId: watchId,
            mapKey: String(data.mapKey || ''),
            berthKey: String(data.berthKey || ''),
            title: String(data.title || ''),
            body: String(data.body || '')
          });
        } catch (e) {}
        return;
      }
      if (self.clients.openWindow) {
        var openUrl = rawUrl.split('#')[0];
        if (watchId) openUrl += '#rtt-watch=' + encodeURIComponent(watchId);
        await self.clients.openWindow(openUrl);
      }
    })());
  });
})();`;

const PWA_MANIFEST = {
  name: 'JJTrains Local',
  short_name: 'JJTrains',
  description: 'JJTrains mirror of Realtime Trains with live Traksy maps and berth watch alerts.',
  start_url: '/traksy',
  scope: '/',
  display: 'standalone',
  orientation: 'any',
  background_color: '#051619',
  theme_color: '#051619',
  icons: [
    { src: '/assets/img/favicon/jjtrains-favicon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/assets/img/favicon/jjtrains-favicon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/assets/img/favicon/favicon-128-fe240911.png', sizes: '128x128', type: 'image/png' },
    { src: '/assets/img/favicon/favicon-32-e2f594ea.png', sizes: '32x32', type: 'image/png' },
  ],
};

function buildTraksyView({ resolved, headcode }) {
  const displayHeadcode = (resolved && resolved.headcode) || headcode;
  let iframeSrc;
  let areaLabel;
  let note;
  let routeLine = '';
  if (resolved && resolved.ok) {
    iframeSrc = `/live/M+${resolved.mapId}+${encodeURIComponent(resolved.ref)}+0+${encodeURIComponent(resolved.headcode)}`;
    areaLabel = resolved.mapName;
    if (resolved.basis === 'origin') {
      note = `No movement reported yet · map centred on ${resolved.positionRow}`;
    } else if (resolved.lastReported && resolved.positionRow === resolved.lastReported) {
      note = `Last reported at ${resolved.lastReported} · map centred on ${resolved.mapName}`;
    } else if (resolved.pickAhead) {
      note = `Last reported at ${resolved.lastReported} · next map ahead: ${resolved.mapName}`;
    } else if (resolved.lastReported) {
      note = `Last reported at ${resolved.lastReported} · map area ${resolved.mapName}`;
    } else {
      note = `Map centred on ${resolved.mapName}`;
    }
    if (resolved.origin && resolved.destination) routeLine = `${resolved.origin} to ${resolved.destination}`;
  } else if (displayHeadcode) {
    iframeSrc = `/live/H+${encodeURIComponent(displayHeadcode)}`;
    areaLabel = `Headcode ${displayHeadcode}`;
    note = `Live map area could not be resolved automatically · showing Traksy's board for ${displayHeadcode}`;
  } else {
    iframeSrc = '/live';
    areaLabel = 'Traksy live map';
    note = 'No headcode supplied · showing the Traksy live map home';
  }
  const heading = routeLine || areaLabel;
  const subheading = routeLine ? `Map area: ${areaLabel}` : '';
  const titleBits = [displayHeadcode, routeLine || areaLabel, 'Traksy live map'].filter(Boolean);
  return {
    displayHeadcode,
    iframeSrc,
    areaLabel,
    note,
    routeLine,
    heading,
    subheading,
    title: `${titleBits.join(' · ')} | JJTrains`,
    externalSrc: `${TRAKSY_ORIGIN}${iframeSrc}`,
  };
}

async function serveTraksyPosition(req, res, url) {
  const rawHeadcode = (url.searchParams.get('headcode') || '').trim().toUpperCase();
  const headcode = /^[A-Z0-9]{2,8}$/.test(rawHeadcode) ? rawHeadcode : '';
  const uidRaw = (url.searchParams.get('uid') || '').trim();
  const dateRaw = (url.searchParams.get('date') || '').trim() || ukToday();
  let resolved = null;
  if (headcode && uidRaw) {
    resolved = await resolveTraksyPosition(uidRaw, dateRaw, headcode);
  }
  const view = buildTraksyView({ resolved, headcode });
  return sendJson(res, 200, {
    ok: true,
    resolved: Boolean(resolved && resolved.ok),
    headcode: view.displayHeadcode,
    heading: view.heading,
    subheading: view.subheading,
    note: view.note,
    area: view.areaLabel,
    iframeSrc: view.iframeSrc,
    externalSrc: view.externalSrc,
    title: view.title,
    position: resolved && resolved.ok ? {
      basis: resolved.basis,
      pickAhead: Boolean(resolved.pickAhead),
      lastReported: resolved.lastReported || '',
      positionRow: resolved.positionRow || '',
      mapId: resolved.mapId,
      ref: resolved.ref,
      mapName: resolved.mapName,
      origin: resolved.origin || '',
      destination: resolved.destination || '',
    } : null,
  }, { 'x-rtt-local-mirror': 'traksy-position' });
}

async function serveTraksyPage(req, res, url) {
  const rawHeadcode = (url.searchParams.get('headcode') || '').trim().toUpperCase();
  const headcode = /^[A-Z0-9]{2,8}$/.test(rawHeadcode) ? rawHeadcode : '';
  const uidRaw = (url.searchParams.get('uid') || '').trim();
  const dateRaw = (url.searchParams.get('date') || '').trim() || ukToday();
  const backRaw = url.searchParams.get('back') || '';
  let backHref = '/';
  if (uidRaw && /^\d{4}-\d{2}-\d{2}$/.test(dateRaw)) {
    const uidPath = /^gb-nr:/i.test(uidRaw) ? uidRaw : `gb-nr:${uidRaw}`;
    backHref = `/service/${encodeURIComponent(uidPath)}/${dateRaw}/detailed`;
  }
  if (/^\/(?!\/)[^\s"'<>]*$/.test(backRaw)) backHref = backRaw;

  let resolved = null;
  if (headcode && uidRaw) {
    resolved = await resolveTraksyPosition(uidRaw, dateRaw, headcode);
  }
  const view = buildTraksyView({ resolved, headcode });
  const { displayHeadcode, iframeSrc, areaLabel, note, heading, subheading, externalSrc } = view;
  let jjHref = '/';
  if (uidRaw && /^\d{4}-\d{2}-\d{2}$/.test(dateRaw)) {
    const uidPath = /^gb-nr:/i.test(uidRaw) ? uidRaw : `gb-nr:${uidRaw}`;
    jjHref = `/service/${encodeURIComponent(uidPath)}/${dateRaw}/detailed`;
  } else if (/^\/service\/[^\s"'<>]*$/.test(backRaw)) {
    jjHref = backRaw;
  }
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#051619">
<meta name="color-scheme" content="dark">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="JJTrains">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/assets/img/favicon/favicon-180-9219c090.png">
<link rel="icon" type="image/svg+xml" href="/assets/img/favicon/jjtrains-favicon.svg">
<title>${escapeHtml(view.title)}</title>
<style>
  @font-face{font-family:urania;src:url("/assets/fonts/uraniamed-webfont.woff2") format("woff2");font-weight:400;font-style:normal;font-display:swap}
  @font-face{font-family:urania;src:url("/assets/fonts/uraniabol-webfont.woff2") format("woff2");font-weight:700;font-style:normal;font-display:swap}
  @font-face{font-family:riftsoft_bold;src:url("/assets/fonts/riftsoft-bold-webfont.woff") format("woff");font-weight:400;font-style:normal;font-display:swap}
  :root{color-scheme:dark;--bg:#051619;--panel:#072126;--line:rgba(230,230,230,.1);--ink:#e6e6e6;--white:#fefefe;--muted:#93a7aa;--teal:#1b7285;--teal-hover:#176171;--cyan:#2cc5db}
  *{box-sizing:border-box}
  html,body{height:100%;margin:0}
  html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
  body{display:flex;flex-direction:column;height:100vh;height:100dvh;min-height:0;overflow:hidden;background:var(--bg);color:var(--ink);font-family:urania,"Helvetica Neue",Helvetica,Roboto,Arial,sans-serif;font-size:15px;-webkit-font-smoothing:antialiased;overscroll-behavior:none}
  .rtt-top{position:relative;z-index:30;flex:0 0 auto;display:flex;align-items:center;gap:16px;min-height:58px;padding:calc(10px + env(safe-area-inset-top)) calc(20px + env(safe-area-inset-right)) 10px calc(20px + env(safe-area-inset-left));background:var(--bg);border-bottom:1px solid var(--line)}
  .rtt-brands{flex:0 0 auto;display:flex;align-items:center;gap:12px}
  .rtt-brand-swap{flex:0 0 auto;display:inline-flex;align-items:center;gap:8px;padding:5px 10px 5px 6px;border:1px solid rgba(230,230,230,.28);background:#041215;color:var(--white);font-family:urania,"Helvetica Neue",Helvetica,Arial,sans-serif;font-size:13px;font-weight:700;line-height:1;letter-spacing:.09em;text-transform:uppercase;white-space:nowrap}
  .rtt-brand-swap img{display:block;flex:0 0 auto;width:26px;height:26px;border-radius:5px}
  .rtt-brand{flex:0 0 auto;display:flex;align-items:center;line-height:0;text-decoration:none}
  .rtt-brand img{display:block;height:32px;width:auto;max-width:100%}
  .rtt-brand:hover{opacity:.85}
  .rtt-brand:focus-visible{outline:2px solid var(--cyan);outline-offset:4px}
  .rtt-rule{flex:0 0 auto;width:1px;height:32px;background:var(--line)}
  .rtt-service{display:flex;align-items:center;gap:12px;min-width:0;flex:1 1 auto}
  .rtt-code{flex:0 0 auto;display:inline-block;padding:5px 9px 4px;border-radius:0;background:var(--teal);color:var(--white);font-family:riftsoft_bold,urania,sans-serif;font-size:19px;line-height:1;letter-spacing:.03em;text-transform:uppercase}
  .rtt-titles{min-width:0;flex:1 1 auto}
  .rtt-heading{margin:0;color:var(--white);font-family:riftsoft_bold,urania,sans-serif;font-weight:400;font-size:17px;line-height:1.25;letter-spacing:.02em;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .rtt-sub{margin:2px 0 0;color:var(--muted);font-size:12.5px;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .rtt-actions{position:relative;flex:0 0 auto;display:flex;align-items:center;gap:8px;margin-left:auto}
  .rtt-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:34px;padding:0 13px;border:1px solid rgba(230,230,230,.26);border-radius:0;background:transparent;color:var(--ink);font-family:inherit;font-size:13.5px;line-height:1;letter-spacing:.01em;text-decoration:none;white-space:nowrap;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent;transition:background-color .15s ease,border-color .15s ease,color .15s ease}
  .rtt-btn:focus-visible{outline:2px solid var(--cyan);outline-offset:2px}
  .rtt-btn:active{background:rgba(255,255,255,.08);border-color:rgba(230,230,230,.5);color:var(--white)}
  .rtt-btn svg{flex:0 0 auto;display:block;width:13px;height:13px}
  .rtt-btn-primary{border-color:var(--teal);background:var(--teal);color:var(--white)}
  .rtt-btn-primary:active{border-color:var(--teal-hover);background:var(--teal-hover);color:var(--white)}
  .rtt-btn.is-on{border-color:rgba(44,197,219,.75);color:var(--white);background:rgba(44,197,219,.1)}
  .rtt-count{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;margin-left:1px;background:rgba(230,230,230,.14);color:var(--ink);font-size:11px;font-weight:700;line-height:1}
  .rtt-btn.is-on .rtt-count{background:var(--cyan);color:#051619}
  .rtt-status{flex:0 0 auto;display:flex;align-items:center;gap:9px;padding:7px calc(20px + env(safe-area-inset-right)) 7px calc(20px + env(safe-area-inset-left));background:var(--panel);border-bottom:1px solid var(--line);color:#b9c6c8;font-size:12.5px;line-height:1.4}
  .rtt-status-mark{flex:0 0 auto;width:6px;height:6px;background:var(--cyan)}
  .rtt-note{min-width:0}
  .rtt-hint{flex:0 0 auto;margin-left:auto;padding-left:16px;color:#8fdbe6;white-space:nowrap}
  .rtt-source{flex:0 0 auto;padding-left:14px;color:#7f979b;white-space:nowrap}
  .rtt-frame{position:relative;flex:1 1 auto;min-height:0;background:var(--bg)}
  .rtt-frame iframe{display:block;width:100%;height:100%;border:0;background:#0c2227}
  .rtt-watch-panel{position:absolute;top:calc(100% + 10px);right:0;z-index:40;width:320px;max-width:calc(100vw - 32px);background:#041215;border:1px solid rgba(230,230,230,.24);box-shadow:0 18px 44px rgba(0,0,0,.6)}
  .rtt-watch-panel[hidden],.rtt-pick[hidden],.rtt-pick-note[hidden],.rtt-toasts[hidden]{display:none}
  .rtt-watch-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 14px;background:var(--panel);border-bottom:1px solid var(--line);font-family:riftsoft_bold,urania,sans-serif;font-size:12px;line-height:1;letter-spacing:.07em;text-transform:uppercase;color:var(--white)}
  .rtt-watch-map{font-family:urania,"Helvetica Neue",Helvetica,Arial,sans-serif;font-size:11.5px;letter-spacing:.01em;color:var(--muted);text-transform:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:56%}
  .rtt-watch-list{list-style:none;margin:0;padding:4px 0;max-height:min(290px,38dvh);overflow:auto;overscroll-behavior:contain}
  .rtt-watch-item{display:flex;align-items:center;gap:12px;padding:9px 14px;border-bottom:1px solid rgba(230,230,230,.06)}
  .rtt-watch-item:last-child{border-bottom:0}
  .rtt-watch-info{flex:1 1 auto;min-width:0}
  .rtt-watch-name{display:block;color:var(--white);font-size:13.5px;line-height:1.25}
  .rtt-watch-now{display:block;margin-top:2px;color:var(--muted);font-size:12px;line-height:1.35}
  .rtt-watch-now.is-occupied{color:var(--cyan)}
  .rtt-watch-empty{margin:0;padding:15px 14px;color:var(--muted);font-size:13px;line-height:1.5}
  .rtt-watch-foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 10px;margin:0;padding:9px 14px;border-top:1px solid var(--line);color:#7f979b;font-size:12px;line-height:1.45}
  .rtt-foot-text{flex:1 1 150px;min-width:0}
  .rtt-foot-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto;margin-left:auto}
  .rtt-foot-btn{flex:0 0 auto}
  .rtt-mini{flex:0 0 auto;height:26px;padding:0 9px;border:1px solid rgba(230,230,230,.26);border-radius:0;background:transparent;color:#cfdadb;font-family:inherit;font-size:12px;line-height:1;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent;transition:background-color .15s ease,border-color .15s ease,color .15s ease}
  .rtt-mini:active{background:rgba(255,255,255,.08);border-color:rgba(230,230,230,.55);color:var(--white)}
  .rtt-mini:focus-visible{outline:2px solid var(--cyan);outline-offset:2px}
  .rtt-pick{position:absolute;z-index:25;width:302px;max-width:calc(100% - 16px);padding:12px 14px 14px;background:#041215;border:1px solid rgba(44,197,219,.6);box-shadow:0 16px 40px rgba(0,0,0,.6)}
  .rtt-pick-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:5px}
  .rtt-pick-title{font-family:riftsoft_bold,urania,sans-serif;font-size:13px;line-height:1;letter-spacing:.07em;text-transform:uppercase;color:var(--white)}
  .rtt-pick-x{flex:0 0 auto;width:24px;height:24px;border:1px solid rgba(230,230,230,.22);border-radius:0;background:transparent;color:#b9c6c8;font-family:inherit;font-size:16px;line-height:1;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent}
  .rtt-pick-x:active{border-color:rgba(230,230,230,.55);color:var(--white)}
  .rtt-pick-x:focus-visible{outline:2px solid var(--cyan);outline-offset:2px}
  .rtt-pick-state{margin:0;color:var(--muted);font-size:12.5px;line-height:1.4}
  .rtt-pick-state.is-occupied{color:var(--cyan)}
  .rtt-pick-sub{margin:3px 0 11px;color:#7f979b;font-size:12px;line-height:1.4}
  .rtt-pick-btn{width:100%;justify-content:center;height:36px;padding:0 12px;white-space:normal;text-align:center;line-height:1.2}
  .rtt-pick-note{margin:9px 0 0;color:#b9c6c8;font-size:12px;line-height:1.45}
  .rtt-pick-note.is-warn{color:#f2d28b}
  .rtt-toasts{position:fixed;right:calc(16px + env(safe-area-inset-right));bottom:calc(16px + env(safe-area-inset-bottom));z-index:70;display:flex;flex-direction:column;align-items:flex-end;gap:8px;max-width:calc(100vw - 32px);pointer-events:none}
  .rtt-toast{pointer-events:auto;max-width:min(340px,100%);padding:11px 14px;background:#041215;border:1px solid rgba(44,197,219,.55);border-left:3px solid var(--cyan);box-shadow:0 14px 34px rgba(0,0,0,.6);color:#cfdadb;font-size:13px;line-height:1.45;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent;animation:rttToastIn .22s ease-out}
  .rtt-toast b{display:block;margin-bottom:2px;font-family:riftsoft_bold,urania,sans-serif;font-weight:400;font-size:12.5px;letter-spacing:.05em;text-transform:uppercase;color:var(--cyan)}
  .rtt-toast span{display:block}
  @keyframes rttToastIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
  @media (hover:hover){
    .rtt-btn:hover{border-color:rgba(230,230,230,.5);background:rgba(255,255,255,.05);color:var(--white)}
    .rtt-btn-primary:hover{border-color:var(--teal-hover);background:var(--teal-hover);color:var(--white)}
    .rtt-btn.is-on:hover{border-color:var(--cyan)}
    .rtt-mini:hover{border-color:rgba(230,230,230,.55);background:rgba(255,255,255,.05);color:var(--white)}
    .rtt-pick-x:hover{border-color:rgba(230,230,230,.5);color:var(--white)}
  }
  @media (max-width:960px){
    .rtt-top{flex-wrap:wrap;row-gap:8px;padding:calc(9px + env(safe-area-inset-top)) calc(16px + env(safe-area-inset-right)) 9px calc(16px + env(safe-area-inset-left))}
    .rtt-rule{display:none}
    .rtt-service{order:2;flex:1 1 0;min-width:0}
    .rtt-actions{order:3;flex:1 1 100%;flex-wrap:wrap;margin-left:0}
    .rtt-heading{white-space:nowrap}
    .rtt-sub{display:none}
    .rtt-status{padding:7px calc(16px + env(safe-area-inset-right)) 7px calc(16px + env(safe-area-inset-left))}
    .rtt-hint{display:none}
    .rtt-source{display:none}
  }
  @media (max-width:640px){
    .rtt-top{gap:8px 10px;padding:calc(8px + env(safe-area-inset-top)) calc(12px + env(safe-area-inset-right)) 8px calc(12px + env(safe-area-inset-left))}
    .rtt-brands{gap:8px}
    .rtt-brand-swap{gap:6px;padding:4px 8px 4px 5px;font-size:11.5px}
    .rtt-brand-swap img{width:22px;height:22px;border-radius:4px}
    .rtt-brand img{height:24px}
    .rtt-service{gap:8px}
    .rtt-code{font-size:16px;padding:4px 7px 3px}
    .rtt-heading{font-size:15px}
    .rtt-actions{gap:6px}
    .rtt-actions .rtt-btn{flex:1 1 auto;height:40px;padding:0 10px;font-size:13px}
    .rtt-actions .rtt-btn svg{width:14px;height:14px}
    .rtt-status{padding:6px calc(12px + env(safe-area-inset-right)) 6px calc(12px + env(safe-area-inset-left));gap:8px;font-size:12px}
    .rtt-watch-panel{position:fixed;top:auto;left:8px;right:8px;bottom:calc(8px + env(safe-area-inset-bottom) + var(--rtt-toast-space,0px));width:auto;max-width:none;max-height:min(64dvh,calc(100dvh - 24px - env(safe-area-inset-bottom) - var(--rtt-toast-space,0px)));display:flex;flex-direction:column;z-index:55;transition:bottom .18s ease}
    .rtt-watch-list{flex:1 1 auto;max-height:none;overflow:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain}
    .rtt-watch-item{padding:11px 14px;gap:10px}
    .rtt-watch-name{font-size:14px}
    .rtt-watch-now{font-size:12.5px}
    .rtt-mini{height:36px;padding:0 12px;font-size:13px}
    .rtt-pick{position:fixed;left:8px;right:8px;bottom:calc(8px + env(safe-area-inset-bottom) + var(--rtt-toast-space,0px));top:auto;width:auto;max-width:none;max-height:min(70dvh,calc(100dvh - 24px - env(safe-area-inset-bottom) - var(--rtt-toast-space,0px)));overflow:auto;padding:14px;z-index:60;transition:bottom .18s ease}
    .rtt-pick-head{margin-bottom:7px}
    .rtt-pick-x{width:36px;height:36px;font-size:20px}
    .rtt-pick-title{font-size:14px}
    .rtt-pick-state{font-size:13.5px}
    .rtt-pick-sub{margin-bottom:12px}
    .rtt-pick-btn{height:44px;font-size:14px}
    .rtt-pick-note{font-size:12.5px}
    .rtt-toasts{left:8px;right:8px;bottom:calc(8px + env(safe-area-inset-bottom));align-items:stretch;max-width:none}
    .rtt-toast{max-width:none;padding:12px 14px;font-size:13.5px}
  }
  @media (max-width:380px){
    .rtt-brand img{height:22px}
    .rtt-code{font-size:14px;padding:4px 6px 3px}
    .rtt-heading{font-size:13.5px}
    .rtt-actions .rtt-btn{font-size:12.5px;padding:0 8px}
  }
  @media (max-height:520px) and (orientation:landscape){
    .rtt-top{padding-top:calc(6px + env(safe-area-inset-top));padding-bottom:6px;row-gap:5px}
    .rtt-brand img{height:22px}
    .rtt-actions .rtt-btn{height:34px}
    .rtt-status{display:none}
    .rtt-watch-panel{max-height:76dvh}
    .rtt-pick{max-height:84dvh}
  }
  @media (prefers-reduced-motion:reduce){
    .rtt-toast{animation:none}
    .rtt-pick,.rtt-watch-panel{transition:none}
  }
</style>
</head>
<body>
<header class="rtt-top">
  <div class="rtt-brands">
    <span class="rtt-brand-swap" title="Traksy live map"><img src="/assets/img/traksy-logo.svg" alt=""><span>Traksy</span></span>
    <a class="rtt-brand" href="${escapeHtml(jjHref)}" title="Switch to JJTrains" aria-label="Switch to JJTrains"><img src="/assets/svg/jjtrains_logo_large_white_dark.svg" alt="JJTrains"></a>
  </div>
  <span class="rtt-rule" aria-hidden="true"></span>
  <div class="rtt-service">
    ${displayHeadcode ? `<span class="rtt-code" id="rtt-code">${escapeHtml(displayHeadcode)}</span>` : ''}
    <div class="rtt-titles">
      <h1 class="rtt-heading" id="rtt-heading">${escapeHtml(heading)}</h1>
      <p class="rtt-sub" id="rtt-sub"${subheading ? '' : ' hidden'}>${escapeHtml(subheading)}</p>
    </div>
  </div>
  <nav class="rtt-actions" aria-label="Map controls">
    <button class="rtt-btn" id="rtt-watches-btn" type="button" aria-expanded="false" aria-controls="rtt-watch-panel" aria-label="Watched berths"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 11.4h9c-.9-1-1.3-2.1-1.3-4.1V6.7A3.2 3.2 0 0 0 8 3.5a3.2 3.2 0 0 0-3.2 3.2v.6c0 2-.4 3.1-1.3 4.1Z"/><path d="M6.6 13.2a1.5 1.5 0 0 0 2.8 0"/></svg>Watches<span class="rtt-count" id="rtt-watch-count">0</span></button>
    <a class="rtt-btn" href="${escapeHtml(backHref)}"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="square" aria-hidden="true"><path d="M9.5 3 4.5 8l5 5"/></svg>Back</a>
    <button class="rtt-btn" type="button" onclick="location.reload()">Refresh</button>
    <a class="rtt-btn rtt-btn-primary" id="rtt-open-traksy" href="${escapeHtml(externalSrc)}" target="_blank" rel="noopener">Open on Traksy<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="square" aria-hidden="true"><path d="M6 3h7v7M13 3 5 11M11 9.5V13H3V5h3.5"/></svg></a>
    <div class="rtt-watch-panel" id="rtt-watch-panel" hidden>
      <div class="rtt-watch-head"><span>Watched berths</span><span class="rtt-watch-map" id="rtt-watch-map">${escapeHtml(areaLabel)}</span></div>
      <ul class="rtt-watch-list" id="rtt-watch-list"></ul>
      <div class="rtt-watch-foot" id="rtt-watch-foot"><span class="rtt-foot-text">Tap a berth on the map, then “Notify me when a train appears here”.</span></div>
    </div>
  </nav>
</header>
<div class="rtt-status"><span class="rtt-status-mark" aria-hidden="true"></span><span class="rtt-note" id="rtt-note">${escapeHtml(note)}</span><span class="rtt-hint">Tap a berth on the map to get notified when a train appears there</span><span class="rtt-source">Traksy live map · traksy.uk</span></div>
<main class="rtt-frame" data-area="${escapeHtml(areaLabel)}">
  <iframe id="rtt-map" src="${escapeHtml(iframeSrc)}" title="${escapeHtml(`Traksy live map for ${displayHeadcode || 'live trains'}`)}" allow="fullscreen"></iframe>
  <div class="rtt-pick" id="rtt-pick" role="dialog" aria-label="Berth watch" hidden>
    <div class="rtt-pick-head"><span class="rtt-pick-title" id="rtt-pick-title">Berth</span><button class="rtt-pick-x" id="rtt-pick-x" type="button" aria-label="Close">×</button></div>
    <p class="rtt-pick-state" id="rtt-pick-state">Empty now</p>
    <p class="rtt-pick-sub" id="rtt-pick-sub"></p>
    <button class="rtt-btn rtt-btn-primary rtt-pick-btn" id="rtt-pick-notify" type="button">Notify me when a train appears here</button>
    <p class="rtt-pick-note" id="rtt-pick-note" hidden></p>
  </div>
</main>
<div class="rtt-toasts" id="rtt-toasts" aria-live="polite"></div>
<script id="rtt-watch-script">${TRAKSY_WATCH_JS}</script>
</body>
</html>`;

  send(res, 200, html, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-rtt-local-mirror': 'traksy-embed',
  });
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  res._acceptEncoding = String(req.headers['accept-encoding'] || '');
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return send(res, 400, 'bad request');
  }
  const pathname = decodeURIComponent(url.pathname);

  res.on('finish', () => {
    if (!pathname.startsWith('/assets/')) console.log(`${req.method} ${pathname}${url.search} -> ${res.statusCode} (${Date.now() - started}ms)`);
  });

  try {
    if (req.method === 'GET' && pathname === '/__health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'realtimetrains-local',
        brand: 'JJTrains',
        port: PORT,
        snapshots: listSnapshots(),
        capturedStations: knownCapturedStations(),
        pageCacheEntries: fs.readdirSync(PAGE_CACHE_DIR).filter((f) => f.endsWith('.html')).length,
        pageTtlMs: PAGE_TTL_MS,
        liveCapture: Boolean(CHROME_PATH),
        liveCaptureEngine: CHROME_PATH ? path.basename(CHROME_PATH) : null,
        traksyLocations: traksyIndex ? traksyIndex.entries.length : 0,
        traksyMapNames: traksyIndex ? traksyIndex.byName.size : 0,
        traksyResolveCache: traksyPositionCache.size,
        capturePaused: Boolean(CHROME_PATH) && Date.now() < capturePausedUntil,
        capturePausedUntil: Number.isFinite(capturePausedUntil) && capturePausedUntil > Date.now() ? new Date(capturePausedUntil).toISOString() : null,
        nreBoards: nreBoardCache.size,
        traksySchedules: traksyTrainCache.size,
        time: new Date().toISOString(),
      });
    }

    if (req.method === 'POST' && pathname === '/__capture') {
      const raw = await readBody(req);
      const payload = JSON.parse(raw);
      const name = String(payload.name || '');
      const html = String(payload.html || '');
      if (!/^[a-z0-9._-]+\.html$/i.test(name) || !html) return sendJson(res, 400, { ok: false, error: 'invalid capture payload' });
      fs.writeFileSync(path.join(SNAPSHOT_DIR, name), html, 'utf8');
      console.log(`[capture] saved ${name} (${html.length} chars)`);
      return sendJson(res, 200, { ok: true, name, bytes: Buffer.byteLength(html), path: path.join(SNAPSHOT_DIR, name) });
    }

    if (pathname === '/traksy-bridge.js') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');
      return send(res, 200, TRAKSY_BRIDGE_JS, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'public, max-age=300',
        'x-rtt-local-mirror': 'traksy-bridge',
      });
    }

    if (pathname === '/locations') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');
      return await serveTraksyLocations(req, res);
    }

    if (pathname === '/live' || pathname.startsWith('/live/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');
      return await serveTraksyLive(req, res, url);
    }

    if (pathname.startsWith('/assets/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');
      return await serveAsset(req, res, pathname);
    }

    if (pathname === '/sw.js') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');
      return send(res, 200, TRAKSY_SW_JS, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-cache, no-store, must-revalidate',
        'service-worker-allowed': '/',
        'x-rtt-local-mirror': 'service-worker',
      });
    }

    if (pathname === '/manifest.webmanifest' || pathname === '/manifest.json') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed');
      return send(res, 200, JSON.stringify(PWA_MANIFEST), {
        'content-type': 'application/manifest+json; charset=utf-8',
        'cache-control': 'public, max-age=3600',
        'x-rtt-local-mirror': 'pwa-manifest',
      });
    }

    if (pathname === '/favicon.ico') {
      res.writeHead(302, { location: '/assets/img/favicon/favicon-32-e2f594ea.png' });
      return res.end();
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { success: false, message: 'Method not allowed' });
    }

    if (pathname === '/oauth2/userinfo') {
      return send(res, 401, 'Unauthorized\n', {
        'content-type': 'text/plain; charset=utf-8',
        'www-authenticate': 'Bearer',
        'cache-control': 'no-store',
      });
    }

    if (pathname === '/oauth2/start' || pathname === '/oauth2/callback') {
      res.writeHead(302, { location: '/' });
      return res.end();
    }

    if (pathname === '/php/ajax_search.php') {
      const type = (url.searchParams.get('type') || '').toLowerCase();
      if (type === 'tocs') return sendJson(res, 200, null);
      if (type === 'stations' || type === 'locations') return sendJson(res, 200, stations, { 'cache-control': 'public, max-age=3600' });
      return sendJson(res, 200, []);
    }

    if (pathname === '/php/utilities/newsletter/subscribe.php') {
      if (req.method === 'GET') return sendJson(res, 405, { success: false, message: 'Method not allowed' });
      return sendJson(res, 200, { success: false, message: 'Local mirror: newsletter relay is read-only.' });
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'Not found in local mirror' });
    }

    if (pathname === '/search/handler') {
      const type = (url.searchParams.get('type') || '').toLowerCase();
      const query = url.searchParams.get('location') || url.searchParams.get('qsearch') || '';
      const crs = resolveCrs(query);
      if (!crs) {
        res.writeHead(302, { location: '/search/detailed/' });
        return res.end();
      }
      const target = type === 'detailed' ? `/search/detailed/gb-nr:${crs}` : `/search/simple/gb-nr:${crs}`;
      const passthrough = new URLSearchParams();
      for (const key of ['when_date', 'when_time', 'timespan', 'when_timestart', 'when_timeend', 'toc']) {
        const value = url.searchParams.get(key);
        if (value) passthrough.set(key, value);
      }
      const qs = passthrough.toString();
      res.writeHead(302, { location: qs ? `${target}?${qs}` : target });
      return res.end();
    }

    if (pathname === '/traksy/position') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      return await serveTraksyPosition(req, res, url);
    }

    if (pathname === '/traksy' || pathname === '/traksy/') {
      return await serveTraksyPage(req, res, url);
    }

    if (EXTRA_HTML.has(pathname)) {
      return send(res, 200, EXTRA_HTML.get(pathname), { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-rtt-local-mirror': 'notice' });
    }

    if (ROUTE_FILES.has(pathname)) {
      const file = ROUTE_FILES.get(pathname);
      if (serveSnapshot(res, file)) return;
    }

    let m;
    if ((m = pathname.match(/^\/search\/simple\/gb-nr:([A-Za-z0-9]+)(\/arrivals)?\/?$/i))) {
      const crs = m[1].toUpperCase();
      const arrivals = Boolean(m[2]);
      const snapshot = arrivals ? `simple-${crs}-arrivals.html` : `simple-${crs}.html`;
      return await serveStationBoard(res, {
        target: url.pathname + url.search,
        crs,
        direction: arrivals ? 'arrivals' : 'departures',
        detailed: false,
        snapshotNames: [snapshot],
      });
    }

    if ((m = pathname.match(/^\/search\/detailed\/gb-nr:([A-Za-z0-9]+)(\/arrivals)?(?:\/.*)?$/i))) {
      const crs = m[1].toUpperCase();
      return await serveStationBoard(res, {
        target: url.pathname + url.search,
        crs,
        direction: m[2] ? 'arrivals' : 'departures',
        detailed: true,
        snapshotNames: [`detailed-${crs}.html`],
      });
    }

    if ((m = pathname.match(/^\/service\/(gb-nr:[^/]+)\/([^/]+)(?:\/(detailed|arrivals))?\/?$/i))) {
      const uid = decodeURIComponent(m[1]);
      const date = decodeURIComponent(m[2]);
      const uidSafe = uid.replace(/[^A-Za-z0-9_-]/g, '_');
      const uidShort = (uid.includes(':') ? uid.split(':').pop() : uid).replace(/[^A-Za-z0-9_-]/g, '_');
      const candidates = [
        `service-${uidSafe}-${date}.html`,
        `service-${uidSafe}.html`,
        `service-${uidShort}-${date}.html`,
        `service-${uidShort}.html`,
      ];
      const detailed = m[3] === 'detailed';
      return await serveServicePage(res, { req, target: url.pathname + url.search, uid, date, detailed, snapshotNames: candidates });
    }

    if (pathname === '/search/simple' || pathname === '/search/simple/') {
      res.writeHead(302, { location: '/search/' });
      return res.end();
    }

    if (pathname === '/about/products' || pathname === '/about/products/') {
      if (serveSnapshot(res, 'about-developer.html')) return;
    }

    if (isGenericLiveRoute(pathname)) {
      return await serveLivePage(res, url.pathname + url.search);
    }

    return notFound(res, pathname);
  } catch (err) {
    console.error(`[error] ${req.method} ${pathname}: ${err.stack || err.message}`);
    if (!res.headersSent) return sendJson(res, 500, { error: 'local mirror error', detail: err.message });
    if (!res.writableEnded) res.end();
  }
});

server.on('upgrade', (req, socket, head) => {
  let pathname = '';
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    socket.destroy();
    return;
  }
  if (pathname.startsWith('/ws/')) {
    handleTraksySocketUpgrade(req, socket, head);
  } else {
    socket.destroy();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`JJTrains local mirror listening on http://localhost:${PORT} (bound ${HOST})`);
  console.log(`On-demand live capture: ${CHROME_PATH ? 'enabled via ' + CHROME_PATH + (NO_SANDBOX ? ' (no-sandbox)' : '') : 'disabled (no Chrome/Edge/Chromium found); set CHROME_PATH to enable'}; cache TTL ${PAGE_TTL_MS}ms`);
});
