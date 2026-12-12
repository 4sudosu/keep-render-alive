'use strict';
/*
 * Keep Render Alive - dashboard that pings your Render sites on a schedule
 * so they don't spin down. Zero dependencies: Node >= 18 only.
 *
 * Config (.env): ADMIN_PASSWORD, PING_INTERVAL_MINUTES (default for new sites), PORT
 * Data: sites.json next to this file (created automatically).
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;

// --- tiny .env loader (no dotenv dependency) -------------------------------
(function loadEnv() {
  try {
    for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const m = t.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (!m || process.env[m[1]] !== undefined) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      process.env[m[1]] = v;
    }
  } catch { /* no .env file - env/defaults are used */ }
})();

function clampInt(v, min, max, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : dflt;
}

// Pterodactyl passes the allocated port as SERVER_PORT - prefer it over PORT.
const PORT = clampInt(process.env.SERVER_PORT || process.env.PORT || 3000, 1, 65535, 3000);
const HOST = process.env.HOST || '0.0.0.0';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';
if (!process.env.ADMIN_PASSWORD) {
  console.warn('[warn] ADMIN_PASSWORD is not set in .env - using default password "admin". Change it before deploying!');
}
const PING_INTERVAL_MINUTES = clampInt(process.env.PING_INTERVAL_MINUTES, 1, 60, 5); // default for new sites
const MAX_ATTEMPTS = 3; // wrong passwords before lockout (locked until server restart)
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const PING_TIMEOUT_MS = 10000;
const COOKIE = 'kra_session';
const DATA_FILE = path.join(ROOT, 'sites.json');

// --- state (in memory: restarts clear sessions + lockout counters) ---------
const sessions = new Map(); // token -> expiry ts
const attempts = new Map(); // ip -> { count, locked } (locked until server restart)

let sites = [];
try {
  const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  if (Array.isArray(raw)) sites = raw.filter((s) => s && s.id && s.url);
} catch { /* first run - empty list */ }
for (const s of sites) {
  s.pinging = false;
  if (s.status === 'checking') s.status = 'unknown';
  s.nextPing = null; // ping everything right after (re)start
  // Backfill name/interval for sites saved before those fields existed.
  if (typeof s.name !== 'string' || !s.name.trim()) {
    try { s.name = new URL(s.url).host; } catch { s.name = s.url; }
  }
  s.name = s.name.trim().slice(0, 80);
  s.intervalMinutes = clampInt(s.intervalMinutes, 1, 60, PING_INTERVAL_MINUTES);
}

function saveSites() {
  try {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(sites.map(({ pinging, ...rest }) => rest), null, 2));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) { console.error('Failed to save sites.json:', e.message); }
}

function publicSite(s) {
  return {
    id: s.id, url: s.url, name: s.name || s.url, status: s.status, statusCode: s.statusCode,
    responseMs: s.responseMs, error: s.error || null,
    intervalMinutes: clampInt(s.intervalMinutes, 1, 60, PING_INTERVAL_MINUTES),
    lastPing: s.lastPing || null, nextPing: s.nextPing || null,
    createdAt: s.createdAt || null,
  };
}

// --- pinging -----------------------------------------------------------------
function normalizeUrl(input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('Enter a website URL.');
  let raw = input.trim();
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
  const u = new URL(raw); // throws on invalid URL
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http/https URLs are allowed.');
  return u.toString();
}

async function pingSite(site) {
  if (site.pinging) return site;
  site.pinging = true;
  const start = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PING_TIMEOUT_MS);
  try {
    const res = await fetch(site.url, {
      redirect: 'follow',
      signal: ctrl.signal,
      headers: { 'user-agent': 'KeepRenderAlive/1.0', accept: '*/*' },
    });
    try { await res.body?.cancel(); } catch { /* body not needed */ }
    site.status = 'up'; // any HTTP response means the site is awake
    site.statusCode = res.status;
    site.error = null;
  } catch (e) {
    site.status = 'down';
    site.statusCode = null;
    site.error = (e.name === 'AbortError' ? 'timeout' : String(e.cause?.message || e.message || e)).slice(0, 160);
  } finally {
    clearTimeout(timer);
    site.pinging = false;
    site.responseMs = Date.now() - start;
    const now = Date.now();
    site.lastPing = new Date(now).toISOString();
    site.nextPing = new Date(now + clampInt(site.intervalMinutes, 1, 60, PING_INTERVAL_MINUTES) * 60000).toISOString(); // this site's own interval
    saveSites();
  }
  return site;
}

