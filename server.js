/* =========================================================
   Openly site renderer
   Opens a public web page in a real hidden browser, lets its
   JavaScript run, and returns the finished page. The website
   builder uses it for sites that draw themselves with code
   (React, Vue, Wix, Webflow ...). Nothing is stored.

   POST /capture  { "url": "https://…", "maxPages": 10 }  ->  a stream of frames:
        every file the site loads (pictures, styles, fonts, scripts, videos),
        the pages, and a short report. See capture() below.
   GET  /         "it is running" page
   ========================================================= */

'use strict';

const http = require('http');
const dns = require('dns').promises;
const net = require('net');
const http2 = { http: require('http'), https: require('https') };
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ALLOWED = String(process.env.ALLOWED_ORIGINS || 'https://openly.pages.dev').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
const ALLOW_LOCAL = process.env.ALLOW_LOCALHOST === '1';
const PORT = +process.env.PORT || 7860;
const LOW = process.env.LOW_MEMORY === '1';          /* small free host (512 MB): one thing at a time */
const MAX_PARALLEL = +process.env.MAX_PARALLEL || (LOW ? 1 : 2);
const MB = 1024 * 1024;
const MAX_HTML = 6 * 1024 * 1024;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function privateIp(ip) {
    if (net.isIPv4(ip)) {
        const p = ip.split('.').map(Number);
        return p[0] === 0 || p[0] === 10 || p[0] === 127 || (p[0] === 100 && p[1] >= 64 && p[1] <= 127) || (p[0] === 169 && p[1] === 254) ||
            (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168) || (p[0] === 192 && p[1] === 0 && p[2] === 0) || (p[0] === 198 && (p[1] === 18 || p[1] === 19)) || p[0] >= 224;
    }
    if (net.isIPv6(ip)) {
        const s = ip.toLowerCase();
        if (s === '::' || s === '::1') return true;
        const b = v6bytes(s);
        if (!b) return true;
        const v4 = (o) => privateIp(b[o] + '.' + b[o + 1] + '.' + b[o + 2] + '.' + b[o + 3]);
        const zeros = (n) => b.slice(0, n).every(x => x === 0);
        if (zeros(10) && b[10] === 255 && b[11] === 255) return v4(12);                                /* ::ffff:a.b.c.d (IPv4 inside IPv6) */
        if (zeros(12)) return true;                                                                      /* ::a.b.c.d and friends */
        if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every(x => x === 0)) return v4(12); /* NAT64 */
        if (b[0] === 0x20 && b[1] === 0x02) return v4(2);                                                /* 6to4 */
        if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0 && b[3] === 0) return true;                     /* Teredo */
        return b[0] === 0xfc || b[0] === 0xfd || b[0] === 0xff || (b[0] === 0xfe && (b[1] & 0x80) === 0x80) || (b[0] === 0x01 && b[1] === 0 && b.slice(2, 8).every(x => x === 0));
    }
    return true;
}

/* an IPv6 address as 16 numbers, or null */
function v6bytes(s) {
    let tail = [], m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (m) { const q = m[2].split('.').map(Number); if (q.some(x => x > 255)) return null; s = m[1] + ((q[0] << 8) | q[1]).toString(16) + ':' + ((q[2] << 8) | q[3]).toString(16); }
    const halves = s.split('::');
    if (halves.length > 2) return null;
    const head = halves[0] ? halves[0].split(':') : [], rest = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : [];
    const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
    if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
    const g = head.concat(Array(fill).fill('0'), rest), out = [];
    for (const x of g) { if (!/^[0-9a-f]{1,4}$/.test(x)) return null; const n = parseInt(x, 16); out.push(n >> 8, n & 255); }
    return out.length === 16 ? out : null;
}

const hostCache = new Map();

async function hostSafe(host) {
    host = host.replace(/^\[|\]$/g, '');
    const c = hostCache.get(host);
    if (c && Date.now() - c.t < 60000) return c.ok;
    let ok = false;
    try {
        if (/^(localhost|.*\.local|.*\.internal)$/i.test(host)) ok = false;
        else if (net.isIP(host)) ok = !privateIp(host);
        else { const list = await dns.lookup(host, { all: true }); ok = list.length > 0 && !list.some(a => privateIp(a.address)); }
    }
    catch (e) { ok = false; }
    hostCache.set(host, { ok, t: Date.now() });
    if (hostCache.size > 3000) hostCache.clear();
    return ok;
}

function target(str) {
    let u;
    try { u = new URL(str); } catch (e) { return null; }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password) return null;
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    if (port !== '80' && port !== '443') return null;
    u.hash = '';
    return u;
}

let browser = null;

