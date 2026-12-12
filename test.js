'use strict';
/* Self-check: boots the real server, exercises login/lockout/add/ping/delete. Run: npm test */
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const PASS = 'testpass123';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function waitReady(base, child) {
  for (let i = 0; i < 50; i++) {
    if (child.exitCode !== null) throw new Error('server exited early');
    try {
      const r = await fetch(base + '/login');
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

async function startServer(port) {
  const env = { ...process.env, PORT: String(port), ADMIN_PASSWORD: PASS, PING_INTERVAL_MINUTES: '5' };
  delete env.SERVER_PORT;
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  try { await waitReady('http://127.0.0.1:' + port, child); }
  catch (e) { throw new Error('start failed: ' + e.message + '\n' + logs); }
  return child;
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((r) => child.once('exit', r)),
    new Promise((r) => setTimeout(() => { child.kill('SIGKILL'); r(); }, 3000)),
  ]);
}

function login(base, password) {
  return fetch(base + '/login', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password }).toString(),
  });
}

async function main() {
  const dataFile = path.join(ROOT, 'sites.json');
  const backup = fs.existsSync(dataFile) ? fs.readFileSync(dataFile, 'utf8') : null;

  const target = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const targetUrl = 'http://127.0.0.1:' + target.address().port + '/';

  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let server = await startServer(port);
  try {
    // Unauthenticated API access is rejected.
    let r = await fetch(base + '/api/status');
    assert.equal(r.status, 401, 'unauthenticated /api/status must be 401');
    console.log('ok - unauthenticated API returns 401');

    // 3 wrong passwords lock the IP until restart - even the correct password is then refused.
    for (let i = 0; i < 3; i++) await login(base, 'wrong-' + i);
    r = await login(base, PASS);
    assert.equal(r.status, 429, 'correct password must be refused while locked, got ' + r.status);
    assert.match(await r.text(), /locked until the server is restarted/i);
    console.log('ok - 3 wrong passwords lock the IP until server restart (429)');

    // Restart clears the lock (in-memory) and forces a fresh login.
    await stopServer(server);
    server = await startServer(port);
    r = await login(base, PASS);
    assert.equal(r.status, 302, 'login after restart must succeed, got ' + r.status);
    const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
    assert.match(cookie, /^kra_session=/);
    console.log('ok - restart clears lockout, correct login sets session cookie');

    // Dashboard renders.
    r = await fetch(base + '/', { headers: { cookie } });
    const html = await r.text();
    assert.match(html, /Add a website/);
    assert.match(html, /Last ping/);
    console.log('ok - dashboard page renders');

    // Add a site with a name + custom interval: pinged immediately, fields stored.
    r = await fetch(base + '/api/sites', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ url: targetUrl, name: 'Test Site', intervalMinutes: 10 }),
    });
    assert.equal(r.status, 201, 'add site must return 201, got ' + r.status);
    const site = await r.json();
    assert.equal(site.status, 'up');
    assert.equal(site.statusCode, 200);
    assert.equal(site.name, 'Test Site');
    assert.equal(site.intervalMinutes, 10);
    assert.ok(site.lastPing && site.nextPing, 'lastPing/nextPing must be set');
    assert.ok(Date.parse(site.nextPing) > Date.parse(site.lastPing), 'nextPing must be after lastPing');
    const gapMin = (Date.parse(site.nextPing) - Date.parse(site.lastPing)) / 60000;
    assert.ok(gapMin > 9 && gapMin < 11, 'next ping must be ~10 min after last ping (per-site interval), got ' + gapMin);
    console.log('ok - add website with name + custom interval pings immediately');

    // Duplicate, invalid URL and invalid interval are rejected; name/interval default sensibly.
    r = await fetch(base + '/api/sites', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ url: targetUrl }),
    });
    assert.equal(r.status, 409, 'duplicate must be 409, got ' + r.status);
    r = await fetch(base + '/api/sites', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://' }),
    });
    assert.equal(r.status, 400, 'invalid URL must be 400, got ' + r.status);
    r = await fetch(base + '/api/sites', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ url: targetUrl.replace(/\/$/, '') + '/interval-test', intervalMinutes: 0 }),
    });
    assert.equal(r.status, 400, 'invalid interval must be 400, got ' + r.status);
    r = await fetch(base + '/api/sites', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ url: targetUrl.replace(/\/$/, '') + '/defaults' }),
    });
    assert.equal(r.status, 201, 'add with defaults must return 201, got ' + r.status);
    const defaulted = await r.json();
    assert.equal(defaulted.name, new URL(targetUrl).host, 'name must default to the host');
    assert.equal(defaulted.intervalMinutes, 5, 'interval must default to 5');
    r = await fetch(base + '/api/sites/' + defaulted.id, { method: 'DELETE', headers: { cookie } });
    assert.equal(r.status, 200);
    console.log('ok - duplicate (409), invalid URL/interval (400) rejected, defaults work');

    // Status list + manual ping + delete.
    r = await fetch(base + '/api/status', { headers: { cookie } });
    const status = await r.json();
    assert.equal(status.sites.length, 1);
    assert.equal(status.sites[0].id, site.id);
    r = await fetch(base + '/api/sites/' + site.id + '/ping', { method: 'POST', headers: { cookie } });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).status, 'up');
    r = await fetch(base + '/api/sites/' + site.id, { method: 'DELETE', headers: { cookie } });
    assert.equal(r.status, 200);
    r = await fetch(base + '/api/status', { headers: { cookie } });
    assert.equal((await r.json()).sites.length, 0);
    console.log('ok - status list, ping-now and delete work');

    console.log('\nAll checks passed.');
  } finally {
    await stopServer(server);
    target.close();
    // Restore any pre-existing sites.json so the test leaves no trace.
    if (backup === null) { try { fs.unlinkSync(dataFile); } catch {} }
    else fs.writeFileSync(dataFile, backup);
    try { fs.unlinkSync(dataFile + '.tmp'); } catch {}
  }
}

main().catch((e) => { console.error('TEST FAILED:', e.message); process.exit(1); });
