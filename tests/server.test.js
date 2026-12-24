#!/usr/bin/env node
'use strict';
// Real HTTP integration test for app/server/server.js using a fake luna-send on PATH.
// Usage: node tests/server.test.js
const assert = require('assert');
const fs = require('fs');
const fsp = fs.promises;
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { makeIpk, sha256, makeTempDir, removeDir, waitFor } = require('./helpers.js');

const SERVER_JS = path.resolve(__dirname, '..', 'app', 'server', 'server.js');
let checks = 0;
function ok(cond, msg) { assert.ok(cond, msg); checks++; }
function eq(actual, expected, msg) { assert.deepStrictEqual(actual, expected, msg); checks++; }

function makeFakeLuna(dir) {
  const script = path.join(dir, 'fake-luna-send.js');
  const wrapper = path.join(dir, 'luna-send');
  fs.writeFileSync(script, `#!/usr/bin/env node
'use strict';
const fs = require('fs');
const mode = process.env.FAKE_LUNA_MODE || 'success';
if (process.env.FAKE_LUNA_LOG) {
  fs.appendFileSync(process.env.FAKE_LUNA_LOG, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + '\\n');
}
if (process.env.FAKE_LUNA_PIDFILE) fs.writeFileSync(process.env.FAKE_LUNA_PIDFILE, String(process.pid));
function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let stopping = false;
process.on('SIGTERM', () => { stopping = true; process.exit(0); });
(async () => {
  emit({ subscribed: true, returnValue: true });
  if (mode === 'success') {
    await wait(30);
    emit({ statusValue: 35, details: { state: 'ipk parsing', packageId: '' } });
    await wait(30);
    emit({ statusValue: 17, details: { state: 'installing : installing', packageId: 'com.example.demo' } });
    await wait(30);
    emit({ statusValue: 30, details: { state: 'installed', packageId: 'com.example.demo' } });
    emit({ returnValue: false, errorCode: -1, errorText: 'install has been disconnected.' });
    await wait(5000);
    process.exit(0);
  } else if (mode === 'legacy') {
    await wait(20);
    emit({ statusValue: 30, details: { state: 'install_success', packageId: 'org.example.legacy' } });
    await wait(5000);
    process.exit(0);
  } else if (mode === 'fail') {
    await wait(20);
    emit({ returnValue: false, errorCode: -101, errorText: 'Invalid package' });
    process.exit(0);
  } else if (mode === 'detailfail') {
    await wait(20);
    emit({ statusValue: 24, details: { state: 'FAILED', errorCode: -5, reason: 'FAILED_IPKG_INSTALL' } });
    process.exit(0);
  } else if (mode === 'disconnect') {
    await wait(20);
    emit({ returnValue: false, errorCode: -1, errorText: 'install has been disconnected.' });
    process.exit(0);
  } else if (mode === 'closeearly') {
    emit({ statusValue: 11, details: { state: 'installing', packageId: '' } });
    process.stderr.write('luna-send: connection lost\\n');
    process.exit(3);
  } else if (mode === 'hang') {
    emit({ statusValue: 11, details: { state: 'installing', packageId: '' } });
    await wait(60000);
    process.exit(0);
  } else {
    process.exit(9);
  }
})();
`, { mode: 0o644 });
  fs.writeFileSync(wrapper, '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(script) + ' "$@"\n', { mode: 0o755 });
  return wrapper;
}

function rawRequest(port, opts) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: opts.method || 'GET',
      path: opts.path || '/',
      headers: Object.assign({ Connection: 'close' }, opts.headers || {}),
      agent: false
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    if (opts.body !== undefined && opts.body !== null) req.write(opts.body);
    req.end();
  });
}

async function waitForState(server, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 8000);
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) {
      throw new Error('server exited early: ' + server.child.exitCode + '\n' + server.output());
    }
    try {
      const raw = await fsp.readFile(server.statePath, 'utf8');
      const state = JSON.parse(raw);
      if (state && state.pid === server.child.pid && state.port > 0) return state;
    } catch (err) { /* not written yet */ }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('server did not write state in time\n' + server.output());
}