async function pingDue() {
  const now = Date.now();
  const due = sites.filter((s) => !s.pinging && (!s.nextPing || Date.parse(s.nextPing) <= now));
  await Promise.allSettled(due.map((s) => pingSite(s)));
}
setInterval(() => { pingDue().catch(() => {}); }, 1000);

// --- auth / lockout ------------------------------------------------------------
function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}
function passwordOk(pw) {
  const a = crypto.createHash('sha256').update(String(pw ?? '')).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}
function cookieValue(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
function isAuthed(req) {
  const token = cookieValue(req, COOKIE);
  if (!token) return false;
  const exp = sessions.get(token);
  if (!exp) return false;
  if (exp <= Date.now()) { sessions.delete(token); return false; }
  return true;
}
function lockState(ip) {
  const s = attempts.get(ip);
  return s && s.locked ? s : null;
}
function recordFailed(ip) {
  const s = attempts.get(ip) || { count: 0, locked: false };
  if (!s.locked) {
    s.count += 1;
    if (s.count >= MAX_ATTEMPTS) { s.locked = true; s.count = 0; } // stays locked until server restart
  }
  attempts.set(ip, s);
  return s;
}
function lockedMessage(ip) {
  return lockState(ip) ? 'Too many wrong passwords. Login is locked until the server is restarted.' : null;
}
function sessionCookie(req, token, maxAgeSec) {
  const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
  return COOKIE + '=' + token + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=' + maxAgeSec + (secure ? '; Secure' : '');
}

// --- http helpers ---------------------------------------------------------------
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function sendHtml(res, status, html) {
  const body = Buffer.from(html);
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': body.length });
  res.end(body);
}
function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length });
  res.end(body);
}
function redirect(res, location, extraHeaders) {
  res.writeHead(302, { location, ...(extraHeaders || {}) });
  res.end();
}
function readBody(req, limit = 10240) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// --- pages -----------------------------------------------------------------------
function head(title) {
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>' + escapeHtml(title) + ' · Keep Render Alive</title>' +
    "<link rel=\"icon\" href=\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%2334d399' stroke-width='2'><polyline points='22 12 18 12 15 21 9 3 13 12 2 12'/></svg>\">" +
    '<script src="https://cdn.tailwindcss.com"></script>' +
    '<style>body{font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}::selection{background:#059669;color:#fff}</style>' +
    '</head>';
}

function loginPage(message) {
  const banner = message
    ? '<div class="mb-4 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-300" role="alert">' + escapeHtml(message) + '</div>'
    : '';
  return head('Login') +
    '<body class="min-h-screen bg-slate-950 text-slate-100 antialiased flex items-center justify-center px-4">' +
    '<main class="w-full max-w-sm">' +
      '<div class="flex flex-col items-center text-center mb-6">' +
        '<div class="rounded-2xl bg-emerald-500/10 text-emerald-400 p-3 mb-3"><svg class="w-8 h-8" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 13 12 2 12"/></svg></div>' +
        '<h1 class="text-2xl font-bold tracking-tight">Keep Render Alive</h1>' +
        '<p class="text-sm text-slate-400 mt-1">Enter the admin password to manage your sites.</p>' +
      '</div>' +
      '<form method="post" action="/login" class="rounded-2xl border border-slate-800 bg-slate-900/70 p-6 shadow-xl">' +
        banner +
        '<label class="block text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2" for="password">Admin password</label>' +
        '<input id="password" name="password" type="password" required autofocus autocomplete="current-password" ' +
          'class="w-full rounded-xl border border-slate-700 bg-slate-950 px-4 py-2.5 text-sm outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/30" placeholder="••••••••">' +
        '<button type="submit" class="mt-4 w-full rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 active:bg-emerald-700 transition">Log in</button>' +
        '<p class="mt-4 text-center text-xs text-slate-500">3 wrong passwords locks this IP until the server is restarted.</p>' +
      '</form>' +
      '<p class="mt-4 text-center text-xs text-slate-600">Password is set with ADMIN_PASSWORD in .env</p>' +
    '</main></body></html>';
}

