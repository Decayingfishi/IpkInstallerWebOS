#!/usr/bin/env node
/* Ipk Installer local upload server. Runs on the TV (as root through Homebrew Channel exec).
 * Serves a phone/desktop upload page, validates the uploaded .ipk, then installs it with
 * luna-send / com.webos.appInstallService/dev/install. Node core modules only. */
'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const lib = require('./lib.js');

const VERSION = '1.1.1';
const INSTALL_TIMEOUT_MS = 300000;
const INSTALL_URI = 'luna://com.webos.appInstallService/dev/install';
const WEB_DIR = path.join(__dirname, 'web');
const MAX_UPLOAD = lib.MAX_UPLOAD_BYTES;
const PIN_MAX_FAILURES = 10;
const PIN_LOCKOUT_MS = 60000;

function argValue(name, fallback) {
  const index = process.argv.indexOf(name);
  return index !== -1 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
}

function parsePort(raw) {
  const port = Number(raw);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 8080;
}

const STATE_PATH = argValue('--state', '/tmp/ipkinstaller-status.json');
const PID_PATH = argValue('--pid-file', '/tmp/ipkinstaller.pid');
const TMP_DIR = argValue('--tmp-dir', '/tmp');
const REQUESTED_PORT = parsePort(argValue('--port', '8080'));
const TOKEN = crypto.randomBytes(16).toString('hex');
let currentPin = lib.generatePin();
const pinFailures = new Map();

let httpServer = null;
let listeningPort = null;
let addresses = [];
let addrTimer = null;
let shuttingDown = false;

let busy = false;
let currentInstall = null;
let nextJobId = 1;
let activeChild = null;
let statusWriteChain = Promise.resolve();

function sendJson(res, status, payload, extraHeaders) {
  if (res.headersSent) {
    try { res.end(); } catch (err) { /* socket already gone */ }
    return;
  }
  const body = Buffer.from(JSON.stringify(payload));
  const headers = Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  }, extraHeaders || {});
  res.writeHead(status, headers);
  res.end(body);
}

function publicStatus() {
  return {
    running: true,
    pid: process.pid,
    port: listeningPort,
    version: VERSION,
    addresses: addresses.slice(),
    maxUploadBytes: MAX_UPLOAD,
    busy: busy,
    install: currentInstall
  };
}

// HTTP callers never see the PIN; only the TV reads it from the state file.
function fileStatus() {
  return Object.assign(publicStatus(), { pin: currentPin });
}

// All state-file writes are serialized so the TV app never reads a half-written JSON file.
function queueStatusWrite() {
  const snapshot = JSON.stringify(fileStatus(), null, 2) + '\n';
  statusWriteChain = statusWriteChain
    .then(async () => {
      const temp = STATE_PATH + '.' + process.pid + '.tmp';
      await fsp.writeFile(temp, snapshot, { mode: 0o600 });
      await fsp.rename(temp, STATE_PATH);
    })
    .catch((err) => {
      console.error('status write failed: ' + err.message);
    });
  return statusWriteChain;
}

function updateInstall(patch) {
  if (!currentInstall) return;
  currentInstall = Object.assign({}, currentInstall, patch, { updatedAt: Date.now() });
  queueStatusWrite();
}

async function serveIndex(res) {
  const template = await fsp.readFile(path.join(WEB_DIR, 'index.html'), 'utf8');
  const body = Buffer.from(template.replace('{{TOKEN}}', TOKEN));
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
  });
  res.end(body);
}

async function serveFile(res, filePath, contentType) {
  const body = await fsp.readFile(filePath);
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function tokenIsValid(req) {
  const given = req.headers['x-ipkinstaller-token'];
  if (typeof given !== 'string' || given.length !== TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(TOKEN));
}

// Checks the TV PIN and throttles wrong guesses per client address.
function checkPin(req) {
  const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
  const now = Date.now();
  let entry = pinFailures.get(ip);
  if (entry && entry.blockedUntil) {
    if (entry.blockedUntil > now) return { ok: false, blocked: true };
    pinFailures.delete(ip);
    entry = null;
  }

  const given = req.headers['x-ipkinstaller-pin'];
  const valid = typeof given === 'string' && /^\d{6}$/.test(given) &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(currentPin));
  if (valid) {
    pinFailures.delete(ip);
    return { ok: true };
  }

  if (!entry) {
    if (pinFailures.size >= 1000) pinFailures.delete(pinFailures.keys().next().value);
    entry = { count: 0, blockedUntil: 0 };
    pinFailures.set(ip, entry);
  }
  entry.count++;
  if (entry.count >= PIN_MAX_FAILURES) {
    entry.blockedUntil = now + PIN_LOCKOUT_MS;
    return { ok: false, blocked: true };
  }
  return { ok: false, blocked: false };
}