async function startServer(opts) {
  const tmpDir = opts.tmpDir;
  const statePath = path.join(opts.dir, 'state-' + Math.random().toString(16).slice(2) + '.json');
  const pidPath = path.join(opts.dir, 'pid-' + Math.random().toString(16).slice(2) + '.pid');
  const args = [SERVER_JS, '--port', String(opts.port === undefined ? 0 : opts.port),
    '--state', statePath, '--pid-file', pidPath, '--tmp-dir', tmpDir];
  const env = Object.assign({}, process.env, opts.env || {});
  env.PATH = opts.binDir + path.delimiter + (process.env.PATH || '');
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  const server = { child, statePath, pidPath, tmpDir, output: () => out };
  server.state = await waitForState(server);
  return server;
}

async function stopServer(server, signal) {
  if (server.child.exitCode !== null) return server.child.exitCode;
  const exited = new Promise((resolve) => server.child.once('exit', (code) => resolve(code)));
  server.child.kill(signal || 'SIGTERM');
  const timer = setTimeout(() => { try { server.child.kill('SIGKILL'); } catch (e) { /* gone */ } }, 4000);
  const code = await exited;
  clearTimeout(timer);
  return code;
}

async function getPage(port) {
  const res = await rawRequest(port, { path: '/' });
  eq(res.status, 200);
  const html = res.body.toString('utf8');
  const match = /<meta name="ipkinstaller-token" content="([0-9a-f]+)">/.exec(html);
  ok(match, 'page includes token meta tag');
  return { html, token: match[1], headers: res.headers };
}

function upload(port, token, pin, name, body, extra) {
  const headers = Object.assign({
    'X-Ipkinstaller-Token': token,
    'Content-Type': 'application/octet-stream'
  }, extra || {});
  if (pin !== null && pin !== undefined) headers['X-Ipkinstaller-Pin'] = pin;
  if (body !== undefined && body !== null) headers['Content-Length'] = body.length;
  else if (!('Content-Length' in headers)) headers['Content-Length'] = 0;
  const q = name === null ? '' : '?name=' + encodeURIComponent(name);
  return rawRequest(port, { method: 'POST', path: '/api/install' + q, headers, body });
}

async function status(port) {
  const res = await rawRequest(port, { path: '/api/status' });
  eq(res.status, 200);
  return JSON.parse(res.body.toString('utf8'));
}

async function waitForIdle(port, server, timeoutMs) {
  return waitFor(async () => {
    const st = await status(port);
    if (!st.busy && st.install && st.install.state !== 'installing') return st;
    return null;
  }, timeoutMs || 8000, 'install to finish (server log: ' + server.output() + ')');
}