function dashboardPage() {
  return head('Dashboard') +
    '<body class="min-h-screen bg-slate-950 text-slate-100 antialiased">' +
    '<header class="border-b border-slate-800 bg-slate-950/80 sticky top-0 backdrop-blur z-10">' +
      '<div class="mx-auto max-w-6xl px-4 sm:px-6 py-4 flex flex-wrap items-center gap-3">' +
        '<div class="flex items-center gap-3 mr-auto">' +
          '<div class="rounded-xl bg-emerald-500/10 text-emerald-400 p-2"><svg class="w-6 h-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 13 12 2 12"/></svg></div>' +
          '<div><h1 class="text-lg font-bold leading-tight tracking-tight">Keep Render Alive</h1>' +
          '<p id="intervalHint" class="text-xs text-slate-400">Pinging your sites automatically…</p></div>' +
        '</div>' +
        '<span class="rounded-full border border-slate-700 bg-slate-900 px-3 py-1 text-xs text-slate-300"><span id="countTotal" class="font-bold text-slate-100">0</span> sites</span>' +
        '<span class="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 text-xs text-emerald-300"><span id="countUp" class="font-bold">0</span> up</span>' +
        '<span class="rounded-full border border-rose-500/30 bg-rose-500/10 px-3 py-1 text-xs text-rose-300"><span id="countDown" class="font-bold">0</span> down</span>' +
        '<form method="post" action="/logout"><button type="submit" class="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-800 transition">Log out</button></form>' +
      '</div>' +
    '</header>' +
    '<main class="mx-auto max-w-6xl px-4 sm:px-6 py-6 space-y-6">' +
      '<section class="rounded-2xl border border-slate-800 bg-slate-900/70 p-4 sm:p-5">' +
        '<h2 class="text-sm font-bold">Add a website</h2>' +
        '<p class="text-xs text-slate-400 mt-1 mb-3">Give it a name, paste your Render URL, and choose how often to ping it — it gets pinged right away, then on its own schedule.</p>' +
        '<form id="addForm" class="flex flex-col lg:flex-row gap-3">' +
          '<input id="nameInput" type="text" maxlength="80" placeholder="Name (e.g. My API)" autocomplete="off" ' +
            'class="lg:w-56 shrink-0 rounded-xl border border-slate-700 bg-slate-950 px-4 py-2.5 text-sm outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/30 placeholder:text-slate-600">' +
          '<input id="urlInput" type="text" inputmode="url" required placeholder="https://your-app.onrender.com" autocomplete="off" ' +
            'class="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-4 py-2.5 text-sm outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/30 placeholder:text-slate-600">' +
          '<div class="flex items-center gap-2 shrink-0 text-xs text-slate-400"><span>Ping every</span>' +
            '<input id="intervalInput" type="number" min="1" max="60" step="1" value="' + PING_INTERVAL_MINUTES + '" aria-label="Ping interval in minutes" ' +
            'class="w-20 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-center outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/30">' +
            '<span>min</span></div>' +
          '<button id="addBtn" type="submit" class="rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 active:bg-emerald-700 transition disabled:opacity-50">Add website</button>' +
        '</form>' +
        '<p id="formError" class="hidden mt-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-sm text-rose-300" role="alert"></p>' +
      '</section>' +
      '<section>' +
        '<div id="emptyState" class="rounded-2xl border border-dashed border-slate-800 px-4 py-12 text-center">' +
          '<p class="text-sm font-semibold text-slate-300">No websites yet</p>' +
          '<p class="text-xs text-slate-500 mt-1">Add your first Render link above and it will be kept awake.</p>' +
        '</div>' +
        '<div id="sitesList" class="grid gap-4 md:grid-cols-2 xl:grid-cols-3"></div>' +
      '</section>' +
    '</main>' +
    '<script>window.PING_INTERVAL_MINUTES = ' + PING_INTERVAL_MINUTES + ';</script>' +
    '<script>' + clientJs() + '</script>' +
    '</body></html>';
}