async function getBrowser() {
    if (browser && browser.isConnected()) return browser;
    const { chromium } = require('playwright');
    const args = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-extensions', '--disable-background-networking', '--mute-audio'];
    if (LOW) args.push('--js-flags=--max-old-space-size=256', '--disable-features=Translate,BackForwardCache,MediaRouter');
    browser = await chromium.launch({ args });
    return browser;
}

let running = 0;
const waiting = [];
const QUEUE_MAX = +process.env.QUEUE_MAX || 60;               /* how many visitors may wait in line */
const QUEUE_WAIT_MS = +process.env.QUEUE_WAIT_MS || 70000;    /* the longest anyone waits before being sent to the plain copy */
const PER_IP = +process.env.PER_IP || 2;                      /* captures one visitor may have going or waiting at once */
let avgMs = 25000;                                            /* how long a capture usually takes, learned as it runs */

function slot(waiter) {
    return new Promise((resolve, reject) => {
        if (running < MAX_PARALLEL) { running++; return resolve(); }
        if (waiting.length >= QUEUE_MAX) return reject(new Error('busy'));
        waiter.resolve = resolve; waiter.reject = reject; waiter.since = Date.now();
        waiting.push(waiter);
    });
}

function leaveLine(waiter) { const i = waiting.indexOf(waiter); if (i >= 0) waiting.splice(i, 1); }

function release() { const n = waiting.shift(); if (n) n.resolve(); else running--; }

function eta(pos) { return Math.max(5, Math.round(pos * avgMs / Math.max(1, MAX_PARALLEL) / 1000)); }

/* ---------- saved copies: the same site pasted by many people is captured once ---------- */

const CACHE_DIR = path.join(os.tmpdir(), 'openly-cache');
const CACHE_TTL = (+process.env.CACHE_TTL_MIN || 120) * 60 * 1000;
const CACHE_MAX = (+process.env.CACHE_MB || (LOW ? 150 : 600)) * 1024 * 1024;
const inflight = new Map();

try { fs.mkdirSync(CACHE_DIR, { recursive: true }); } catch (e) { }

function cacheKey(t, pages, big) { return crypto.createHash('sha1').update([t.href, pages, big ? 'big' : 'std'].join('|')).digest('hex'); }
function cacheFile(k) { return path.join(CACHE_DIR, k + '.bin'); }

function cacheFresh(k) {
    try { const st = fs.statSync(cacheFile(k)); return Date.now() - st.mtimeMs < CACHE_TTL && st.size > 64; } catch (e) { return false; }
}

function cacheTrim() {
    try {
        const list = fs.readdirSync(CACHE_DIR).map(f => { const fp = path.join(CACHE_DIR, f); const st = fs.statSync(fp); return { fp, t: st.mtimeMs, n: st.size }; });
        let total = list.reduce((a, b) => a + b.n, 0);
        list.sort((a, b) => a.t - b.t);
        for (const e of list) { if (total <= CACHE_MAX && Date.now() - e.t < CACHE_TTL * 3) break; if (Date.now() - e.t < CACHE_TTL && total <= CACHE_MAX) break; try { fs.unlinkSync(e.fp); total -= e.n; } catch (x) { } }
    } catch (e) { }
}

/* =========================================================
   CAPTURE — open the site like a person, scroll all of it,
   and keep every file the browser really loaded.
   ========================================================= */

const KEY = String(process.env.CAPTURE_KEY || '');
const BUDGET_MS = +process.env.CAPTURE_BUDGET_MS || 40000;
const FILE_MAX = 30 * MB;
const MEDIA_MAX = 25 * MB;
const TOTAL_MAX = 70 * MB;
/* Bigger limits, used only when the visitor is on a desktop computer (the editor says so). Never above the hard ceiling. */
const envMB = (k, d) => Math.max(1, +process.env[k] || d);
const BIG = {
    total: Math.min(envMB('BIG_TOTAL_MB', LOW ? 150 : 220), 400) * MB,
    file: Math.min(envMB('BIG_FILE_MB', LOW ? 24 : 90), 150) * MB,
    media: Math.min(envMB('BIG_MEDIA_MB', LOW ? 60 : 90), 150) * MB
};
const BIGIMG = 6 * MB;
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const NORMAL = { total: TOTAL_MAX, file: LOW ? 20 * MB : FILE_MAX, media: MEDIA_MAX };
const TRACKERS = /(google-analytics\.com|googletagmanager\.com|googleadservices\.com|doubleclick\.net|googlesyndication\.com|connect\.facebook\.net|facebook\.com\/tr|hotjar\.|clarity\.ms|mixpanel\.|segment\.(io|com)|fullstory\.com|sentry\.io|intercom\.io|hs-analytics|hubspot\.com\/analytics|stats\.wp\.com|pixel\.wp\.com|plausible\.io|matomo|cloudflareinsights\.com|tiktok\.com\/i18n|snap\.licdn\.com|px\.ads|adservice\.)/i;
const PAGE_OK = /^(document|stylesheet|script|image|font|manifest|other|texttrack)$/;

