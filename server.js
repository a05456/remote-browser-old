// Remote browser: Chrome (headless=new) in $HOME + CDP screencast over WebSocket.
// No root, no Docker, no Xvfb. Requires Node 18+ and the "ws" package.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const PORT = +process.env.PORT || 8000;
const CDP_PORT = 9222;
const W = 1280, H = 800;
const TOKEN = process.env.TOKEN || crypto.randomBytes(16).toString('hex');
const HOME = process.env.HOME;
const PROFILE = process.env.PROFILE_DIR || path.join(HOME, 'rb-profile');
const PROXY = process.env.PROXY; // e.g. socks5://127.0.0.1:1055
// Make the browser's identity consistent with the IP it exits from. Override per run, e.g.
//   TZ_NAME=America/New_York LANG_TAG=en-US ./start.sh
const TZ_NAME = process.env.TZ_NAME || 'Asia/Jerusalem';
const LANG_TAG = process.env.LANG_TAG || 'he-IL';
const LANG_BASE = LANG_TAG.split('-')[0];

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const base = path.join(HOME, 'browser', 'chrome');
  for (const d of fs.existsSync(base) ? fs.readdirSync(base) : []) {
    const p = path.join(base, d, 'chrome-linux64', 'chrome');
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Chrome not found. Run start.sh or set CHROME_PATH.');
}

// ---------- launch Chrome ----------
const chromeArgs = [
  '--headless=new',
  `--remote-debugging-port=${CDP_PORT}`,
  '--remote-debugging-address=127.0.0.1',
  `--user-data-dir=${PROFILE}`,
  `--window-size=${W},${H}`,
  '--no-sandbox', '--disable-dev-shm-usage',
  '--disable-blink-features=AutomationControlled', // navigator.webdriver = false
  `--lang=${LANG_TAG}`,
  '--no-first-run', '--no-default-browser-check',
];
// Default: no GPU. WEBGL=1 enables software WebGL (SwiftShader), because "no WebGL at all" is itself a bot signal.
if (process.env.WEBGL === '1') chromeArgs.push('--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist');
else chromeArgs.push('--disable-gpu');
if (PROXY) chromeArgs.push(`--proxy-server=${PROXY}`);
chromeArgs.push('about:blank');

const chrome = spawn(findChrome(), chromeArgs, { stdio: ['ignore', 'ignore', 'inherit'] });
chrome.on('exit', (c) => { console.error('Chrome exited', c); process.exit(1); });
for (const s of ['SIGINT', 'SIGTERM', 'exit']) process.on(s, () => { try { chrome.kill(); } catch {} if (s !== 'exit') process.exit(0); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- CDP ----------
let cdp, msgId = 0;
const pending = new Map();
const clients = new Set();

function cdpSend(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    cdp.send(JSON.stringify({ id, method, params }));
  });
}

async function connectCdp() {
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      target = list.find((t) => t.type === 'page');
    } catch {}
    if (!target) await sleep(500);
  }
  if (!target) throw new Error('Could not reach Chrome DevTools port');

  cdp = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false });
  await new Promise((r, j) => { cdp.on('open', r); cdp.on('error', j); });
  cdp.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.id) {
      const p = pending.get(m.id); pending.delete(m.id);
      if (p) m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    } else onEvent(m);
  });

  await cdpSend('Page.enable');
  await cdpSend('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });

  // One consistent identity: UA string, UA client hints (sec-ch-ua*), language, timezone.
  // Before, only the UA string was changed, while the client hints still said "HeadlessChrome".
  const v = await cdpSend('Browser.getVersion');
  const full = (v.product.match(/\/([\d.]+)/) || [])[1] || '120.0.0.0';
  const major = full.split('.')[0];
  const brands = [
    { brand: 'Not.A/Brand', version: '99' },
    { brand: 'Chromium', version: major },
    { brand: 'Google Chrome', version: major },
  ];
  await cdpSend('Emulation.setUserAgentOverride', {
    userAgent: v.userAgent.replace('HeadlessChrome', 'Chrome'),
    acceptLanguage: `${LANG_TAG},${LANG_BASE};q=0.9,en-US;q=0.8,en;q=0.7`,
    platform: 'Linux x86_64',
    userAgentMetadata: {
      brands,
      fullVersionList: brands.map((b) => ({ brand: b.brand, version: b.brand === 'Not.A/Brand' ? '99.0.0.0' : full })),
      platform: 'Linux', platformVersion: '6.5.0', architecture: 'x86', model: '', mobile: false, bitness: '64', wow64: false,
    },
  });
  await cdpSend('Emulation.setTimezoneOverride', { timezoneId: TZ_NAME }).catch((e) => console.error('timezone:', e.message));
  await cdpSend('Emulation.setLocaleOverride', { locale: LANG_TAG }).catch(() => {});

  // Keep everything in one tab: links with target=_blank / window.open load in the same tab.
  await cdpSend('Page.addScriptToEvaluateOnNewDocument', {
    source: `window.open=(u)=>{if(u)location.href=u;return null};
document.addEventListener('click',e=>{const a=e.target.closest&&e.target.closest('a[target]');if(a)a.target='_self'},true);`,
  });
}