function rotatePin() {
  currentPin = lib.generatePin(currentPin);
  pinFailures.clear();
  queueStatusWrite();
  console.log('PIN refreshed');
}

// Streams the raw request body into tmpPath. Rejects bad magic early and enforces the size cap.
function receiveUpload(req, tmpPath) {
  return new Promise((resolve) => {
    let settled = false;
    let reqEnded = false;
    let wsClosed = false;
    let pendingAfterClose = null;
    let received = 0;
    let magicBytes = 0;
    const magic = Buffer.alloc(lib.AR_MAGIC.length);
    const hash = crypto.createHash('sha256');

    const ws = fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });

    function afterWsClosed(fn) {
      if (wsClosed) fn();
      else pendingAfterClose = fn;
    }

    function fail(status, error, stopClient) {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      if (stopClient) req.pause();
      ws.destroy();
      afterWsClosed(() => {
        fs.unlink(tmpPath, () => {
          resolve({ ok: false, status, error, stopClient: !!stopClient });
        });
      });
    }

    function onData(chunk) {
      if (settled) return;
      if (magicBytes < lib.AR_MAGIC.length) {
        const take = Math.min(lib.AR_MAGIC.length - magicBytes, chunk.length);
        chunk.copy(magic, magicBytes, 0, take);
        magicBytes += take;
      }
      for (let i = 0; i < magicBytes; i++) {
        if (magic[i] !== lib.AR_MAGIC[i]) {
          fail(400, 'Not a webOS IPK (missing ar archive header).', true);
          return;
        }
      }
      received += chunk.length;
      if (received > MAX_UPLOAD) {
        fail(413, 'IPK is too large (limit ' + Math.round(MAX_UPLOAD / 1048576) + ' MB).', true);
        return;
      }
      hash.update(chunk);
      if (!ws.write(chunk)) {
        req.pause();
        ws.once('drain', () => {
          if (!settled) req.resume();
        });
      }
    }

    ws.on('close', () => {
      wsClosed = true;
      if (pendingAfterClose) {
        const fn = pendingAfterClose;
        pendingAfterClose = null;
        fn();
      }
    });

    ws.on('error', () => {
      fail(500, 'Could not save the uploaded file on the TV.', false);
    });

    ws.on('finish', () => {
      if (settled || !reqEnded) return;
      settled = true;
      resolve({ ok: true, size: received, sha256: hash.digest('hex') });
    });

    req.on('data', onData);
    req.on('end', () => {
      if (settled) return;
      reqEnded = true;
      if (received === 0) {
        fail(400, 'The uploaded file is empty.', false);
        return;
      }
      if (magicBytes < lib.AR_MAGIC.length) {
        fail(400, 'Not a webOS IPK (missing ar archive header).', false);
        return;
      }
      ws.end();
    });
    req.on('aborted', () => fail(400, 'Upload was interrupted.', false));
    req.on('error', () => fail(400, 'Upload was interrupted.', false));
    req.on('close', () => {
      if (!reqEnded && !settled) fail(400, 'Upload was interrupted.', false);
    });
  });
}