function clientJs() {
  // Plain script (no template literals) so it embeds safely in the page above.
  return `
var sitesData = [];
var listEl = document.getElementById('sitesList');
var emptyEl = document.getElementById('emptyState');
var formError = document.getElementById('formError');

document.getElementById('intervalHint').textContent =
  'New sites ping every ' + window.PING_INTERVAL_MINUTES + ' minutes by default — set your own per site';

function el(tag, cls, text) {
  var e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function fmtAbs(iso) {
  if (!iso) return '—';
  var d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' +
    d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
}
function agoText(iso) {
  if (!iso) return 'never';
  var s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return s + 's ago';
  var m = Math.floor(s / 60);
  if (m < 60) return m + 'm ago';
  return Math.floor(m / 60) + 'h ago';
}
function countdownText(iso) {
  if (!iso) return 'due now';
  var s = Math.floor((Date.parse(iso) - Date.now()) / 1000);
  if (s <= 0) return 'due now';
  var m = Math.floor(s / 60);
  return m > 0 ? (m + 'm ' + (s % 60) + 's') : (s + 's');
}
function statusPill(status) {
  var styles = {
    up: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
    down: 'border-rose-500/30 bg-rose-500/10 text-rose-300',
    checking: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
    unknown: 'border-amber-500/30 bg-amber-500/10 text-amber-300'
  };
  var labels = { up: '● Up', down: '● Down', checking: '● Checking…', unknown: '● Unknown' };
  return el('span', 'rounded-full border px-2.5 py-1 text-xs font-semibold shrink-0 ' + (styles[status] || styles.unknown), labels[status] || labels.unknown);
}
function stat(label, value, sub, kind, iso) {
  var box = el('div', 'rounded-lg bg-slate-950/60 border border-slate-800 px-3 py-2 min-w-0');
  box.appendChild(el('p', 'text-[10px] font-semibold uppercase tracking-wider text-slate-500', label));
  box.appendChild(el('p', 'mt-0.5 text-sm font-semibold truncate', value));
  var subEl = el('p', 'text-xs text-slate-500 truncate', sub);
  if (kind) { subEl.setAttribute('data-pingtime', kind); subEl.setAttribute('data-iso', iso || ''); }
  box.appendChild(subEl);
  return box;
}
function render() {
  document.getElementById('countTotal').textContent = sitesData.length;
  document.getElementById('countUp').textContent = sitesData.filter(function (s) { return s.status === 'up'; }).length;
  document.getElementById('countDown').textContent = sitesData.filter(function (s) { return s.status === 'down'; }).length;
  emptyEl.classList.toggle('hidden', sitesData.length > 0);
  listEl.innerHTML = '';
  sitesData.forEach(function (site) {
    var title = site.name;
    try { if (!title) title = new URL(site.url).host; } catch (e) {}
    if (!title) title = site.url;
    var card = el('article', 'rounded-2xl border border-slate-800 bg-slate-900/70 p-4 flex flex-col gap-3');
    var top = el('div', 'flex items-start justify-between gap-3');
    var heading = el('h3', 'font-bold truncate', title);
    heading.title = title;
    top.appendChild(heading);
    top.appendChild(statusPill(site.status));
    card.appendChild(top);
    var link = el('a', 'text-sm text-emerald-400 hover:text-emerald-300 hover:underline truncate block', site.url);
    link.href = site.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
    card.appendChild(link);
    if (site.error) card.appendChild(el('p', 'text-xs text-rose-400 truncate', site.error));
    var grid = el('div', 'grid grid-cols-2 gap-2');
    grid.appendChild(stat('HTTP', site.statusCode != null ? String(site.statusCode) : '—', site.responseMs != null ? site.responseMs + ' ms' : 'no response'));
    grid.appendChild(stat('Interval', 'every ' + (site.intervalMinutes || window.PING_INTERVAL_MINUTES) + ' min', 'between pings'));
    grid.appendChild(stat('Last ping', fmtAbs(site.lastPing), agoText(site.lastPing), 'last', site.lastPing));
    grid.appendChild(stat('Next ping', fmtAbs(site.nextPing), countdownText(site.nextPing), 'next', site.nextPing));
    card.appendChild(grid);
    var actions = el('div', 'mt-auto flex gap-2 pt-1');
    var pingBtn = el('button', 'flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-semibold hover:bg-slate-800 transition disabled:opacity-50', 'Ping now');
    pingBtn.type = 'button'; pingBtn.setAttribute('data-action', 'ping'); pingBtn.setAttribute('data-id', site.id);
    var delBtn = el('button', 'rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs font-semibold text-rose-300 hover:bg-rose-500/20 transition', 'Delete');
    delBtn.type = 'button'; delBtn.setAttribute('data-action', 'delete'); delBtn.setAttribute('data-id', site.id);
    actions.appendChild(pingBtn); actions.appendChild(delBtn);
    card.appendChild(actions);
    listEl.appendChild(card);
  });
}
function updateTimes() {
  document.querySelectorAll('[data-pingtime]').forEach(function (node) {
    var iso = node.getAttribute('data-iso');
    node.textContent = node.getAttribute('data-pingtime') === 'last' ? agoText(iso || null) : countdownText(iso || null);
  });
}
function poll() {
  fetch('/api/status').then(function (r) {
    if (r.status === 401) { window.location.href = '/login'; return null; }
    return r.json();
  }).then(function (data) {
    if (!data) return;
    sitesData = data.sites || [];
    render();
  }).catch(function () {});
}
listEl.addEventListener('click', function (ev) {
  var btn = ev.target.closest ? ev.target.closest('button[data-action]') : null;
  if (!btn || btn.disabled) return;
  var id = btn.getAttribute('data-id');
  var action = btn.getAttribute('data-action');
  if (action === 'delete') {
    var site = sitesData.find(function (s) { return s.id === id; });
    if (!window.confirm('Delete ' + (site ? (site.name || site.url) : 'this site') + '?')) return;
    btn.disabled = true;
    fetch('/api/sites/' + encodeURIComponent(id), { method: 'DELETE' }).then(poll).catch(function () { btn.disabled = false; });
  } else if (action === 'ping') {
    btn.disabled = true; btn.textContent = 'Pinging…';
    fetch('/api/sites/' + encodeURIComponent(id) + '/ping', { method: 'POST' }).then(poll).catch(function () { btn.disabled = false; });
  }
});
document.getElementById('addForm').addEventListener('submit', function (ev) {
  ev.preventDefault();
  var input = document.getElementById('urlInput');
  var nameInput = document.getElementById('nameInput');
  var intervalInput = document.getElementById('intervalInput');
  var btn = document.getElementById('addBtn');
  formError.classList.add('hidden');
  btn.disabled = true;
  fetch('/api/sites', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: input.value, name: nameInput.value, intervalMinutes: intervalInput.value })
  }).then(function (r) {
    return r.json().then(function (data) { return { ok: r.ok, data: data }; });
  }).then(function (res) {
    btn.disabled = false;
    if (!res.ok) {
      formError.textContent = (res.data && res.data.error) || 'Could not add that site.';
      formError.classList.remove('hidden');
      return;
    }
    input.value = '';
    nameInput.value = '';
    intervalInput.value = window.PING_INTERVAL_MINUTES;
    poll();
  }).catch(function () {
    btn.disabled = false;
    formError.textContent = 'Network error - please try again.';
    formError.classList.remove('hidden');
  });
});
poll();
setInterval(poll, 5000);
setInterval(updateTimes, 1000);
`;
}