let latest = { seq: 0, url: '' };
const ring = new Map();            // seq -> Buffer (4-byte BE seq + jpeg)
const waiters = new Set();         // { k, res, timer }
function frameBuf(seq, jpeg) { const h = Buffer.alloc(4); h.writeUInt32BE(seq); return Buffer.concat([h, jpeg]); }
function sendFrame(res, buf) {
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
  res.end(buf);
}
function onEvent(m) {
  if (m.method === 'Page.screencastFrame') {
    const { data, sessionId } = m.params;
    const seq = ++latest.seq;
    ring.set(seq, frameBuf(seq, Buffer.from(data, 'base64')));
    ring.delete(seq - 40);
    for (const w of [...waiters]) if (w.k <= seq) { clearTimeout(w.timer); waiters.delete(w); sendFrame(w.res, ring.get(w.k) || ring.get(seq)); }
    cdpSend('Page.screencastFrameAck', { sessionId }).catch(() => {});
  } else if (m.method === 'Page.frameNavigated' && !m.params.frame.parentId) {
    latest.url = m.params.frame.url;
  } else if (m.method === 'Page.javascriptDialogOpening') {
    cdpSend('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
  }
}

async function startScreencast() {
  await cdpSend('Page.stopScreencast').catch(() => {});
  await cdpSend('Page.startScreencast', { format: 'jpeg', quality: 50, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
}

function normaliseUrl(s) {
  s = String(s || '').trim();
  if (!s) return 'about:blank';
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
  if (!/\s/.test(s) && s.includes('.')) return 'https://' + s;
  return 'https://www.google.com/search?q=' + encodeURIComponent(s);
}

async function handle(m) {
  switch (m.t) {
    case 'nav': return cdpSend('Page.navigate', { url: normaliseUrl(m.url) });
    case 'reload': return cdpSend('Page.reload');
    case 'back':
    case 'forward': {
      const h = await cdpSend('Page.getNavigationHistory');
      const e = h.entries[h.currentIndex + (m.t === 'back' ? -1 : 1)];
      if (e) return cdpSend('Page.navigateToHistoryEntry', { entryId: e.id });
      return;
    }
    case 'mouse':
      return cdpSend('Input.dispatchMouseEvent', {
        type: m.type, x: m.x, y: m.y, button: m.button, buttons: m.buttons | 0,
        clickCount: m.clickCount | 0, modifiers: m.mods | 0,
      });
    case 'wheel':
      return cdpSend('Input.dispatchMouseEvent', { type: 'mouseWheel', x: m.x, y: m.y, deltaX: m.dx, deltaY: m.dy });
    case 'key': {
      const p = {
        type: m.dir === 'up' ? 'keyUp' : (m.text ? 'keyDown' : 'rawKeyDown'),
        key: m.key, code: m.code, windowsVirtualKeyCode: m.vk | 0, nativeVirtualKeyCode: m.vk | 0, modifiers: m.mods | 0,
      };
      if (m.text && m.dir === 'down') { p.text = m.text; p.unmodifiedText = m.text; }
      if (m.cmd) p.commands = [m.cmd];
      return cdpSend('Input.dispatchKeyEvent', p);
    }
    case 'text': return cdpSend('Input.insertText', { text: String(m.text || '') });
  }
}

// ---------- HTTP only (no WebSocket: the Cloud Shell relay rejects upgrades) ----------
const REQUIRE_TOKEN = process.env.REQUIRE_TOKEN === '1';
const authed = (req) => !REQUIRE_TOKEN || new URL(req.url, 'http://x').searchParams.get('token') === TOKEN;

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  if (!authed(req)) { res.writeHead(403); return res.end('Forbidden'); }

  if (req.method === 'GET' && p.endsWith('/url')) {
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    return res.end(latest.url);
  }
  if (req.method === 'GET' && p.endsWith('/frame')) {
    const k = +u.searchParams.get('n') || 0;   // 0 = "give me the newest frame"
    if (k === 0) { startScreencast().catch(() => {}); }
    if (k === 0 && latest.seq > 0) return sendFrame(res, ring.get(latest.seq));
    if (k > 0 && k <= latest.seq) return sendFrame(res, ring.get(k) || ring.get(latest.seq));
    const w = { k: k || latest.seq + 1, res };
    w.timer = setTimeout(() => { waiters.delete(w); res.writeHead(204); res.end(); }, 15000);
    waiters.add(w);
    req.on('close', () => { clearTimeout(w.timer); waiters.delete(w); });
    return;
  }

  if (req.method === 'POST' && p.endsWith('/in')) {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 1e6) req.destroy(); });
    req.on('end', async () => {
      try { for (const m of JSON.parse(body)) await handle(m).catch(() => {}); } catch {}
      res.writeHead(204); res.end();
    });
    return;
  }

  if (req.method === 'GET' && (p.endsWith('/') || p.endsWith('/index.html'))) {
    console.log('[http] page', p);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8'));
  }
  res.writeHead(404); res.end('Not found');
});

connectCdp().then(async () => {
  await startScreencast();
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Listening on 127.0.0.1:${PORT}`);
    if (!REQUIRE_TOKEN) console.log('WARNING: authentication is OFF. Stop the server when done.');
  });
}).catch((e) => { console.error(e); process.exit(1); });