async function handleInstall(req, res, url) {
  if (!tokenIsValid(req)) {
    return sendJson(res, 403, { ok: false, code: 'bad-token', error: 'Upload token missing or invalid. Reload the page and try again.' });
  }
  const pin = checkPin(req);
  if (!pin.ok) {
    if (pin.blocked) {
      return sendJson(res, 429, { ok: false, code: 'pin-locked', error: 'Too many wrong PIN attempts. Wait a minute and try again.' }, { 'Retry-After': '60' });
    }
    return sendJson(res, 403, { ok: false, code: 'bad-pin', error: 'Incorrect PIN. Check the PIN shown on the TV.' });
  }
  const filename = lib.sanitizeFilename(url.searchParams.get('name'));
  if (!filename) {
    return sendJson(res, 400, { ok: false, error: 'Choose a valid .ipk file.' });
  }

  const lengthHeader = req.headers['content-length'];
  let declaredSize = null;
  if (lengthHeader !== undefined) {
    declaredSize = Number(lengthHeader);
    if (!Number.isFinite(declaredSize) || declaredSize <= 0) {
      return sendJson(res, 400, { ok: false, error: 'The uploaded file is empty.' });
    }
    if (declaredSize > MAX_UPLOAD) {
      return sendJson(res, 413, { ok: false, error: 'IPK is too large (limit ' + Math.round(MAX_UPLOAD / 1048576) + ' MB).' }, { Connection: 'close' });
    }
  }
  if (busy) {
    return sendJson(res, 409, { ok: false, error: 'Another upload or installation is already in progress. Wait for it to finish.' });
  }

  busy = true;
  const jobId = nextJobId++;
  const tmpPath = path.join(TMP_DIR, 'ipkinstaller-upload-' + process.pid + '-' + jobId + '-' + crypto.randomBytes(4).toString('hex') + '.ipk');
  const upload = await receiveUpload(req, tmpPath);
  if (!upload.ok) {
    busy = false;
    if (upload.stopClient) {
      res.once('finish', () => req.destroy());
      return sendJson(res, upload.status, { ok: false, error: upload.error }, { Connection: 'close' });
    }
    return sendJson(res, upload.status, { ok: false, error: upload.error });
  }

  const check = await lib.validateIpkFile(tmpPath);
  if (!check.ok) {
    await fsp.unlink(tmpPath).catch(() => {});
    busy = false;
    return sendJson(res, 400, { ok: false, error: check.error });
  }

  const now = Date.now();
  currentInstall = {
    id: jobId,
    filename: filename,
    size: upload.size,
    sha256: upload.sha256,
    state: 'installing',
    message: 'Starting installer…',
    stateText: '',
    statusValue: null,
    packageId: '',
    startedAt: now,
    updatedAt: now,
    finishedAt: null
  };
  await queueStatusWrite();
  sendJson(res, 202, { ok: true, install: currentInstall });
  runInstall(tmpPath, jobId).catch((err) => {
    console.error('install runner failed: ' + (err && err.stack ? err.stack : err));
  });
}

function runInstall(tmpPath, jobId) {
  return new Promise((resolve) => {
    let finished = false;
    let child = null;
    let stdoutBuffer = '';
    let stderr = '';
    let timer = null;

    function finish(kind, patch, keepFile) {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (child && !child.killed) {
        try { child.kill('SIGTERM'); } catch (err) { /* already gone */ }
      }
      activeChild = null;
      if (!keepFile) fsp.unlink(tmpPath).catch(() => {});
      busy = false;
      if (currentInstall && currentInstall.id === jobId) {
        updateInstall(Object.assign({
          state: kind === 'success' ? 'success' : 'error',
          finishedAt: Date.now()
        }, patch));
      }
      resolve();
    }

    function handleLine(line) {
      if (finished) return;
      const parsed = lib.parseLunaLine(line);
      if (!parsed) {
        if (line.trim()) console.error('[luna-send] ' + line.trim());
        return;
      }
      const event = lib.describeInstallResponse(parsed);
      if (event.kind === 'success') {
        finish('success', {
          message: 'Installed ' + (event.packageId || currentInstall.filename),
          packageId: event.packageId,
          statusValue: event.statusValue,
          stateText: event.stateText || 'installed'
        });
      } else if (event.kind === 'error') {
        finish('error', {
          message: event.message,
          statusValue: event.statusValue,
          stateText: event.stateText || ''
        });
      } else if (event.kind === 'progress') {
        const patch = { message: event.message, stateText: event.stateText || '' };
        if (event.statusValue !== null) patch.statusValue = event.statusValue;
        if (event.packageId) patch.packageId = event.packageId;
        updateInstall(patch);
      }
    }

    try {
      child = spawn('luna-send', [
        '-i',
        INSTALL_URI,
        JSON.stringify({ id: 'com.ares.defaultName', ipkUrl: tmpPath, subscribe: true })
      ], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      finish('error', { message: 'Could not start luna-send: ' + err.message });
      return;
    }

    activeChild = child;
    timer = setTimeout(() => {
      // Keep the file on timeout: the install service may still be reading it. Startup cleanup removes it later.
      finish('error', { message: 'Installation timed out after 5 minutes.' }, true);
    }, INSTALL_TIMEOUT_MS);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (finished) return;
      stdoutBuffer += chunk;
      let index;
      while (!finished && (index = stdoutBuffer.indexOf('\n')) !== -1) {
        const line = stdoutBuffer.slice(0, index);
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        handleLine(line);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4000) stderr += chunk;
    });
    child.on('error', (err) => {
      if (err.code === 'ENOENT') finish('error', { message: 'luna-send was not found on this TV.' });
      else finish('error', { message: 'Could not start luna-send: ' + err.message });
    });
    child.on('close', (code) => {
      if (finished) return;
      if (stdoutBuffer.trim()) {
        handleLine(stdoutBuffer);
        stdoutBuffer = '';
      }
      if (finished) return;
      const detail = stderr.trim().split(/\r?\n/).filter(Boolean).pop() || '';
      finish('error', {
        message: 'Installer exited before reporting a result' + (code !== null ? ' (exit ' + code + ')' : '') + (detail ? ': ' + detail : '.')
      });
    });
  });
}