function textLen(html) {
    return String(html || '').replace(/<(script|style|noscript|template)[\s\S]*?<\/\1>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|\s+/g, ' ').trim().length;
}

function jsShell(html) {
    return /<(div|main)[^>]+id=["'](root|app|__next|___gatsby|svelte|__nuxt)["'][^>]*>\s*<\/\1>/i.test(html);
}

/* One safe way to fetch anything: the address is checked at the moment of connecting (so a trick DNS answer cannot
   swap in a private address later), redirects are never followed here, and the size is capped. */
const dnsCb = require('dns');

function safeLookup(hostname, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    const h = String(hostname).replace(/^\[|\]$/g, '');
    if (/^(localhost|.*\.local|.*\.internal)$/i.test(h)) return cb(new Error('blocked'));
    if (net.isIP(h)) return privateIp(h) ? cb(new Error('blocked')) : (opts && opts.all ? cb(null, [{ address: h, family: net.isIP(h) }]) : cb(null, h, net.isIP(h)));
    dnsCb.lookup(h, { all: true }, (err, list) => {
        if (err) return cb(err);
        if (!list || !list.length || list.some(a => privateIp(a.address))) return cb(new Error('blocked'));
        if (opts && opts.all) return cb(null, list);
        cb(null, list[0].address, list[0].family);
    });
}

function fetchSafe(u, o) {
    o = o || {};
    return new Promise((resolve) => {
        const maxBytes = o.maxBytes || FILE_MAX;
        if (!/^https?:$/.test(u.protocol)) return resolve({ error: 'url' });
        const hh = u.hostname.replace(/^\[|\]$/g, '');
        if (/^(localhost|.*\.local|.*\.internal)$/i.test(hh) || (net.isIP(hh) && privateIp(hh))) return resolve({ error: 'blocked' });
        const lib = u.protocol === 'https:' ? http2.https : http2.http;
        const headers = Object.assign({}, o.headers || {});
        ['host', 'content-length', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-authorization'].forEach(k => delete headers[k]);
        Object.keys(headers).forEach(k => { if (headers[k] === undefined || headers[k] === null) delete headers[k]; });
        headers['user-agent'] = headers['user-agent'] || UA;
        const body = o.body && o.body.length ? o.body : null;
        if (body) headers['content-length'] = String(body.length);
        let finished = false;
        const done = (v) => { if (!finished) { finished = true; resolve(v); } };
        let req;
        try { req = lib.request(u, { method: o.method || 'GET', headers, timeout: 20000, lookup: safeLookup }, r => {
            const len = +r.headers['content-length'] || 0;
            if (len > maxBytes) { r.destroy(); return done({ error: 'toolarge' }); }
            const chunks = []; let n = 0;
            r.on('data', c => { n += c.length; if (n > maxBytes) { r.destroy(); req.destroy(); done({ error: 'toolarge' }); } else chunks.push(c); });
            r.on('end', () => done(o.parts ? { status: r.statusCode, headers: r.headers, parts: chunks, size: n, final: u.href } : { status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks), final: u.href }));
            r.on('error', () => done({ error: 'unreachable' }));
            r.on('aborted', () => done({ error: 'unreachable' }));
        }); } catch (e) { return done({ error: 'unreachable' }); }
        req.on('timeout', () => { req.destroy(); done({ error: 'unreachable' }); });
        req.on('error', (e) => done({ error: /blocked/.test(String(e && e.message)) ? 'blocked' : 'unreachable' }));
        if (body) req.write(body);
        req.end();
    });
}

/* a whole file with a size cap, following redirects one safe step at a time (used for videos and sounds) */
async function streamGet(urlStr, maxBytes, depth) {
    depth = depth || 0;
    let u;
    try { u = new URL(urlStr); } catch (e) { return { error: 'url' }; }
    const r = await fetchSafe(u, { maxBytes, parts: true, headers: { accept: '*/*', 'accept-encoding': 'identity' } });
    if (r.error) return r;
    if (r.status >= 300 && r.status < 400 && r.headers.location) {
        if (depth >= 4) return { error: 'redirects' };
        let nx; try { nx = new URL(r.headers.location, u).href; } catch (e) { return { error: 'url' }; }
        return streamGet(nx, maxBytes, depth + 1);
    }
    if (r.status >= 400) return { error: 'missing', status: r.status };
    return { parts: r.parts, size: r.size, final: u.href, type: String(r.headers['content-type'] || '').split(';')[0].toLowerCase(), status: r.status };
}

function jarHeader(jar, host, existing) {
    const m = jar && jar.get(host);
    if (!m || !m.size) return existing;
    const mine = Array.from(m).map(([k, v]) => k + '=' + v).join('; ');
    return existing ? existing + '; ' + mine : mine;
}

function jarStore(jar, host, sc) {
    if (!jar || !sc) return;
    let m = jar.get(host);
    if (!m) jar.set(host, m = new Map());
    [].concat(sc).forEach(c => { const mm = /^\s*([^=;\s]+)=([^;]*)/.exec(c); if (mm) m.set(mm[1], mm[2]); });
}

/* follow redirects ourselves, checking every step; gives the last answer and the address it came from */
async function fetchFollow(u0, o, hops) {
    let u = u0, r, n = 0;
    const chain = [];
    for (;;) {
        if (o.jar) { o = Object.assign({}, o, { headers: Object.assign({}, o.headers || {}) }); const ck = jarHeader(o.jar, u.hostname, o.headers.cookie); if (ck) o.headers.cookie = ck; }
        r = await fetchSafe(u, o);
        if (r.error) return r;
        if (o.jar) jarStore(o.jar, u.hostname, r.headers['set-cookie']);
        chain.push(u.href);
        if (r.status >= 300 && r.status < 400 && r.headers.location) {
            if (++n > (hops || 6)) return { error: 'redirects' };
            let nx; try { nx = new URL(r.headers.location, u); } catch (e) { return { error: 'url' }; }
            if (!/^https?:$/.test(nx.protocol)) return { error: 'url' };
            if (r.status === 301 || r.status === 302 || r.status === 303) { o = Object.assign({}, o, { method: 'GET', body: null }); }
            u = nx; continue;
        }
        r.final = u.href; r.chain = chain;
        return r;
    }
}

async function capture(startUrl, maxPages, emit, cancelled, big) {
    const L = big ? BIG : NORMAL;

    const t0 = Date.now(), deadline = t0 + BUDGET_MS;
    const left = () => deadline - Date.now();
    const b = await getBrowser();
    const ctx = await b.newContext({ userAgent: UA, viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', acceptDownloads: false, locale: 'en-US' });

    const navCache = new Map();      /* first-page answers, used once */
    const finalMap = new Map();      /* address asked for -> address that really answered */
    const jar = new Map();           /* tiny cookie memory so cookie-then-redirect sites do not loop */
    const sent = new Map();          /* final url -> true */
    const media = new Set();
    const direct = new Set();      /* big pictures sent straight from here; the browser only gets a tiny stand-in, so it never has to decode them */
    const skipped = [];
    const pending = [];
    let total = 0, nfiles = 0, jsBuilt = null;

    const note = (url, reason) => { if (!skipped.some(s => s.url === url)) skipped.push({ url, reason }); };

    try {

        await ctx.route('**/*', async route => {
            const req = route.request(), u = req.url();
            if (/^(data|blob|about):/i.test(u)) return route.continue();
            let x;
            try { x = new URL(u); } catch (e) { return route.abort(); }
            if (!/^https?:$/.test(x.protocol)) return route.abort();
            const t = req.resourceType();
            if (t === 'websocket' || t === 'eventsource') return route.abort();
            if (TRACKERS.test(u)) { note(u, 'tracker'); return route.abort(); }
            if (t === 'media') { media.add(u); return route.abort(); }
            if (!(await hostSafe(x.hostname))) { note(u, 'blocked'); return route.abort(); }
            /* the browser never connects to the internet by itself: every request is made here, checked, and handed back */
            const hdr = req.headers();
            { const ck = jarHeader(jar, x.hostname, hdr.cookie); if (ck) hdr.cookie = ck; }
            let r;
            if (t === 'document') {
                r = navCache.get(u);
                if (r) navCache.delete(u);
                else {
                    r = await fetchSafe(x, { method: req.method(), headers: hdr, body: req.postDataBuffer(), maxBytes: L.file });
                    /* a page that tries to send the browser somewhere else is not followed here: the first address was already resolved safely */
                    if (!r.error && r.status >= 300 && r.status < 400) { note(u, 'redirect'); return route.abort(); }
                }
            }
            else {
                r = await fetchFollow(x, { method: req.method(), headers: hdr, body: req.postDataBuffer(), maxBytes: L.file, jar: jar }, 6);
                if (!r.error) finalMap.set(u, r.final);
            }
            if (r.error) { note(u, r.error === 'toolarge' ? 'toolarge' : r.error === 'blocked' ? 'blocked' : 'unreachable'); return route.abort(); }
            jarStore(jar, x.hostname, r.headers['set-cookie']);
            if (t === 'image' && r.status === 200 && r.body && r.body.length > BIGIMG) {
                const ct = String(r.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
                if (/^image\//.test(ct) && ct !== 'image/svg+xml') {
                    const fin = r.final || u;
                    direct.add(u);
                    if (!sent.has(fin)) {
                        if (total > L.total) note(fin, 'limit');
                        else { sent.set(fin, true); total += r.body.length; nfiles++; await emit({ t: 'file', url: fin, final: fin, type: ct, status: 200, size: r.body.length }, r.body); }
                    }
                    if (fin !== u) await emit({ t: 'alias', url: u, to: fin });
                    try { return await route.fulfill({ status: 200, contentType: 'image/png', body: PIXEL }); } catch (e) { return; }
                }
            }
            const out = {};
            Object.keys(r.headers).forEach(k => { if (!/^(transfer-encoding|connection|keep-alive|content-length|set-cookie)$/i.test(k)) out[k] = [].concat(r.headers[k]).join(', '); });
            try { return await route.fulfill({ status: r.status, headers: out, body: r.body }); } catch (e) { return; }
        });

        async function handle(resp, page) {
            try {
                const req = resp.request(), type = req.resourceType(), st = resp.status();
                if (!PAGE_OK.test(type) || type === 'document') return;
                if (direct.has(resp.url())) return;
                if (st >= 300 && st < 400) return;
                const asked = resp.url(), final = finalMap.get(asked) || asked, url = final;
                if (/^(data|blob):/i.test(final)) return;
                if (st === 206) { media.add(final); return; }
                if (st >= 400) { note(url, 'missing'); return; }
                const aliases = asked !== final ? [asked] : [];
                if (sent.has(final)) { for (const a of aliases) await emit({ t: 'alias', url: a, to: final }); return; }
                sent.set(final, true);
                const len = +(resp.headers()['content-length'] || 0);
                if (len > L.file) { note(url, 'toolarge'); return; }
                if (total > L.total) { note(url, 'limit'); return; }
                const body = await resp.body();
                if (body.length > L.file) { note(url, 'toolarge'); return; }
                total += body.length; nfiles++;
                await emit({ t: 'file', url: final, final, type: String(resp.headers()['content-type'] || '').toLowerCase(), status: st, size: body.length }, body);
                for (const a of aliases) await emit({ t: 'alias', url: a, to: final });
            }
            catch (e) { /* body gone (navigation) — the page will ask again if it needs it */ }
        }

        async function load(u, isHome) {

            const page = await ctx.newPage();
            const mine = [];

            page.setDefaultTimeout(15000);
            page.on('dialog', d => d.dismiss().catch(() => { }));
            page.on('response', r => { const p = handle(r, page); mine.push(p); pending.push(p); });

            try {

                const pre = await fetchFollow(new URL(u), { headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'accept-language': 'en-US,en;q=0.9' }, jar: jar }, 8);
                if (pre.error) return { failed: pre.error };
                navCache.set(pre.final, pre);
                const resp = await page.goto(pre.final, { waitUntil: 'domcontentloaded', timeout: Math.max(6000, Math.min(25000, left())) });
                if (!resp) throw new Error('noresponse');

                const status = resp.status(), ctype = String(resp.headers()['content-type'] || '').toLowerCase();
                let orig = Buffer.alloc(0);

                try { orig = await resp.body(); } catch (e) { }

                if (isHome && status < 400 && ctype && !/html|xml/.test(ctype)) return { notHtml: ctype, status };

                try { await page.waitForLoadState('networkidle', { timeout: Math.min(8000, Math.max(1500, left() / 3)) }); } catch (e) { }

                /* scroll the whole page so lazy pictures and reveal-on-scroll content load */
                await page.evaluate(async () => {
                    const vh = window.innerHeight || 900;
                    let y = 0, guard = 0;
                    while (guard++ < 60) {
                        const h = Math.min(document.documentElement.scrollHeight, 30000);
                        if (y >= h) break;
                        window.scrollTo(0, y);
                        y += Math.round(vh * 0.75);
                        await new Promise(r => setTimeout(r, 140));
                    }
                    window.scrollTo(0, document.documentElement.scrollHeight);
                    await new Promise(r => setTimeout(r, 500));
                    window.scrollTo(0, 0);
                    try { await document.fonts.ready; } catch (e) { }
                    await new Promise(r => setTimeout(r, 400));
                }).catch(() => { });

                try { await page.waitForLoadState('networkidle', { timeout: Math.min(4000, Math.max(1000, left() / 4)) }); } catch (e) { }

                const info = await page.evaluate(() => {
                    const abs = (v) => { try { return new URL(v, document.baseURI).href; } catch (e) { return ''; } };
                    const med = [];
                    document.querySelectorAll('video, audio, video source, audio source').forEach(el => { const s = el.currentSrc || el.getAttribute('src'); if (s) med.push(abs(s)); });
                    document.querySelectorAll('[data-video],[data-src-video],[data-video-src],[data-mp4],[data-webm]').forEach(el => { ['data-video', 'data-src-video', 'data-video-src', 'data-mp4', 'data-webm'].forEach(a => { const s = el.getAttribute(a); if (s && /\.(mp4|webm|ogv|mov|m4v|mp3|ogg|wav)(\?|$)/i.test(s)) med.push(abs(s)); }); });
                    return { media: med.filter(Boolean), links: Array.from(document.querySelectorAll('a[href]')).map(a => a.href), title: document.title || '', html: '<!DOCTYPE html>\n' + document.documentElement.outerHTML };
                });

                info.media.forEach(m => media.add(m));

                await Promise.allSettled(mine.slice());

                return { final: page.url(), status, ctype, orig, rendered: info.html, title: info.title, links: info.links };

            }
            finally { await page.close().catch(() => { }); }

        }

        await emit({ t: 'progress', text: 'Opening the website in a real browser…', pct: 5 });

        const home = await load(startUrl.href, true);

        if (home.failed) { await emit({ t: 'done', ok: false, reason: home.failed === 'blocked' ? 'unsafe' : 'capture' }); return; }

        if (home.notHtml) { await emit({ t: 'done', ok: false, reason: 'nothtml', type: home.notHtml }); return; }

        const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } };
        const homeFinal = new URL(home.final);
        const challenge = /just a moment|attention required|access denied|checking your browser|are you a robot|captcha|verify you are human/i.test(home.title) || ((home.status === 403 || home.status === 503 || home.status === 429) && textLen(home.orig.toString('utf8')) < 800);

        if (home.status >= 400 || challenge) { await emit({ t: 'done', ok: false, reason: challenge ? 'blocked-by-site' : 'status', status: home.status }); return; }

        const origText = home.orig.toString('utf8');
        const lo = textLen(origText), lr = textLen(home.rendered);

        jsBuilt = jsShell(origText) || (lo < 60 && lr >= 120 && /<script/i.test(origText)) || lr > lo * 3 + 500;

        await emit({ t: 'mode', jsBuilt });

        const pagesOut = [];

        async function sendPage(u, p) {
            const bytes = jsBuilt ? Buffer.from(p.rendered, 'utf8') : p.orig;
            await emit({ t: 'page', url: u, final: p.final, status: p.status, title: p.title, type: jsBuilt ? 'text/html; charset=utf-8' : p.ctype }, bytes);
            pagesOut.push(u);
        }

        await sendPage(startUrl.href, home);
        await emit({ t: 'progress', text: 'Home page saved · ' + nfiles + ' files', pct: 25 });

        /* the other pages of the same site */
        const seen = new Set([homeFinal.origin + homeFinal.pathname.replace(/\/index\.html?$/i, '/')]);
        const queue = [];

        home.links.forEach(l => {
            let x; try { x = new URL(l); } catch (e) { return; }
            if (!/^https?:$/.test(x.protocol) || hostOf(l) !== hostOf(homeFinal.href)) return;
            if (/\.[a-z0-9]{2,5}$/i.test(x.pathname) && !/\.html?$/i.test(x.pathname)) return;
            const k = x.origin + x.pathname.replace(/\/index\.html?$/i, '/');
            if (seen.has(k)) return;
            seen.add(k); queue.push(x.origin + x.pathname + x.search);
        });

        const want = queue.slice(0, Math.max(0, maxPages - 1));
        queue.slice(want.length).forEach(u => note(u, 'limit'));

        let idx = 0;

        async function worker() {
            while (idx < want.length && !cancelled()) {
                const u = want[idx++];
                if (left() < 6000) { note(u, 'time'); continue; }
                try {
                    const p = await load(u, false);
                    if (p.failed) { note(u, p.failed); continue; }
                    if (p.notHtml || p.status >= 400 || (p.ctype && !/html/.test(p.ctype))) { note(u, 'missing'); continue; }
                    await sendPage(u, p);
                    await emit({ t: 'progress', text: 'Pages saved: ' + pagesOut.length + ' · ' + nfiles + ' files', pct: 25 + Math.round(45 * pagesOut.length / Math.max(1, want.length + 1)) });
                }
                catch (e) { note(u, 'unreachable'); }
            }
        }

        await Promise.all(LOW ? [worker()] : [worker(), worker(), worker()]);

        await Promise.allSettled(pending.splice(0));

        /* videos and sounds: the browser was told not to play them, so fetch each one in full here */
        const list = Array.from(media).filter(u => !TRACKERS.test(u)).slice(0, 24);
        let mi = 0;

        async function mworker() {
            while (mi < list.length && !cancelled()) {
                const u = list[mi++];
                if (sent.has(u)) continue;
                if (left() < 3000 || total > L.total) { note(u, left() < 3000 ? 'time' : 'limit'); continue; }
                await emit({ t: 'progress', text: 'Getting videos and sounds… ' + mi + ' of ' + list.length, pct: 75 + Math.round(18 * mi / list.length) });
                const r = await streamGet(u, L.media);
                if (r.error) { note(u, r.error); continue; }
                sent.set(u, true); total += r.size; nfiles++;
                await emit({ t: 'file', url: u, final: r.final, type: r.type, status: r.status, size: r.size }, r.parts);
            }
        }

        await Promise.all(LOW ? [mworker()] : [mworker(), mworker()]);

        await emit({ t: 'done', ok: true, jsBuilt, pages: pagesOut.length, files: nfiles, skipped, ms: Date.now() - t0 });

    }
    finally { await ctx.close().catch(() => { }); }

}

function frame(h, body, parts) {
    /* body may be one Buffer or a list of Buffers (big videos are kept in pieces, never copied into one) */
    const list = Array.isArray(body) ? body : [body || Buffer.alloc(0)];
    const hb = Buffer.from(JSON.stringify(h), 'utf8'), blen = list.reduce((a, b) => a + b.length, 0), head = Buffer.alloc(8);
    head.writeUInt32BE(hb.length, 0); head.writeUInt32BE(blen, 4);
    if (parts) return [Buffer.concat([head, hb])].concat(list);
    return Buffer.concat([head, hb].concat(list));
}


const stats = { since: new Date().toISOString(), started: 0, ok: 0, failed: 0, busy: 0, blocked: 0, reasons: {} };

const hits = new Map();
const ipBusy = new Map();

function limited(ip) {
    const now = Date.now();
    let e = hits.get(ip);
    if (!e || now - e.t > 10 * 60 * 1000) { e = { t: now, n: 0 }; hits.set(ip, e); }
    e.n++;
    return e.n > 120;
}

function send(res, code, obj, origin) {
    const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
    if (origin) { h['Access-Control-Allow-Origin'] = origin; h.Vary = 'Origin'; h['Access-Control-Allow-Methods'] = 'POST, OPTIONS'; h['Access-Control-Allow-Headers'] = 'Content-Type'; }
    res.writeHead(code, h);
    res.end(JSON.stringify(obj));
}

function originOk(o) {
    if (!o) return false;
    o = o.replace(/\/$/, '');
    return ALLOWED.indexOf(o) !== -1 || (ALLOW_LOCAL && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o));
}


