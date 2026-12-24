'use strict';
// Self-check for app/server/lib.js. Usage: node tests/lib.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const lib = require('../app/server/lib.js');
const { makeIpk, makeTempDir, removeDir } = require('./helpers.js');

let checks = 0;
function ok(cond, msg) { assert.ok(cond, msg); checks++; }
function eq(actual, expected, msg) { assert.deepStrictEqual(actual, expected, msg); checks++; }

async function main() {
  // ---- sanitizeFilename ----
  eq(lib.sanitizeFilename('app.ipk'), 'app.ipk');
  eq(lib.sanitizeFilename('  My App.IPK  '), 'My App.IPK');
  eq(lib.sanitizeFilename('C:\\fakepath\\Game.ipk'), 'Game.ipk');
  eq(lib.sanitizeFilename('/tmp/dir/name.ipk'), 'name.ipk');
  eq(lib.sanitizeFilename('a'.repeat(196) + '.ipk').length, 200);
  const badNames = [null, undefined, '', '   ', '.', '..', 'app.zip', 'app.ipk.txt', 'a\nb.ipk', 'a\0b.ipk', 'a'.repeat(197) + '.ipk'];
  badNames.forEach((name) => ok(lib.sanitizeFilename(name) === null, 'rejects filename ' + JSON.stringify(name)));

  // ---- generatePin ----
  let previousPin = null;
  for (let i = 0; i < 100; i++) {
    const pin = lib.generatePin(previousPin || undefined);
    ok(/^\d{6}$/.test(pin), 'PIN is six digits: ' + pin);
    if (previousPin) ok(pin !== previousPin, 'PIN changes on refresh');
    previousPin = pin;
  }
  ok(/^\d{6}$/.test(lib.generatePin('000000')), 'PIN can be generated avoiding 000000');

  // ---- validateIpkFile ----
  const dir = makeTempDir('ipkinstaller-lib-');
  try {
    async function checkBuffer(name, buf) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, buf);
      return lib.validateIpkFile(file);
    }

    const valid = await checkBuffer('valid.ipk', makeIpk());
    ok(valid.ok, 'valid IPK accepted: ' + JSON.stringify(valid));
    eq(valid.members, ['debian-binary', 'control.tar.gz', 'data.tar.gz']);

    let res = await checkBuffer('tiny.ipk', Buffer.from('!<arch>\n'));
    ok(!res.ok && /too small/i.test(res.error), 'tiny file rejected');

    res = await checkBuffer('badmagic.ipk', makeIpk({ magic: false }));
    ok(!res.ok && /ar archive header/i.test(res.error), 'bad magic rejected');

    res = await checkBuffer('missing-control.ipk', makeIpk({ missing: 'control.tar.gz' }));
    ok(!res.ok && /missing control\.tar\.gz/i.test(res.error), 'missing control.tar.gz rejected');

    res = await checkBuffer('missing-data.ipk', makeIpk({ missing: 'data.tar.gz' }));
    ok(!res.ok && /missing data\.tar\.gz/i.test(res.error), 'missing data.tar.gz rejected');

    res = await checkBuffer('baddir.ipk', makeIpk({ dataGzip: false }));
    ok(!res.ok && /not a gzip/i.test(res.error), 'non-gzip data.tar.gz rejected');

    res = await checkBuffer('badcontrol.ipk', makeIpk({ controlGzip: false }));
    ok(!res.ok && /not a gzip/i.test(res.error), 'non-gzip control.tar.gz rejected');

    res = await checkBuffer('badver.ipk', makeIpk({ debian: '3.0\n' }));
    ok(!res.ok && /Unsupported IPK/i.test(res.error), 'bad debian-binary rejected');

    const full = makeIpk();
    res = await checkBuffer('truncated.ipk', full.slice(0, full.length - 5));
    ok(!res.ok && /truncated/i.test(res.error), 'truncated IPK rejected');

    res = await lib.validateIpkFile(path.join(dir, 'nope.ipk'));
    ok(!res.ok && /Could not read/i.test(res.error), 'missing file handled');

    // A single trailing junk byte after the archive is not a valid member header.
    res = await checkBuffer('tail.ipk', Buffer.concat([makeIpk(), Buffer.from('X')]));
    ok(!res.ok, 'junk after archive rejected');
  } finally {
    removeDir(dir);
  }

  // ---- parseLunaLine ----
  eq(lib.parseLunaLine('{"returnValue":true}'), { returnValue: true });
  eq(lib.parseLunaLine('  {"statusValue":30}  \r\n'), { statusValue: 30 });
  eq(lib.parseLunaLine('not json'), null);
  eq(lib.parseLunaLine(''), null);
  eq(lib.parseLunaLine('[1,2]'), null);
  eq(lib.parseLunaLine('null'), null);

  // ---- describeInstallResponse ----
  let ev = lib.describeInstallResponse({ subscribed: true, returnValue: true });
  eq(ev.kind, 'progress');
  eq(ev.message, 'Installing…');

  ev = lib.describeInstallResponse({ id: 'com.ares.defaultName', statusValue: 35, details: { state: 'ipk parsing', packageId: '' } });
  eq(ev.kind, 'progress');
  eq(ev.message, 'ipk parsing');
  eq(ev.statusValue, 35);

  ev = lib.describeInstallResponse({ statusValue: 32, details: { state: 'app closing', packageId: 'demo.app' } });
  eq(ev.kind, 'progress');
  eq(ev.packageId, 'demo.app');

  // Top-level 17 is "installing" on modern webOS and must NOT be treated as success.
  ev = lib.describeInstallResponse({ statusValue: 17, details: { state: 'installing : installing', packageId: 'demo.app' } });
  eq(ev.kind, 'progress');

  ev = lib.describeInstallResponse({ statusValue: 30, details: { state: 'installed', packageId: 'demo.app' } });
  eq(ev.kind, 'success');
  eq(ev.packageId, 'demo.app');
  eq(ev.statusValue, 30);

  ev = lib.describeInstallResponse({ statusValue: 30, details: { state: 'installed' } });
  eq(ev.kind, 'error');
  ok(/without a package ID/i.test(ev.message));

  ev = lib.describeInstallResponse({ details: { state: 'install_success', packageId: 'legacy.app' } });
  eq(ev.kind, 'success');
  eq(ev.packageId, 'legacy.app');

  ev = lib.describeInstallResponse({ details: { state: 'installed' } });
  eq(ev.kind, 'success');
  eq(ev.packageId, '');

  // The "disconnected" error after success is only dangerous if seen before success; on its own it is an error.
  ev = lib.describeInstallResponse({ returnValue: false, errorCode: -1, errorText: 'install has been disconnected.' });
  eq(ev.kind, 'error');
  ok(/disconnected/.test(ev.message));

  ev = lib.describeInstallResponse({ returnValue: false, errorCode: -2 });
  eq(ev.kind, 'error');
  eq(ev.message, 'Installer error -2');

  ev = lib.describeInstallResponse({ statusValue: 24, details: { state: 'FAILED', errorCode: -5, reason: 'FAILED_IPKG_INSTALL' } });
  eq(ev.kind, 'error');
  eq(ev.message, 'FAILED_IPKG_INSTALL (error -5)');

  ev = lib.describeInstallResponse({ statusValue: 23, details: { errorCode: -3, reason: 'not enough space (error -3)' } });
  eq(ev.kind, 'error');
  eq(ev.message, 'not enough space (error -3)');

  ev = lib.describeInstallResponse({ details: { state: 'FAILED', reason: 'bad signature' } });
  eq(ev.kind, 'error');
  eq(ev.message, 'bad signature');

  ev = lib.describeInstallResponse({ statusValue: 22, details: { state: 'cancelled' } });
  eq(ev.kind, 'error');
  ok(/cancelled/i.test(ev.message));

  ev = lib.describeInstallResponse(null);
  eq(ev.kind, 'ignore');

  // ---- pickAddresses ----
  const chosen = lib.pickAddresses({
    lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    docker0: [{ family: 'IPv4', address: '172.17.0.1', internal: false }],
    wlan0: [
      { family: 'IPv4', address: '192.168.1.50', internal: false },
      { family: 'IPv6', address: 'fe80::1', internal: false }
    ],
    eth0: [{ family: 'IPv4', address: '10.0.0.20', internal: false }],
    usb0: [{ family: 'IPv4', address: '192.168.42.1', internal: false }],
    linklocal: [{ family: 'IPv4', address: '169.254.10.10', internal: false }],
    wlan1: [{ family: 4, address: '192.168.1.50', internal: false }]
  });
  eq(chosen, ['192.168.1.50', '10.0.0.20', '192.168.42.1', '172.17.0.1']);
  eq(lib.pickAddresses({}), []);
  eq(lib.pickAddresses({ eth0: [{ family: 'IPv4', address: '203.0.113.5', internal: false }] }), ['203.0.113.5']);

  console.log('lib.test.js: OK (' + checks + ' checks)');
}

main().catch((err) => { console.error(err); process.exit(1); });