async function handleRequest(req, res) {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: 'Bad request.' });
  }

  try {
    if (req.method === 'GET' && url.pathname === '/') {
      return await serveIndex(res);
    }
    if (req.method === 'GET' && url.pathname === '/style.css') {
      return await serveFile(res, path.join(WEB_DIR, 'style.css'), 'text/css; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/app.js') {
      return await serveFile(res, path.join(WEB_DIR, 'app.js'), 'application/javascript; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      return sendJson(res, 200, publicStatus());
    }
    if (req.method === 'POST' && url.pathname === '/api/install') {
      return await handleInstall(req, res, url);
    }
    return sendJson(res, 404, { ok: false, error: 'Not found.' });
  } catch (err) {
    console.error('request failed: ' + (err && err.stack ? err.stack : err));
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Internal server error.' });
    else {
      try { res.end(); } catch (e) { /* ignore */ }
    }
  }
}

function listenOn(port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handleRequest);
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, '0.0.0.0', () => {
      server.removeListener('error', onError);
      resolve(server);
    });
  });
}

async function listenWithFallback(startPort) {
  if (startPort === 0) return listenOn(0);
  let lastError = null;
  for (let port = startPort; port < startPort + 20 && port <= 65535; port++) {
    try {
      return await listenOn(port);
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
      lastError = err;
    }
  }
  throw lastError || new Error('No free port found.');
}

async function cleanupStaleUploads() {
  let names = [];
  try {
    names = await fsp.readdir(TMP_DIR);
  } catch (err) {
    return;
  }
  await Promise.all(names
    .filter((name) => name.indexOf('ipkinstaller-upload-') === 0 && /\.ipk$/.test(name))
    .map((name) => fsp.unlink(path.join(TMP_DIR, name)).catch(() => {})));
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (addrTimer) clearInterval(addrTimer);
  if (activeChild) {
    try { activeChild.kill('SIGTERM'); } catch (err) { /* already gone */ }
  }
  try {
    if (fs.readFileSync(PID_PATH, 'utf8').trim() === String(process.pid)) fs.unlinkSync(PID_PATH);
  } catch (err) { /* missing or unreadable */ }
  try { fs.unlinkSync(STATE_PATH); } catch (err) { /* missing */ }
  if (httpServer) {
    try { httpServer.close(); } catch (err) { /* ignore */ }
  }
  process.exit(0);
}

async function main() {
  await fsp.mkdir(TMP_DIR, { recursive: true });
  await fsp.mkdir(path.dirname(STATE_PATH), { recursive: true });
  await fsp.mkdir(path.dirname(PID_PATH), { recursive: true });
  await cleanupStaleUploads();

  httpServer = await listenWithFallback(REQUESTED_PORT);
  listeningPort = httpServer.address().port;
  addresses = lib.pickAddresses(os.networkInterfaces());
  await fsp.writeFile(PID_PATH, process.pid + '\n', { mode: 0o600 });
  await queueStatusWrite();

  addrTimer = setInterval(() => {
    const next = lib.pickAddresses(os.networkInterfaces());
    if (JSON.stringify(next) !== JSON.stringify(addresses)) {
      addresses = next;
      queueStatusWrite();
    }
  }, 10000);
  if (addrTimer.unref) addrTimer.unref();

  console.log('Ipk Installer server listening on port ' + listeningPort + (addresses.length ? ' (' + addresses.join(', ') + ')' : ''));
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGHUP', rotatePin);

main().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
