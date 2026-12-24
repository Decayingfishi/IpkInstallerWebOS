'use strict';
const zlib = require('zlib');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

function arMember(name, data) {
  if (name.length > 16) throw new Error('name too long');
  const header = (name.padEnd(16) + '0'.padEnd(12) + '0'.padEnd(6) + '0'.padEnd(6) +
    '100644'.padEnd(8) + String(data.length).padEnd(10) + '`\n');
  if (header.length !== 60) throw new Error('bad ar header length');
  const out = [Buffer.from(header, 'ascii'), data];
  if (data.length % 2) out.push(Buffer.from('\n'));
  return Buffer.concat(out);
}

// Builds a small structurally valid webOS IPK. The tar.gz payloads only need the gzip magic for
// the server-side validator; fake luna-send never extracts them.
function makeIpk(opts) {
  const options = Object.assign({}, opts || {});
  const magic = options.magic === false ? 'X<arch>\n' : '!<arch>\n';
  const control = options.controlGzip === false ? Buffer.from('not gzip') : zlib.gzipSync(Buffer.from('control tar placeholder'));
  const data = options.dataGzip === false ? Buffer.from('not gzip') : zlib.gzipSync(Buffer.from('data tar placeholder'));
  const members = [
    arMember('debian-binary', Buffer.from(options.debian === undefined ? '2.0\n' : options.debian)),
    arMember('control.tar.gz', control),
    arMember('data.tar.gz', data)
  ];
  if (options.missing === 'control.tar.gz') members.splice(1, 1);
  if (options.missing === 'data.tar.gz') members.splice(-1, 1);
  const full = Buffer.concat([Buffer.from(magic, 'ascii')].concat(members));
  return options.truncate ? full.slice(0, options.truncate) : full;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'ipkinstaller-test-'));
}

function removeDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* ignore */ }
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + (timeoutMs || 3000);
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for ' + (label || 'condition') + (last ? ': ' + last.message : ''));
}

module.exports = { arMember, makeIpk, sha256, makeTempDir, removeDir, waitFor };