// --- server ------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const pathName = url.pathname;
    const method = req.method || 'GET';

    if (method === 'GET' && (pathName === '/' || pathName === '/login')) {
      if (isAuthed(req)) {
        if (pathName === '/login') return redirect(res, '/');
        return sendHtml(res, 200, dashboardPage());
      }
      return sendHtml(res, 200, loginPage(null));
    }

    if (method === 'POST' && pathName === '/login') {
      const ip = clientIp(req);
      const locked = lockedMessage(ip);
      if (locked) return sendHtml(res, 429, loginPage(locked));
      const body = await readBody(req);
      const pw = new URLSearchParams(body).get('password') || '';
      if (passwordOk(pw)) {
        attempts.delete(ip);
        const token = crypto.randomBytes(32).toString('hex');
        sessions.set(token, Date.now() + SESSION_TTL_MS);
        return redirect(res, '/', { 'set-cookie': sessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)) });
      }
      const state = recordFailed(ip);
      if (state.locked) return sendHtml(res, 429, loginPage(lockedMessage(ip)));
      const left = MAX_ATTEMPTS - state.count;
      return sendHtml(res, 401, loginPage('Incorrect password. ' + left + ' attempt(s) left before lockout.'));
    }

    if (method === 'POST' && pathName === '/logout') {
      const token = cookieValue(req, COOKIE);
      if (token) sessions.delete(token);
      return redirect(res, '/login', { 'set-cookie': sessionCookie(req, '', 0) });
    }

    // Everything under /api needs a logged-in session.
    if (pathName.startsWith('/api/')) {
      if (!isAuthed(req)) return sendJson(res, 401, { error: 'unauthorized' });

      if (method === 'GET' && pathName === '/api/status') {
        return sendJson(res, 200, {
          intervalMinutes: PING_INTERVAL_MINUTES,
          now: new Date().toISOString(),
          sites: sites.map(publicSite),
        });
      }

      if (method === 'POST' && pathName === '/api/sites') {
        let parsed;
        try { parsed = JSON.parse(await readBody(req) || '{}'); }
        catch { return sendJson(res, 400, { error: 'Invalid JSON body.' }); }
        let normalized;
        try { normalized = normalizeUrl(parsed.url); }
        catch (e) { return sendJson(res, 400, { error: e.message }); }
        if (sites.some((s) => s.url === normalized)) return sendJson(res, 409, { error: 'That website is already being pinged.' });
        let intervalMinutes = PING_INTERVAL_MINUTES; // per-site interval, from the add form
        if (parsed.intervalMinutes !== undefined && parsed.intervalMinutes !== null && String(parsed.intervalMinutes).trim() !== '') {
          const n = Number(parsed.intervalMinutes);
          if (!Number.isInteger(n) || n < 1 || n > 60) return sendJson(res, 400, { error: 'Ping interval must be a whole number between 1 and 60 minutes.' });
          intervalMinutes = n;
        }
        const cleanName = typeof parsed.name === 'string' ? parsed.name.trim().slice(0, 80) : '';
        const site = {
          id: crypto.randomUUID(), url: normalized, name: cleanName || new URL(normalized).host, intervalMinutes, status: 'checking',
          statusCode: null, responseMs: null, error: null,
          lastPing: null, nextPing: null, createdAt: new Date().toISOString(), pinging: false,
        };
        sites.push(site);
        await pingSite(site); // first ping right away so last/next ping show immediately
        return sendJson(res, 201, publicSite(site));
      }

      const pingMatch = pathName.match(/^\/api\/sites\/([^/]+)\/ping$/);
      if (method === 'POST' && pingMatch) {
        const site = sites.find((s) => s.id === decodeURIComponent(pingMatch[1]));
        if (!site) return sendJson(res, 404, { error: 'Website not found.' });
        await pingSite(site);
        return sendJson(res, 200, publicSite(site));
      }

      const siteMatch = pathName.match(/^\/api\/sites\/([^/]+)$/);
      if (method === 'DELETE' && siteMatch) {
        const id = decodeURIComponent(siteMatch[1]);
        const before = sites.length;
        sites = sites.filter((s) => s.id !== id);
        if (sites.length === before) return sendJson(res, 404, { error: 'Website not found.' });
        saveSites();
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { error: 'Not found.' });
    }

    return sendHtml(res, 404, '<!doctype html><title>404</title><body style="font-family:sans-serif;background:#020617;color:#e2e8f0;padding:2rem">404 — Not found. <a style="color:#34d399" href="/">Go to dashboard</a></body>');
  } catch (e) {
    if (e.status) return sendJson(res, e.status, { error: e.message });
    console.error(e);
    return sendJson(res, 500, { error: 'Internal server error.' });
  }
});

server.listen(PORT, HOST, () => {
  console.log('Keep Render Alive listening on ' + (HOST === '0.0.0.0' ? 'port ' + PORT + ' (all interfaces - open your panel address with this port in the browser)' : 'http://' + HOST + ':' + PORT));
  console.log('Default ping interval: ' + PING_INTERVAL_MINUTES + ' minute(s) | Sites loaded: ' + sites.length);
  pingDue().catch(() => {});
});