async function main() {
  const dir = makeTempDir('ipkinstaller-server-');
  const binDir = path.join(dir, 'bin');
  const tmpDir = path.join(dir, 'tmp');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(binDir);
  fs.mkdirSync(tmpDir);
  fs.mkdirSync(workDir);
  makeFakeLuna(binDir);

  const ipk = makeIpk();
  const ipkHash = sha256(ipk);
  const lunaLog = path.join(workDir, 'luna.log');
  const lunaPid = path.join(workDir, 'luna.pid');

  function env(mode, extra) {
    return Object.assign({
      FAKE_LUNA_MODE: mode,
      FAKE_LUNA_LOG: lunaLog,
      FAKE_LUNA_PIDFILE: lunaPid
    }, extra || {});
  }

  let server = null;
  let server2 = null;
  try {
    // ---------- basic server + static endpoints ----------
    server = await startServer({ dir, binDir, tmpDir, port: 0, env: env('success') });
    const port = server.state.port;
    eq(server.state.running, true);
    eq(server.state.version, '1.1.1');
    eq(server.state.busy, false);
    eq(server.state.install, null);
    eq(server.state.addresses.length >= 1, true, 'non-internal IPv4 address reported on host');
    eq(server.state.maxUploadBytes, 256 * 1024 * 1024);
    eq(fs.readFileSync(server.pidPath, 'utf8').trim(), String(server.child.pid));
    const st0 = await status(port);
    eq(st0.pid, server.child.pid);
    eq(st0.port, port);
    ok(!('pin' in st0), 'HTTP status must not expose the PIN');
    const disk0 = JSON.parse(await fsp.readFile(server.statePath, 'utf8'));
    ok(/^\d{6}$/.test(disk0.pin), 'state file has six-digit PIN: ' + disk0.pin);
    eq(fs.statSync(server.statePath).mode & 0o777, 0o600, 'state file is private');
    eq(fs.statSync(server.pidPath).mode & 0o777, 0o600, 'pid file is private');

    const page = await getPage(port);
    ok(/Ipk Installer/.test(page.html), 'page title');
    ok(/default-src 'self'/.test(page.headers['content-security-policy'] || ''), 'CSP sent');
    eq(page.headers['cache-control'], 'no-store');
    ok(!page.html.includes('{{TOKEN}}'), 'token placeholder replaced');
    ok(page.html.includes('content="' + page.token + '"'), 'same token injected');
    eq(page.token.length, 32);
    const token = page.token;

    let res = await rawRequest(port, { path: '/style.css' });
    eq(res.status, 200);
    ok(/text\/css/.test(res.headers['content-type']));
    ok(/\.drop/.test(res.body.toString()));
    res = await rawRequest(port, { path: '/app.js' });
    eq(res.status, 200);
    ok(/javascript/.test(res.headers['content-type']));
    ok(/X-Ipkinstaller-Token/.test(res.body.toString()));
    res = await rawRequest(port, { path: '/favicon.ico' });
    eq(res.status, 204);
    res = await rawRequest(port, { path: '/nope' });
    eq(res.status, 404);
    res = await rawRequest(port, { path: '/index.html' });
    eq(res.status, 404);
    res = await rawRequest(port, { path: '/../server.js' });
    eq(res.status, 404);
    res = await rawRequest(port, { path: '/api/status', method: 'POST', headers: { 'Content-Length': 0 } });
    eq(res.status, 404);
    res = await rawRequest(port, { path: '/api/install', method: 'GET' });
    eq(res.status, 404);

    // ---------- request validation ----------
    let pin = disk0.pin;
    const wrongPin = pin === '000000' ? '000001' : '000000';
    res = await upload(port, '', pin, 'app.ipk', ipk);
    eq(res.status, 403);
    eq(JSON.parse(res.body).code, 'bad-token');
    res = await upload(port, 'deadbeef', pin, 'app.ipk', ipk);
    eq(res.status, 403);
    res = await upload(port, '0'.repeat(32), pin, 'app.ipk', ipk);
    eq(res.status, 403);
    // Missing, malformed or wrong PIN is rejected before the body is accepted.
    res = await upload(port, token, null, 'app.ipk', ipk);
    eq(res.status, 403);
    eq(JSON.parse(res.body).code, 'bad-pin');
    res = await upload(port, token, '12345', 'app.ipk', ipk);
    eq(res.status, 403);
    eq(JSON.parse(res.body).code, 'bad-pin');
    res = await upload(port, token, wrongPin, 'app.ipk', ipk);
    eq(res.status, 403);
    let errBody = JSON.parse(res.body);
    eq(errBody.code, 'bad-pin');
    ok(/Incorrect PIN/.test(errBody.error), 'wrong PIN message: ' + errBody.error);
    eq((await status(port)).busy, false);
    eq(fs.readdirSync(tmpDir).filter((n) => n.indexOf('ipkinstaller-upload-') === 0).length, 0);

    res = await upload(port, token, pin, null, ipk);
    eq(res.status, 400);
    res = await upload(port, token, pin, 'app.zip', ipk);
    eq(res.status, 400);
    ok(/valid \.ipk/.test(JSON.parse(res.body).error));
    res = await upload(port, token, pin, 'app.ipk', Buffer.alloc(0));
    eq(res.status, 400);
    res = await upload(port, token, pin, 'app.ipk', Buffer.from('not an ipk at all, just text'));
    eq(res.status, 400);
    ok(/ar archive header/.test(JSON.parse(res.body).error), 'bad magic rejected during upload');
    res = await upload(port, token, pin, 'app.ipk', Buffer.from('!<arch>\nshort'));
    eq(res.status, 400);
    ok(/too small|truncated/.test(JSON.parse(res.body).error), 'small ar rejected: ' + res.body.toString());
    res = await upload(port, token, pin, 'app.ipk', makeIpk({ missing: 'data.tar.gz' }));
    eq(res.status, 400);
    ok(/missing data\.tar\.gz/.test(JSON.parse(res.body).error));
    // Declared oversized Content-Length is refused before the body arrives.
    res = await rawRequest(port, {
      method: 'POST',
      path: '/api/install?name=big.ipk',
      headers: { 'X-Ipkinstaller-Token': token, 'X-Ipkinstaller-Pin': pin, 'Content-Length': String(300 * 1024 * 1024) }
    });
    eq(res.status, 413);
    ok(/too large/.test(JSON.parse(res.body).error));
    ok(/close/i.test(res.headers.connection || ''));
    // Nothing above should have marked the server busy or left temp files behind.
    eq((await status(port)).busy, false);
    eq(fs.readdirSync(tmpDir).filter((n) => n.indexOf('ipkinstaller-upload-') === 0).length, 0);

    // ---------- a successful upload and install ----------
    res = await upload(port, token, pin, '  My App.IPK  ', ipk);
    // sanitizeFilename trims the surrounding spaces and keeps the original .IPK extension.
    eq(res.status, 202, res.body.toString());
    let body = JSON.parse(res.body.toString());
    eq(body.ok, true);
    eq(body.install.filename, 'My App.IPK');
    eq(body.install.size, ipk.length);
    eq(body.install.sha256, ipkHash);
    eq(body.install.state, 'installing');
    const finalState = await waitForIdle(port, server);
    eq(finalState.busy, false);
    eq(finalState.install.state, 'success');
    eq(finalState.install.packageId, 'com.example.demo');
    eq(finalState.install.statusValue, 30);
    eq(finalState.install.stateText, 'installed');
    eq(finalState.install.filename, 'My App.IPK');
    eq(finalState.install.sha256, ipkHash);
    ok(finalState.install.finishedAt >= finalState.install.startedAt, 'timestamps');
    // State file matches the API (same final snapshot, possibly an extra write pending; wait for it).
    await waitFor(async () => {
      const disk = JSON.parse(await fsp.readFile(server.statePath, 'utf8'));
      return disk.install && disk.install.state === 'success' && disk.busy === false;
    }, 2000, 'state file final snapshot');
    // Temp upload was removed after install finished.
    await waitFor(() => fs.readdirSync(tmpDir).filter((n) => n.indexOf('ipkinstaller-upload-') === 0).length === 0, 2000, 'upload cleanup');
    // luna-send was called correctly.
    const calls = fs.readFileSync(lunaLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    eq(calls.length, 1);
    eq(calls[0].args.length, 3);
    eq(calls[0].args[0], '-i');
    eq(calls[0].args[1], 'luna://com.webos.appInstallService/dev/install');
    const payload = JSON.parse(calls[0].args[2]);
    eq(payload.id, 'com.ares.defaultName');
    eq(payload.subscribe, true);
    ok(payload.ipkUrl.indexOf(tmpDir + path.sep) === 0, 'install path lives in configured tmp dir');
    ok(/ipkinstaller-upload-\d+-\d+-[0-9a-f]{8}\.ipk$/.test(payload.ipkUrl), 'temp upload path format: ' + payload.ipkUrl);
    // The fake installer was killed or exited; no leftover upload.
    if (fs.existsSync(lunaPid)) {
      const fakePid = Number(fs.readFileSync(lunaPid, 'utf8'));
      await waitFor(() => {
        try { process.kill(fakePid, 0); return false; } catch (err) { return true; }
      }, 2000, 'fake luna-send to exit').catch(() => {});
      let alive = true;
      try { process.kill(fakePid, 0); } catch (err) { alive = false; }
      ok(!alive, 'fake luna-send is not left running');
    }

    // ---------- PIN refresh invalidates the old PIN without restarting the server ----------
    const oldPin = pin;
    process.kill(server.child.pid, 'SIGHUP');
    const newPin = await waitFor(async () => {
      const disk = JSON.parse(await fsp.readFile(server.statePath, 'utf8'));
      return disk.pin && disk.pin !== oldPin ? disk.pin : null;
    }, 3000, 'state file PIN rotation');
    ok(/^\d{6}$/.test(newPin), 'rotated PIN is six digits');
    const rotatedStatus = await status(port);
    ok(!('pin' in rotatedStatus), 'rotated PIN is not exposed over HTTP');
    eq(rotatedStatus.pid, server.child.pid);
    eq(rotatedStatus.port, port);
    res = await upload(port, token, oldPin, 'old-pin.ipk', ipk);
    eq(res.status, 403);
    eq(JSON.parse(res.body).code, 'bad-pin');
    eq((await status(port)).busy, false);
    pin = newPin;

    // ---------- a second upload works after the first finished ----------
    fs.writeFileSync(lunaLog, '');
    res = await upload(port, token, pin, 'second.ipk', makeIpk());
    eq(res.status, 202);
    const second = await waitForIdle(port, server);
    eq(second.install.filename, 'second.ipk');
    eq(second.install.state, 'success');
    eq(fs.readFileSync(lunaLog, 'utf8').trim().split('\n').length, 1);

    // ---------- failed installs ----------
    const failModes = [
      ['fail', /Invalid package/],
      ['detailfail', /FAILED_IPKG_INSTALL \(error -5\)/],
      ['disconnect', /disconnected/],
      ['closeearly', /exit 3.*connection lost/s]
    ];
    for (const [mode, pattern] of failModes) {
      await stopServer(server);
      server = await startServer({ dir, binDir, tmpDir, port: 0, env: env(mode) });
      const p = server.state.port;
      const page2 = await getPage(p);
      res = await upload(p, page2.token, server.state.pin, mode + '.ipk', ipk);
      eq(res.status, 202, mode);
      const done = await waitForIdle(p, server);
      eq(done.install.state, 'error', mode + ' -> ' + JSON.stringify(done.install));
      ok(pattern.test(done.install.message), mode + ' message was: ' + done.install.message);
      eq(fs.readdirSync(tmpDir).filter((n) => n.indexOf('ipkinstaller-upload-') === 0).length, 0, mode + ' cleanup');
    }

    // legacy install_success state is still accepted
    await stopServer(server);
    server = await startServer({ dir, binDir, tmpDir, port: 0, env: env('legacy') });
    let p = server.state.port;
    const legacyPage = await getPage(p);
    res = await upload(p, legacyPage.token, server.state.pin, 'legacy.ipk', ipk);
    eq(res.status, 202);
    let done = await waitForIdle(p, server);
    eq(done.install.state, 'success');
    eq(done.install.packageId, 'org.example.legacy');
    eq(done.install.stateText, 'install_success');

    // ---------- in-flight upload: second upload gets 409; abort cleans up ----------
    await stopServer(server);
    server = await startServer({ dir, binDir, tmpDir, port: 0, env: env('success') });
    p = server.state.port;
    const token2 = (await getPage(p)).token;
    const pin2 = server.state.pin;

    const partial = http.request({
      host: '127.0.0.1', port: p, method: 'POST',
      path: '/api/install?name=slow.ipk',
      headers: {
        'X-Ipkinstaller-Token': token2,
        'X-Ipkinstaller-Pin': pin2,
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(ipk.length)
      },
      agent: false
    });
    partial.on('error', () => {});
    partial.write(ipk.slice(0, 40));
    await waitFor(async () => (await status(p)).busy === true, 2000, 'busy during slow upload');
    const busyStatus = await status(p);
    eq(busyStatus.install, null);
    res = await upload(p, token2, pin2, 'blocked.ipk', ipk);
    eq(res.status, 409);
    ok(/in progress/.test(JSON.parse(res.body).error));
    // Abort the slow upload; server should release busy and remove the partial file.
    partial.destroy();
    await waitFor(async () => (await status(p)).busy === false, 3000, 'busy cleared after abort');
    await waitFor(() => fs.readdirSync(tmpDir).filter((n) => n.indexOf('ipkinstaller-upload-') === 0).length === 0, 2000, 'partial upload removed');
    // Normal upload still works afterwards.
    res = await upload(p, token2, pin2, 'after-abort.ipk', ipk);
    eq(res.status, 202);
    done = await waitForIdle(p, server);
    eq(done.install.state, 'success');

    // ---------- 409 while an install is already running ----------
    await stopServer(server);
    server = await startServer({ dir, binDir, tmpDir, port: 0, env: env('hang') });
    p = server.state.port;
    const token3 = (await getPage(p)).token;
    const pin3 = server.state.pin;
    if (fs.existsSync(lunaPid)) fs.unlinkSync(lunaPid);
    res = await upload(p, token3, pin3, 'hang.ipk', ipk);
    eq(res.status, 202);
    await waitFor(async () => {
      const st = await status(p);
      return st.install && st.install.statusValue === 11;
    }, 3000, 'hang progress reported');
    const hangStatus = await status(p);
    eq(hangStatus.install.state, 'installing');
    eq(hangStatus.install.statusValue, 11);
    eq(hangStatus.install.message, 'installing');
    ok(hangStatus.busy, 'busy while installing');
    res = await upload(p, token3, pin3, 'second-while-installing.ipk', ipk);
    eq(res.status, 409);
    const fakePid = Number(fs.readFileSync(lunaPid, 'utf8'));
    ok(fakePid > 0, 'fake luna pid captured');
    // Server shutdown kills the installer child and removes state/pid; temp upload is cleaned on next start.
    const code = await stopServer(server);
    eq(code, 0);
    ok(!fs.existsSync(server.statePath), 'state removed on shutdown');
    ok(!fs.existsSync(server.pidPath), 'pid removed on shutdown');
    let fakeAlive = true;
    await waitFor(() => {
      try { process.kill(fakePid, 0); return false; } catch (err) { fakeAlive = false; return true; }
    }, 2000, 'fake installer terminated with server').catch(() => {});
    ok(!fakeAlive, 'fake installer killed when server stops');
    server = null;

    // Stale upload from the interrupted install is removed by the next launch.
    const stale = fs.readdirSync(tmpDir).filter((n) => n.indexOf('ipkinstaller-upload-') === 0);
    eq(stale.length, 1, 'interrupted install leaves one temp file for startup cleanup');
    fs.writeFileSync(path.join(tmpDir, 'unrelated.ipk'), 'keep me');
    server = await startServer({ dir, binDir, tmpDir, port: 0, env: env('success') });
    eq(fs.readdirSync(tmpDir).filter((n) => n.indexOf('ipkinstaller-upload-') === 0).length, 0, 'stale upload cleaned on start');
    ok(fs.existsSync(path.join(tmpDir, 'unrelated.ipk')), 'cleanup leaves unrelated files alone');
    fs.unlinkSync(path.join(tmpDir, 'unrelated.ipk'));

    // ---------- wrong PIN lockout ----------
    const ratePort = server.state.port;
    const ratePage = await getPage(ratePort);
    const ratePin = server.state.pin;
    const wrongRatePin = ratePin === '000000' ? '000001' : '000000';
    for (let attempt = 1; attempt <= 9; attempt++) {
      res = await upload(ratePort, ratePage.token, wrongRatePin, 'x.ipk', null);
      eq(res.status, 403, 'wrong PIN attempt ' + attempt);
      eq(JSON.parse(res.body).code, 'bad-pin');
    }
    res = await upload(ratePort, ratePage.token, wrongRatePin, 'x.ipk', null);
    eq(res.status, 429, '10th wrong PIN locks out');
    eq(JSON.parse(res.body).code, 'pin-locked');
    ok(/^60$/.test(res.headers['retry-after'] || ''), 'Retry-After header sent');
    res = await upload(ratePort, ratePage.token, ratePin, 'x.ipk', null);
    eq(res.status, 429, 'correct PIN also rejected during lockout');
    eq(fs.readdirSync(tmpDir).filter((n) => n.indexOf('ipkinstaller-upload-') === 0).length, 0, 'rejected uploads leave no temp file');

    // ---------- port fallback ----------
    const firstPort = server.state.port;
    server2 = await startServer({ dir, binDir, tmpDir, port: firstPort, env: env('success') });
    eq(server2.state.port, firstPort + 1, 'second server fell back to the next port');
    eq((await status(firstPort)).port, firstPort);
    eq((await status(firstPort + 1)).port, firstPort + 1);
    await stopServer(server2);
    server2 = null;

    // ---------- static port that fails (missing luna handled, invalid args) ----------
    // Server without --port uses 8080 by default; covered by default arg parsing in lib/backend tests.
    await stopServer(server);
    server = null;

    console.log('server.test.js: OK (' + checks + ' checks)');
  } finally {
    if (server) await stopServer(server, 'SIGKILL');
    if (server2) await stopServer(server2, 'SIGKILL');
    removeDir(dir);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
