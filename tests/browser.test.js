#!/usr/bin/env node
'use strict';
// Optional browser smoke test: drives the phone upload UI against a real server and the TV UI
// against a stub Homebrew Channel bridge, using headless Chromium over CDP.
// Usage: CHROME=/path/to/chrome node tests/browser.test.js
// Skipped when Chromium or Node's built-in WebSocket is unavailable.
const assert = require('assert');
const fs = require('fs');
const fsp = fs.promises;
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { makeIpk, makeTempDir, removeDir, waitFor } = require('./helpers.js');

const CHROME = process.env.CHROME ||
  '/home/fishi/.cache/ms-playwright/chromium-1260/chrome-linux64/chrome';

let checks = 0;
function ok(cond, msg) { assert.ok(cond, msg); checks++; }
function eq(actual, expected, msg) { assert.deepStrictEqual(actual, expected, msg); checks++; }

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error('CDP WebSocket failed to open'));
    });
    this.ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message + ' (' + msg.error.code + ')'));
        else p.resolve(msg.result);
        return;
      }
      const list = this.handlers.get(msg.method);
      if (list) list.slice().forEach((fn) => fn(msg.params));
    };
  }
  send(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
    return () => {
      const list = this.handlers.get(method) || [];
      const i = list.indexOf(fn);
      if (i !== -1) list.splice(i, 1);
    };
  }
  waitEvent(method, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error('Timed out waiting for ' + method)); }, timeoutMs || 15000);
      const off = this.on(method, (params) => { clearTimeout(timer); off(); resolve(params); });
    });
  }
  async evalValue(expression) {
    const res = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      const text = res.exceptionDetails.exception && res.exceptionDetails.exception.description;
      throw new Error('Page evaluation failed: ' + (text || res.exceptionDetails.text));
    }
    return res.result.value;
  }
  async waitFor(expression, timeoutMs, label) {
    const deadline = Date.now() + (timeoutMs || 8000);
    let last = null;
    while (Date.now() < deadline) {
      try {
        const value = await this.evalValue('Boolean(' + expression + ')');
        if (value) return;
      } catch (err) { last = err; }
      await sleep(50);
    }
    throw new Error('Timed out waiting for ' + label + (last ? ': ' + last.message : ''));
  }
  async navigate(url) {
    const loaded = this.waitEvent('Page.loadEventFired', 15000);
    const res = await this.send('Page.navigate', { url });
    if (res.errorText) throw new Error('Navigation failed: ' + res.errorText);
    await loaded;
  }
  async screenshot(file) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    await fsp.writeFile(file, Buffer.from(res.data, 'base64'));
  }
  close() {
    try { this.ws.close(); } catch (err) { /* already closed */ }
  }
}