async function handleCapture(req, res, origin, viaKey) {

    const ip = String((viaKey && req.headers['x-client-ip']) || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

    if (limited(ip)) return send(res, 429, { error: 'rate' }, origin);

    let body = '';

    try {
        await new Promise((resolve, reject) => { let dead = false; req.on('data', c => { if (dead) return; body += c; if (body.length > 8192) { dead = true; reject(new Error('big')); } }); req.on('end', resolve); req.on('error', reject); });
    }
    catch (e) { res.setHeader('Connection', 'close'); return send(res, 413, { error: 'body' }, origin); }

    let j = {}, t;

    try { j = JSON.parse(body); t = target(j.url); } catch (e) { t = null; }

    if (!t) return send(res, 400, { error: 'url' }, origin);
    if (!(await hostSafe(t.hostname))) return send(res, 400, { error: 'blocked' }, origin);

    const pages = Math.max(1, Math.min(14, +j.maxPages || 10)), big = j.big === true, key = cacheKey(t, pages, big);

    if ((ipBusy.get(ip) || 0) >= PER_IP) { stats.busy++; return send(res, 429, { error: 'rate' }, origin); }

    ipBusy.set(ip, (ipBusy.get(ip) || 0) + 1);

    let gone = false, waiter = {}, counted = true;

    const done1 = () => { if (!counted) return; counted = false; const n = (ipBusy.get(ip) || 1) - 1; if (n > 0) ipBusy.set(ip, n); else ipBusy.delete(ip); };

    res.on('close', () => { gone = true; leaveLine(waiter); if (waiter.reject) { try { waiter.reject(new Error('left')); } catch (e) { } } });

    const h = { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Accel-Buffering': 'no' };

    if (origin) { h['Access-Control-Allow-Origin'] = origin; h.Vary = 'Origin'; }

    const say = (text, pct) => { if (!gone) { for (const piece of frame({ t: 'progress', text, pct: pct || 3 }, null, true)) if (piece.length) res.write(piece); } };

    const serveSaved = () => new Promise(resolve => {
        const rs = fs.createReadStream(cacheFile(key));
        rs.on('error', () => resolve(false));
        rs.on('open', () => { try { fs.utimesSync(cacheFile(key), new Date(), new Date()); } catch (e) { } });
        rs.on('end', () => resolve(true));
        res.on('close', () => rs.destroy());
        rs.pipe(res, { end: false });
    });

    try {

        /* 1. somebody just copied this same site: use that copy */
        if (j.fresh !== true) {

            if (!cacheFresh(key) && inflight.has(key)) {
                res.writeHead(200, h);
                say('Someone just asked for this same website. Using their copy…', 5);
                try { await Promise.race([inflight.get(key), new Promise(r => setTimeout(r, QUEUE_WAIT_MS))]); } catch (e) { }
            }

            if (cacheFresh(key)) {
                if (!res.headersSent) res.writeHead(200, h);
                say('Found a recent copy of this website. Opening it…', 8);
                stats.cached = (stats.cached || 0) + 1;
                if (await serveSaved()) { res.end(); return; }
                if (gone) { res.end(); return; }
            }

        }

        /* 2. wait in line, telling the visitor where they are */
        let tick = null;

        if (!res.headersSent) res.writeHead(200, h);

        try {

            if (running >= MAX_PARALLEL && waiting.length >= QUEUE_MAX) throw new Error('busy');

            const ticker = () => { const pos = waiting.indexOf(waiter) + 1; if (pos > 0) say('Lots of people are using this right now. You are number ' + pos + ' in line, about ' + eta(pos) + ' seconds.', 3); };

            if (running >= MAX_PARALLEL) { tick = setInterval(ticker, 3500); setTimeout(ticker, 200); }

            await Promise.race([
                slot(waiter),
                new Promise((_, rej) => setTimeout(() => { leaveLine(waiter); rej(new Error('waited')); }, QUEUE_WAIT_MS))
            ]);

            if (tick) clearInterval(tick);

        }
        catch (e) {
            if (tick) clearInterval(tick);
            stats.busy++;
            if (!gone) for (const piece of frame({ t: 'done', ok: false, reason: 'busy' }, null, true)) if (piece.length) res.write(piece);
            res.end();
            return;
        }

        if (gone) { release(); res.end(); return; }

        stats.started++;

        /* 3. capture, and keep a copy for the next visitor */
        let resolveFlight; inflight.set(key, new Promise(r => { resolveFlight = r; }));

        const tmp = cacheFile(key) + '.' + process.pid + '.tmp';
        let out = null, complete = false;

        try { out = fs.createWriteStream(tmp); out.on('error', () => { out = null; }); } catch (e) { out = null; }

        const t0 = Date.now();

        const emit = async (hd, bd) => {
            if (hd.t === 'done') { if (hd.ok) { stats.ok++; complete = true; } else { stats.failed++; stats.reasons[hd.reason || 'unknown'] = (stats.reasons[hd.reason || 'unknown'] || 0) + 1; } }
            const fr = frame(hd, bd, true);
            if (out && hd.t !== 'progress') { for (const piece of fr) if (piece.length) out.write(piece); }
            if (gone) return;
            let ok = true; for (const piece of fr) if (piece.length) ok = res.write(piece);
            if (!ok) await new Promise(r => { const f = () => { res.off('drain', f); res.off('close', f); r(); }; res.on('drain', f); res.on('close', f); });
        };

        try {
            await capture(t, pages, emit, () => gone, big);
        }
        catch (e) {
            complete = false;
            await emit({ t: 'done', ok: false, reason: 'capture' });
        }
        finally {

            release();
            avgMs = Math.round(avgMs * 0.7 + (Date.now() - t0) * 0.3);

            const finish = () => {
                inflight.delete(key); resolveFlight();
            };

            if (out) {
                out.end(() => {
                    try { if (complete) { fs.renameSync(tmp, cacheFile(key)); cacheTrim(); } else fs.unlinkSync(tmp); } catch (e) { try { fs.unlinkSync(tmp); } catch (x) { } }
                    finish();
                });
            }
            else finish();

            res.end();

        }

    }
    finally { done1(); }

}

const server = http.createServer(async (req, res) => {

    const origin = String(req.headers.origin || '');

    if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
        return res.end(JSON.stringify({ ok: true, running: running, waiting: waiting.length, capacity: MAX_PARALLEL, queueMax: QUEUE_MAX, avgSeconds: Math.round(avgMs / 1000), stats: stats }));
    }

    if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex' });
        return res.end('<!DOCTYPE html><meta charset="utf-8"><title>Site renderer</title><body style="font-family:system-ui;max-width:30rem;margin:15vh auto;padding:0 1.5rem"><h1>It\'s running.</h1><p>This is the helper behind the website builder.</p>');
    }

    const path = req.url.split('?')[0];
    const keyOk = !!KEY && req.headers['x-capture-key'] === KEY;

    if (path === '/capture') {
        if (req.method === 'OPTIONS' && originOk(origin)) { res.writeHead(204, { 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Capture-Key' }); return res.end(); }
        if (req.method !== 'POST') return send(res, 405, { error: 'method' });
        if (!(keyOk || (!KEY && originOk(origin)))) return send(res, 403, { error: 'origin' });
        return handleCapture(req, res, origin, keyOk);
    }

    return send(res, 404, { error: 'route' }, origin);

});

if (require.main === module) server.listen(PORT, () => console.log('renderer on ' + PORT));

module.exports = { server, privateIp, target, hostSafe, capture, frame };
