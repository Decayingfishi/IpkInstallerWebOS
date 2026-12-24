'use strict';
// Self-check for app/js/backend.js commands and parsers. Runs the shell commands with /bin/sh.
// Usage: node tests/backend.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const B = require('../app/js/backend.js');
const { makeTempDir, removeDir, waitFor } = require('./helpers.js');

let checks = 0;
function ok(cond, msg) { assert.ok(cond, msg); checks++; }
function eq(actual, expected, msg) { assert.deepStrictEqual(actual, expected, msg); checks++; }

function sh(command, opts) {
  return spawnSync('/bin/sh', ['-c', command], Object.assign({ encoding: 'utf8', timeout: 15000 }, opts || {}));
}

async function main() {
  // ---- quoting ----
  eq(B.q("it's a test"), "'it'\\''s a test'");
  eq(sh('printf %s ' + B.q("a b'c\"d$e`f`")).stdout, "a b'c\"d$e`f`");

  // ---- config ----
  let c = B.config();
  eq(c.port, 8080);
  eq(c.nodePath, '/usr/bin/node');
  eq(c.statePath, '/tmp/ipkinstaller-status.json');
  eq(c.pidPath, '/tmp/ipkinstaller.pid');
  eq(c.appRoots.length, 3);
  eq(c.appRoots[0], '/media/developer/apps/usr/palm/applications/org.homebrew.ipkinstaller');
  ok(c.appRoots.indexOf('/media/cryptofs/apps/usr/palm/applications/org.homebrew.ipkinstaller') !== -1, 'cryptofs path present');
  eq(B.config({ port: 0 }).port, 0);
  eq(B.config({ port: ' 9001 ' }).port, 9001);
  eq(B.config({ port: 'abc' }).port, 8080);
  eq(B.config({ port: -1 }).port, 8080);
  eq(B.config({ port: 70000 }).port, 8080);
  eq(B.config({ port: 1.5 }).port, 8080);
  eq(B.config({ appRoots: [] }).appRoots.length, 3);

  // ---- probe ----
  eq(sh(B.buildProbe()).stdout.trim(), String(process.getuid()));

  // ---- parsers ----
  eq(B.parseStatusOutput('STOPPED\n'), { running: false, status: null, error: null });
  eq(B.parseStatusOutput('STOPPED\r\n'), { running: false, status: null, error: null });
  eq(B.parseStatusOutput(''), { running: false, status: null, error: 'Unexpected status response from Homebrew Channel.' });
  eq(B.parseStatusOutput('garbage'), { running: false, status: null, error: 'Unexpected status response from Homebrew Channel.' });
  eq(B.parseStatusOutput('RUNNING 123\n'), { running: true, status: null, error: null });
  let parsed = B.parseStatusOutput('RUNNING 42\n{"port":8080,"addresses":["192.168.1.4"]}\n');
  eq(parsed.running, true);
  eq(parsed.status.port, 8080);
  eq(parsed.error, null);
  parsed = B.parseStatusOutput('RUNNING 42\nnot json');
  eq(parsed.running, true);
  eq(parsed.status, null);
  ok(/could not be read/i.test(parsed.error), 'bad status JSON reported');
  eq(B.parseStatusOutput('RUNNING 42\n[1]').status, null);

  eq(B.parseStartOutput('STARTED 123\n'), { ok: true, started: true, pid: 123 });
  eq(B.parseStartOutput('RUNNING 55\r\n'), { ok: true, started: false, pid: 55 });
  eq(B.parseStartOutput('nope\n'), { ok: false, started: false, pid: null });
  eq(B.parseStartOutput(''), { ok: false, started: false, pid: null });
  eq(B.parseStartOutput('STARTED abc'), { ok: false, started: false, pid: null });
  eq(B.parseRefreshOutput('REFRESHED 123\n'), { ok: true, pid: 123 });
  eq(B.parseRefreshOutput('REFRESHED 55\r\n'), { ok: true, pid: 55 });
  eq(B.parseRefreshOutput('STOPPED\n'), { ok: false, pid: null });
  eq(B.parseRefreshOutput(''), { ok: false, pid: null });
  eq(B.parseRefreshOutput('REFRESHED abc'), { ok: false, pid: null });

  // ---- shell lifecycle (start / status / stop) ----
  const dir = makeTempDir('ipkinstaller-backend-');
  const spaceDir = path.join(dir, 'with space');
  fs.mkdirSync(spaceDir);
  const root = path.join(dir, 'fake-root');
  fs.mkdirSync(path.join(root, 'server'), { recursive: true });
  const serverDir = path.resolve(__dirname, '..', 'app', 'server');
  for (const file of ['server.js', 'lib.js']) {
    fs.symlinkSync(path.join(serverDir, file), path.join(root, 'server', file));
  }
  fs.symlinkSync(path.join(serverDir, 'web'), path.join(root, 'server', 'web'));

  const cfg = {
    port: 0,
    nodePath: process.execPath,
    statePath: path.join(spaceDir, 'ipkinstaller-status.json'),
    pidPath: path.join(spaceDir, 'ipkinstaller.pid'),
    logPath: path.join(spaceDir, 'ipkinstaller.log'),
    tmpDir: path.join(spaceDir, 'tmp'),
    appRoots: [path.join(dir, 'missing-root'), root]
  };
  fs.mkdirSync(cfg.tmpDir);

  let pid = null;
  try {
    // Initially stopped.
    let out = sh(B.buildStatusCommand(cfg));
    eq(out.status, 0, out.stderr);
    eq(out.stdout, 'STOPPED\n');

    // Stop when not running is harmless.
    out = sh(B.buildStopCommand(cfg));
    eq(out.status, 0, out.stderr);
    eq(out.stdout, 'STOPPED\n');
    out = sh(B.buildPinRefreshCommand(cfg));
    eq(out.status, 0, out.stderr);
    eq(out.stdout, 'STOPPED\n');

    // Start.
    out = sh(B.buildStartCommand(cfg));
    eq(out.status, 0, out.stderr);
    let startParsed = B.parseStartOutput(out.stdout);
    ok(startParsed.ok && startParsed.started, 'start reports STARTED: ' + JSON.stringify(out.stdout + out.stderr));
    pid = startParsed.pid;
    ok(pid > 0, 'valid pid');

    // Status becomes RUNNING with the server's JSON once it has written the status file.
    const statusOut = await waitFor(() => {
      const r = sh(B.buildStatusCommand(cfg));
      const p = B.parseStatusOutput(r.stdout);
      return p.running && p.status ? p : null;
    }, 8000, 'server status');
    eq(statusOut.status.running, true);
    eq(statusOut.status.pid, pid);
    ok(Number.isInteger(statusOut.status.port) && statusOut.status.port > 0, 'ephemeral port reported');
    ok(Array.isArray(statusOut.status.addresses), 'addresses array');
    ok(/^\d{6}$/.test(statusOut.status.pin), 'state file includes six-digit PIN');
    eq(fs.readFileSync(cfg.pidPath, 'utf8').trim(), String(pid));
    ok(/Ipk Installer server listening/.test(fs.readFileSync(cfg.logPath, 'utf8')), 'log has startup line');

    // PIN refresh signals the running server (SIGHUP) and yields a new PIN without restarting it.
    const oldPin = statusOut.status.pin;
    const oldPort = statusOut.status.port;
    out = sh(B.buildPinRefreshCommand(cfg));
    eq(out.status, 0, out.stderr);
    eq(B.parseRefreshOutput(out.stdout), { ok: true, pid: pid });
    const refreshed = await waitFor(() => {
      const p = B.parseStatusOutput(sh(B.buildStatusCommand(cfg)).stdout);
      return p.running && p.status && p.status.pin && p.status.pin !== oldPin ? p : null;
    }, 4000, 'PIN refresh');
    ok(/^\d{6}$/.test(refreshed.status.pin), 'refreshed PIN is six digits');
    eq(refreshed.status.pid, pid, 'same server PID');
    eq(refreshed.status.port, oldPort, 'same server port');
    ok(/PIN refreshed/.test(fs.readFileSync(cfg.logPath, 'utf8')), 'log notes PIN refresh');

    // Starting again while running is idempotent and does not spawn a second server.
    out = sh(B.buildStartCommand(cfg));
    eq(out.status, 0, out.stderr);
    eq(B.parseStartOutput(out.stdout), { ok: true, started: false, pid: pid });
    eq(fs.readFileSync(cfg.statePath, 'utf8').trim(), JSON.stringify(refreshed.status, null, 2));

    // Log command prints the server log.
    out = sh(B.buildLogCommand(cfg));
    eq(out.status, 0, out.stderr);
    ok(/Ipk Installer server listening/.test(out.stdout), 'log command shows log');

    // Stop.
    const oldPid = pid;
    out = sh(B.buildStopCommand(cfg));
    eq(out.status, 0, out.stderr);
    eq(out.stdout, 'STOPPED\n');
    ok(!fs.existsSync(cfg.pidPath), 'pid file removed');
    ok(!fs.existsSync(cfg.statePath), 'state file removed');
    let alive = true;
    for (let i = 0; i < 40; i++) {
      try { process.kill(oldPid, 0); } catch (err) { alive = false; break; }
      await new Promise((r) => setTimeout(r, 25));
    }
    ok(!alive, 'server process terminated');
    out = sh(B.buildStatusCommand(cfg));
    eq(out.stdout, 'STOPPED\n');
    pid = null;

    // Stale pid file (dead process) reads as STOPPED and is cleaned on start.
    fs.writeFileSync(cfg.pidPath, '999999\n');
    out = sh(B.buildStatusCommand(cfg));
    eq(out.stdout, 'STOPPED\n');
    fs.writeFileSync(cfg.statePath, '{"stale":true}\n');
    out = sh(B.buildStartCommand(cfg));
    eq(out.status, 0, out.stderr);
    startParsed = B.parseStartOutput(out.stdout);
    ok(startParsed.ok, 'restart with stale pid: ' + JSON.stringify(out.stdout + out.stderr));
    pid = startParsed.pid;
    const restarted = await waitFor(() => {
      const r = B.parseStatusOutput(sh(B.buildStatusCommand(cfg)).stdout);
      return r.running && r.status && r.status.pid === pid ? r : null;
    }, 8000, 'restarted server');
    eq(restarted.status.port > 0, true);
    out = sh(B.buildStopCommand(cfg));
    eq(out.stdout, 'STOPPED\n');
    pid = null;

    // Start failure when node is missing reports a useful stderr.
    const badCfg = Object.assign({}, cfg, { nodePath: path.join(dir, 'no-node') });
    out = sh(B.buildStartCommand(badCfg));
    ok(out.status !== 0, 'missing node fails');
    ok(/Node\.js was not found/.test(out.stderr), 'missing node message: ' + out.stderr);

    // Start failure when app files are missing.
    const badRoots = Object.assign({}, cfg, { appRoots: [path.join(dir, 'missing-root')] });
    out = sh(B.buildStartCommand(badRoots));
    ok(out.status !== 0, 'missing app files fails');
    ok(/server files were not found/.test(out.stderr), 'missing app files message: ' + out.stderr);

    // Stale pid file is NOT deleted by the status command, only on start/stop.
    fs.writeFileSync(cfg.pidPath, '999999\n');
    out = sh(B.buildStatusCommand(cfg));
    eq(out.stdout, 'STOPPED\n');
    ok(fs.existsSync(cfg.pidPath), 'status does not mutate pid file');
  } finally {
    if (pid) {
      try { process.kill(pid, 'SIGKILL'); } catch (err) { /* already gone */ }
    }
    removeDir(dir);
  }

  console.log('backend.test.js: OK (' + checks + ' checks)');
}

main().catch((err) => { console.error(err); process.exit(1); });