function rawRequest(port, opts) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: opts.method || 'GET', path: opts.path || '/',
      headers: Object.assign({ Connection: 'close' }, opts.headers || {}), agent: false
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function startUploadServer(dir, binDir, tmpDir) {
  const statePath = path.join(dir, 'state.json');
  const pidPath = path.join(dir, 'server.pid');
  const serverJs = path.resolve(__dirname, '..', 'app', 'server', 'server.js');
  const env = Object.assign({}, process.env, {
    PATH: binDir + path.delimiter + (process.env.PATH || ''),
    FAKE_LUNA_MODE: 'success'
  });
  const child = spawn(process.execPath, [serverJs, '--port', '0', '--state', statePath, '--pid-file', pidPath, '--tmp-dir', tmpDir], {
    env, stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  const state = await waitFor(async () => {
    try {
      const s = JSON.parse(await fsp.readFile(statePath, 'utf8'));
      return s.port > 0 ? s : null;
    } catch (err) { return null; }
  }, 8000, 'upload server state').catch((err) => { throw new Error(err.message + '\n' + out); });
  return { child, port: state.port, pin: state.pin, statePath, pidPath, output: () => out };
}

const TV_STUB = `
(function () {
  var running = false;
  var starts = 0;
  var status = null;
  window.__hbc = { calls: [], back: 0 };
  window.PalmSystem = { platformBack: function () { window.__hbc.back++; } };
  window.PalmServiceBridge = function () {
    var self = this;
    this.onservicecallback = null;
    this.call = function (uri, paramsJson) {
      var params = {};
      try { params = JSON.parse(paramsJson); } catch (e) { params = {}; }
      var cmd = params.command || '';
      window.__hbc.calls.push(cmd);
      var reply = { returnValue: true, stdoutString: '', stderrString: '' };
      if (cmd.indexOf('_bb id -u') !== -1) {
        reply.stdoutString = '0\\n';
      } else if (cmd.indexOf('kill -HUP') !== -1) {
        if (status) status.pin = '731204';
        reply.stdoutString = 'REFRESHED 4321\\n';
      } else if (cmd.indexOf('server.js') !== -1) {
        running = true;
        starts++;
        status = { running: true, pid: 4321, port: 8080, version: '1.1.1',
          pin: starts === 1 ? '428913' : '555019',
          addresses: ['192.168.1.50', '10.0.0.7'], maxUploadBytes: 268435456, busy: false,
          install: { id: 1, filename: 'Demo App.ipk', size: 1048576, state: 'success',
            message: 'Installed com.example.demo', statusValue: 30, stateText: 'installed',
            packageId: 'com.example.demo', startedAt: 1000, updatedAt: 2000, finishedAt: 2000 } };
        reply.stdoutString = 'STARTED 4321\\n';
      } else if (cmd.indexOf('echo "STOPPED"') !== -1) {
        running = false;
        reply.stdoutString = 'STOPPED\\n';
      } else if (cmd.indexOf('printf "RUNNING') !== -1) {
        reply.stdoutString = running && status ? ('RUNNING 4321\\n' + JSON.stringify(status) + '\\n') : 'STOPPED\\n';
      } else if (cmd.indexOf('tail -n 12') !== -1) {
        reply.stdoutString = '';
      } else {
        reply.returnValue = false;
        reply.errorText = 'Unexpected stub command';
      }
      setTimeout(function () {
        if (typeof self.onservicecallback === 'function') self.onservicecallback(JSON.stringify(reply));
      }, 10);
    };
    this.cancel = function () {};
  };
})();
`;

async function main() {
  if (typeof WebSocket === 'undefined') {
    console.log('browser.test.js: SKIPPED (requires Node with built-in WebSocket)');
    return;
  }
  if (!CHROME || !fs.existsSync(CHROME)) {
    console.log('browser.test.js: SKIPPED (Chromium not found at ' + CHROME + ')');
    return;
  }

  const dir = makeTempDir('ipkinstaller-browser-');
  const binDir = path.join(dir, 'bin');
  const tmpDir = path.join(dir, 'tmp');
  const chromeDir = path.join(dir, 'chrome');
  fs.mkdirSync(binDir);
  fs.mkdirSync(tmpDir);
  fs.mkdirSync(chromeDir);
  fs.writeFileSync(path.join(binDir, 'luna-send'), '#!/bin/sh\nexec ' + JSON.stringify(process.execPath) + ' ' + JSON.stringify(path.join(__dirname, 'fake-luna-send.js')) + ' "$@"\n', { mode: 0o755 });

  const ipkPath = path.join(dir, 'Demo App.ipk');
  fs.writeFileSync(ipkPath, makeIpk());
  const badPath = path.join(dir, 'notes.txt');
  fs.writeFileSync(badPath, 'not an ipk');

  const webPng = '/tmp/opencode/ipkinstaller-web.png';
  const tvPng = '/tmp/opencode/ipkinstaller-tv.png';
  const cdpPort = await getFreePort();
  let chrome = null;
  let server = null;
  let cdp = null;
  const errors = [];

  try {
    server = await startUploadServer(dir, binDir, tmpDir);

    chrome = spawn(CHROME, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
      '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
      '--hide-scrollbars', '--remote-debugging-port=' + cdpPort,
      '--user-data-dir=' + chromeDir, 'about:blank'
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let chromeErr = '';
    chrome.stderr.on('data', (c) => { if (chromeErr.length < 4000) chromeErr += c; });

    const target = await waitFor(async () => {
      try {
        const res = await fetch('http://127.0.0.1:' + cdpPort + '/json/list');
        if (!res.ok) return null;
        const list = await res.json();
        return list.find((t) => t.type === 'page') || null;
      } catch (err) { return null; }
    }, 10000, 'Chromium DevTools target').catch((err) => { throw new Error(err.message + '\n' + chromeErr); });

    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    cdp.on('Runtime.exceptionThrown', (p) => {
      const d = p.exceptionDetails || {};
      errors.push('exception: ' + ((d.exception && d.exception.description) || d.text));
    });
    cdp.on('Log.entryAdded', (p) => {
      if (p.entry && p.entry.level === 'error') errors.push('log: ' + p.entry.text);
    });

    // ================= phone/desktop upload page =================
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390, height: 844, deviceScaleFactor: 2, mobile: true
    });
    await cdp.navigate('http://127.0.0.1:' + server.port + '/');
    await cdp.waitFor("document.getElementById('drop-title').textContent.indexOf('Choose an .ipk') === 0", 5000, 'upload page init');
    let snap = await cdp.evalValue(`({
      uploadDisabled: document.getElementById('upload').disabled,
      fileRowHidden: document.getElementById('file-row').hidden,
      statusHidden: document.getElementById('status-card').hidden,
      errorHidden: document.getElementById('error').hidden,
      pinValue: document.getElementById('pin').value,
      token: document.querySelector('meta[name="ipkinstaller-token"]').content,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth
    })`);
    eq(snap.uploadDisabled, true);
    eq(snap.fileRowHidden, true);
    eq(snap.statusHidden, true);
    eq(snap.errorHidden, true);
    eq(snap.pinValue, '');
    eq(snap.token.length, 32);
    ok(snap.scrollWidth <= snap.innerWidth + 1, 'no horizontal overflow: ' + snap.scrollWidth + ' vs ' + snap.innerWidth);

    // Selecting a non-IPK file is rejected client-side.
    const doc = await cdp.send('DOM.getDocument', { depth: 1 });
    const fileNode = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file' });
    await cdp.send('DOM.setFileInputFiles', { nodeId: fileNode.nodeId, files: [badPath] });
    await cdp.waitFor("!document.getElementById('error').hidden", 3000, 'invalid file error');
    snap = await cdp.evalValue(`({
      error: document.getElementById('error').textContent,
      uploadDisabled: document.getElementById('upload').disabled,
      fileRowHidden: document.getElementById('file-row').hidden
    })`);
    ok(/\.ipk/i.test(snap.error), 'error mentions .ipk: ' + snap.error);
    eq(snap.uploadDisabled, true);
    eq(snap.fileRowHidden, true);

    // Selecting a real IPK shows the file; upload still waits for the PIN.
    await cdp.send('DOM.setFileInputFiles', { nodeId: fileNode.nodeId, files: [ipkPath] });
    await cdp.waitFor("document.getElementById('file-row').hidden === false && document.getElementById('file-name').textContent === 'Demo App.ipk'", 3000, 'file selected');
    snap = await cdp.evalValue(`({
      errorHidden: document.getElementById('error').hidden,
      fileRowHidden: document.getElementById('file-row').hidden,
      fileName: document.getElementById('file-name').textContent,
      fileSize: document.getElementById('file-size').textContent,
      uploadLabel: document.getElementById('upload').textContent,
      dropTitle: document.getElementById('drop-title').textContent
    })`);
    eq(snap.errorHidden, true);
    eq(snap.fileRowHidden, false);
    eq(snap.fileName, 'Demo App.ipk');
    ok(/KB|B$/.test(snap.fileSize), 'file size shown: ' + snap.fileSize);
    eq(snap.uploadLabel, 'Upload & install');
    ok(/different/.test(snap.dropTitle), 'drop title updates when a file is chosen');
    eq(await cdp.evalValue("document.getElementById('upload').disabled"), true, 'upload stays disabled until PIN is entered');

    // PIN input filters to digits, and a wrong PIN is rejected by the TV.
    const wrongPin = server.pin === '000000' ? '000001' : '000000';
    await cdp.evalValue(`(function () {
      var el = document.getElementById('pin');
      el.value = '12ab34cd';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    eq(await cdp.evalValue("document.getElementById('pin').value"), '1234');
    eq(await cdp.evalValue("document.getElementById('upload').disabled"), true);
    await cdp.evalValue(`(function () {
      var el = document.getElementById('pin');
      el.value = ${JSON.stringify(wrongPin)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await cdp.waitFor("document.getElementById('upload').disabled === false", 3000, 'upload enabled with 6-digit PIN');
    await cdp.evalValue("document.getElementById('upload').click(); true");
    await cdp.waitFor("!document.getElementById('error').hidden && /Incorrect PIN/.test(document.getElementById('error').textContent)", 5000, 'wrong PIN error')
      .catch(async (err) => {
        const dbg = await cdp.evalValue(`({
          error: document.getElementById('error').textContent,
          errorHidden: document.getElementById('error').hidden,
          title: document.getElementById('status-title').textContent,
          message: document.getElementById('status-message').textContent,
          uploadDisabled: document.getElementById('upload').disabled
        })`);
        throw new Error(err.message + ' state=' + JSON.stringify(dbg) + ' server=' + server.output());
      });
    await cdp.waitFor("document.getElementById('upload').disabled === false", 3000, 'upload enabled after wrong PIN');
    await cdp.waitFor("document.getElementById('status-card').hidden === true", 3000, 'failed upload status card clears after polling');

    // Enter the PIN shown on the TV; the input event clears the error and enables upload.
    await cdp.evalValue(`(function () {
      var el = document.getElementById('pin');
      el.value = ${JSON.stringify(server.pin)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    eq(await cdp.evalValue("document.getElementById('error').hidden"), true, 'error clears when PIN is retyped');
    await cdp.waitFor("document.getElementById('upload').disabled === false", 3000, 'upload enabled with correct PIN');

    // Upload and wait for automatic install.
    await cdp.evalValue("document.getElementById('upload').click(); true");
    await cdp.waitFor("document.getElementById('status-title').textContent === 'Installed'", 12000, 'install success in browser').catch(async (err) => {
      const dbg = await cdp.evalValue(`({
        title: document.getElementById('status-title').textContent,
        msg: document.getElementById('status-message').textContent,
        error: document.getElementById('error').textContent,
        meta: document.getElementById('status-meta').textContent
      })`);
      throw new Error(err.message + ' state: ' + JSON.stringify(dbg) + ' server: ' + server.output());
    });
    snap = await cdp.evalValue(`({
      cardClass: document.getElementById('status-card').className,
      message: document.getElementById('status-message').textContent,
      meta: document.getElementById('status-meta').textContent,
      barClass: document.getElementById('bar').className,
      errorHidden: document.getElementById('error').hidden,
      uploadDisabled: document.getElementById('upload').disabled,
      dropDisabled: document.getElementById('drop').classList.contains('disabled'),
      uploadLabel: document.getElementById('upload').textContent,
      bodyText: document.body.innerText
    })`);
    ok(/success/.test(snap.cardClass), 'success card class: ' + snap.cardClass);
    ok(/com\.example\.demo/.test(snap.message), 'success message: ' + snap.message);
    ok(/Demo App\.ipk/.test(snap.meta), 'filename in meta: ' + snap.meta);
    ok(/Package: com\.example\.demo/.test(snap.meta), 'package id in meta: ' + snap.meta);
    ok(/Status: 30/.test(snap.meta), 'status value in meta: ' + snap.meta);
    ok(/success/.test(snap.barClass), 'progress bar success');
    eq(snap.errorHidden, true);
    eq(snap.uploadDisabled, false);
    eq(snap.dropDisabled, false);
    eq(snap.uploadLabel, 'Upload & install');

    await cdp.screenshot(webPng);

    // ================= TV app UI with stubbed HBC bridge =================
    errors.length = 0;
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false
    });
    const appUrl = 'file://' + path.resolve(__dirname, '..', 'app', 'index.html');
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: TV_STUB });
    await cdp.navigate(appUrl);
    await cdp.waitFor(
      "document.getElementById('server-headline').textContent === 'Server is running' && document.getElementById('url-main').textContent.length > 0",
      12000, 'TV app auto-start and running view'
    ).catch(async (err) => {
      const dbg = await cdp.evalValue(`({
        headline: document.getElementById('server-headline') && document.getElementById('server-headline').textContent,
        sub: document.getElementById('server-sub') && document.getElementById('server-sub').textContent,
        root: document.getElementById('root-title') && document.getElementById('root-title').textContent,
        rootSub: document.getElementById('root-sub') && document.getElementById('root-sub').textContent,
        hint: document.getElementById('server-hint') && document.getElementById('server-hint').textContent,
        url: document.getElementById('url-main') && document.getElementById('url-main').textContent,
        hasBackend: typeof window.IpkInstallerBackend,
        hasHbc: !!window.__hbc,
        calls: window.__hbc ? window.__hbc.calls : null
      })`);
      throw new Error(err.message + ' state=' + JSON.stringify(dbg) + ' errors=' + JSON.stringify(errors));
    });
    snap = await cdp.evalValue(`({
      rootTitle: document.getElementById('root-title').textContent,
      rootSub: document.getElementById('root-sub').textContent,
      rootClass: document.getElementById('root-card').className,
      pinValue: document.getElementById('pin-value').textContent,
      pinLabel: document.getElementById('pin-value').getAttribute('aria-label'),
      pinActive: document.getElementById('pin-card').classList.contains('active'),
      pinRefreshDisabled: document.getElementById('btn-pin').disabled,
      pinRefreshText: document.getElementById('btn-pin').textContent,
      headline: document.getElementById('server-headline').textContent,
      sub: document.getElementById('server-sub').textContent,
      urlMain: document.getElementById('url-main').textContent,
      altCount: document.querySelectorAll('.alt-url').length,
      altText: document.getElementById('url-alt').textContent,
      altHidden: document.getElementById('alt-wrap').hidden,
      qrSvgs: document.querySelectorAll('#qr svg').length,
      qrPathLen: (document.querySelector('#qr svg path') || { getAttribute: function () { return ''; } }).getAttribute('d').length,
      connectHidden: document.getElementById('connect-area').hidden,
      installState: document.getElementById('install-state').textContent,
      installFile: document.getElementById('install-file').textContent,
      installMsg: document.getElementById('install-msg').textContent,
      installMeta: document.getElementById('install-meta').textContent,
      installBoxClass: document.getElementById('install-box').className,
      startDisabled: document.getElementById('btn-start').disabled,
      stopDisabled: document.getElementById('btn-stop').disabled,
      refreshDisabled: document.getElementById('btn-refresh').disabled,
      calls: window.__hbc.calls.length,
      hasStart: window.__hbc.calls.some(function (c) { return c.indexOf('server.js') !== -1; })
    })`);
    eq(snap.rootTitle, 'Root access ready');
    eq(snap.rootSub, 'uid 0 · Homebrew Channel exec');
    ok(/ ok$/.test(snap.rootClass), 'root card ok');
    eq(snap.headline, 'Server is running');
    eq(snap.pinValue, '428 913');
    eq(snap.pinLabel, 'Upload PIN 428913');
    eq(snap.pinActive, true);
    eq(snap.pinRefreshDisabled, false);
    eq(snap.pinRefreshText, 'PIN refresh');
    eq(snap.urlMain, 'http://192.168.1.50:8080');
    eq(snap.connectHidden, false);
    eq(snap.altHidden, false);
    eq(snap.altCount, 1);
    ok(/http:\/\/10\.0\.0\.7:8080/.test(snap.altText), 'alternate address listed');
    eq(snap.qrSvgs, 1);
    ok(snap.qrPathLen > 500, 'QR svg has modules: path d length ' + snap.qrPathLen);
    eq(snap.installState, 'Installed');
    eq(snap.installFile, 'Demo App.ipk · 1.0 MB');
    eq(snap.installMsg, 'Installed com.example.demo');
    ok(/Package: com\.example\.demo/.test(snap.installMeta), 'TV meta package');
    ok(/Status: 30/.test(snap.installMeta), 'TV meta status');
    ok(/success/.test(snap.installBoxClass), 'TV install box success');
    eq(snap.startDisabled, true);
    eq(snap.stopDisabled, false);
    eq(snap.refreshDisabled, false);
    ok(snap.hasStart, 'start command was sent automatically');

    const tvLayout = await cdp.evalValue(`({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      scrollH: document.documentElement.scrollHeight,
      innerH: window.innerHeight
    })`);
    ok(tvLayout.scrollW <= tvLayout.innerW + 1, 'TV UI has no horizontal overflow');
    ok(tvLayout.scrollH <= tvLayout.innerH + 1, 'TV UI fits 1080p without vertical overflow');

    // Back key calls platformBack.
    await cdp.evalValue("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true");
    await sleep(50);
    const backInfo = await cdp.evalValue(`({ back: window.__hbc.back, wb: typeof window.webOS.platformBack, pb: typeof window.PalmSystem.platformBack })`);
    eq(backInfo.back, 1, 'back info ' + JSON.stringify(backInfo));

    // PIN refresh signals the running server (no restart) and shows the new PIN.
    const startsBefore = await cdp.evalValue("window.__hbc.calls.filter(function (c) { return c.indexOf('server.js') !== -1; }).length");
    await cdp.evalValue("document.getElementById('btn-pin').click(); true");
    await cdp.waitFor("document.getElementById('pin-value').textContent === '731 204'", 6000, 'new PIN shown on TV')
      .catch(async (err) => {
        const dbg = await cdp.evalValue(`({
          pin: document.getElementById('pin-value').textContent,
          pinLabel: document.getElementById('pin-value').getAttribute('aria-label'),
          toast: document.getElementById('toast').textContent,
          toastClass: document.getElementById('toast').className
        })`);
        throw new Error(err.message + ' state=' + JSON.stringify(dbg));
      });
    snap = await cdp.evalValue(`({
      pinValue: document.getElementById('pin-value').textContent,
      pinLabel: document.getElementById('pin-value').getAttribute('aria-label'),
      pinActive: document.getElementById('pin-card').classList.contains('active'),
      pinRefreshDisabled: document.getElementById('btn-pin').disabled,
      toast: document.getElementById('toast').textContent,
      starts: window.__hbc.calls.filter(function (c) { return c.indexOf('server.js') !== -1; }).length,
      hups: window.__hbc.calls.filter(function (c) { return c.indexOf('kill -HUP') !== -1; }).length
    })`);
    eq(snap.pinValue, '731 204');
    eq(snap.pinLabel, 'Upload PIN 731204');
    eq(snap.pinActive, true);
    eq(snap.pinRefreshDisabled, false);
    ok(/PIN refreshed/.test(snap.toast), 'refresh toast: ' + snap.toast);
    eq(snap.starts, startsBefore, 'PIN refresh did not restart the server');
    eq(snap.hups, 1);

    // Stop and start from the buttons; stopping expires/hides the PIN and a restarted server gets a new one.
    await cdp.evalValue("document.getElementById('btn-stop').click(); true");
    await cdp.waitFor("document.getElementById('server-headline').textContent === 'Server is stopped'", 6000, 'stopped view');
    snap = await cdp.evalValue(`({
      startDisabled: document.getElementById('btn-start').disabled,
      stopDisabled: document.getElementById('btn-stop').disabled,
      pinRefreshDisabled: document.getElementById('btn-pin').disabled,
      pinValue: document.getElementById('pin-value').textContent,
      pinActive: document.getElementById('pin-card').classList.contains('active'),
      hint: document.getElementById('server-hint').textContent,
      qrSvgs: document.querySelectorAll('#qr svg').length
    })`);
    eq(snap.startDisabled, false);
    eq(snap.stopDisabled, true);
    eq(snap.pinRefreshDisabled, true);
    eq(snap.pinValue, '------');
    eq(snap.pinActive, false);
    eq(snap.qrSvgs, 0);
    ok(/Start server/.test(snap.hint), 'stopped hint: ' + snap.hint);

    await cdp.evalValue("document.getElementById('btn-start').click(); true");
    await cdp.waitFor("document.getElementById('server-headline').textContent === 'Server is running' && document.getElementById('pin-value').textContent === '555 019'", 8000, 'running again with a new PIN');
    snap = await cdp.evalValue(`({
      qrSvgs: document.querySelectorAll('#qr svg').length,
      pinActive: document.getElementById('pin-card').classList.contains('active'),
      pinRefreshDisabled: document.getElementById('btn-pin').disabled
    })`);
    eq(snap.qrSvgs, 1);
    eq(snap.pinActive, true);
    eq(snap.pinRefreshDisabled, false);

    await cdp.screenshot(tvPng);

    eq(errors, [], 'browser console/exception errors');
    console.log('browser.test.js: OK (' + checks + ' checks)');
    console.log('screenshots: ' + webPng + ', ' + tvPng);
  } finally {
    if (cdp) cdp.close();
    if (chrome) {
      try { chrome.kill('SIGKILL'); } catch (err) { /* gone */ }
    }
    if (server) {
      try { server.child.kill('SIGKILL'); } catch (err) { /* gone */ }
    }
    await sleep(150);
    removeDir(dir);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
