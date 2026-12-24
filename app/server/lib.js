/* Pure helpers for the Ipk Installer server: upload/IPK validation, installer response parsing,
 * LAN address selection. No HTTP or process state in this file, so tests can import it directly. */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');

const MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
const AR_MAGIC = Buffer.from('!<arch>\n', 'ascii');
const AR_HEADER_SIZE = 60;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Returns a safe display name for an uploaded IPK, or null when the name is unusable.
function sanitizeFilename(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/\\/g, '/').split('/').pop().trim();
  if (!name || name === '.' || name === '..') return null;
  if (/[\x00-\x1f\x7f]/.test(name)) return null;
  if (!/\.ipk$/i.test(name)) return null;
  if (Buffer.byteLength(name, 'utf8') > 200) return null;
  return name;
}

async function readAt(handle, length, position) {
  const out = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const result = await handle.read(out, done, length - done, position + done);
    if (!result.bytesRead) throw new Error('short read');
    done += result.bytesRead;
  }
  return out;
}

// Checks the ar archive structure and the three required IPK members without loading the whole file.
async function validateIpkFile(filePath) {
  let handle;
  try {
    handle = await fs.promises.open(filePath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < AR_MAGIC.length + AR_HEADER_SIZE) {
      return { ok: false, error: 'File is too small to be a webOS IPK.' };
    }

    const magic = await readAt(handle, AR_MAGIC.length, 0);
    if (!magic.equals(AR_MAGIC)) {
      return { ok: false, error: 'Not a webOS IPK (missing ar archive header).' };
    }

    const members = new Map();
    let offset = AR_MAGIC.length;
    while (offset < stat.size) {
      if (offset + AR_HEADER_SIZE > stat.size) {
        return { ok: false, error: 'IPK archive is truncated.' };
      }
      const header = await readAt(handle, AR_HEADER_SIZE, offset);
      if (header.slice(58, 60).toString('ascii') !== '`\n') {
        return { ok: false, error: 'IPK archive has an invalid member header.' };
      }

      const name = header.slice(0, 16).toString('ascii').replace(/\0/g, '').trim().replace(/\/+$/, '');
      const sizeText = header.slice(48, 58).toString('ascii').trim();
      if (!name || !/^\d+$/.test(sizeText)) {
        return { ok: false, error: 'IPK archive has an invalid member header.' };
      }
      const size = Number(sizeText);
      const dataStart = offset + AR_HEADER_SIZE;
      if (!Number.isSafeInteger(size) || dataStart + size > stat.size) {
        return { ok: false, error: 'IPK archive is truncated.' };
      }

      members.set(name, { size, dataStart });
      offset = dataStart + size + (size % 2);
    }

    for (const required of ['debian-binary', 'control.tar.gz', 'data.tar.gz']) {
      if (!members.has(required)) {
        return { ok: false, error: 'IPK is missing ' + required + '.' };
      }
    }

    const debian = members.get('debian-binary');
    if (debian.size < 4 || debian.size > 32) {
      return { ok: false, error: 'IPK has an invalid debian-binary member.' };
    }
    const version = await readAt(handle, debian.size, debian.dataStart);
    if (!/^2\.0\s*$/.test(version.toString('ascii'))) {
      return { ok: false, error: 'Unsupported IPK package format.' };
    }

    for (const tarName of ['control.tar.gz', 'data.tar.gz']) {
      const member = members.get(tarName);
      if (member.size < 2) {
        return { ok: false, error: 'IPK has an empty ' + tarName + '.' };
      }
      const tag = await readAt(handle, 2, member.dataStart);
      if (tag[0] !== 0x1f || tag[1] !== 0x8b) {
        return { ok: false, error: 'IPK ' + tarName + ' is not a gzip archive.' };
      }
    }

    return { ok: true, size: stat.size, members: Array.from(members.keys()) };
  } catch (err) {
    return { ok: false, error: 'Could not read IPK file.' };
  } finally {
    if (handle) {
      try { await handle.close(); } catch (err) { /* ignore close errors */ }
    }
  }
}

// One compact JSON object per line from luna-send -i. Non-JSON lines are ignored.
function parseLunaLine(line) {
  const text = String(line || '').trim();
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return isPlainObject(value) ? value : null;
  } catch (err) {
    return null;
  }
}

const STATUS_LABELS = {
  6: 'Preparing download',
  7: 'Preparing download',
  8: 'Downloading package',
  10: 'Download complete',
  11: 'Preparing install',
  12: 'Requesting installer',
  13: 'Starting install',
  17: 'Installing package',
  27: 'Installing services',
  28: 'Installing services',
  29: 'Services installed',
  32: 'Closing running app',
  33: 'Closing running app',
  34: 'Running app closed',
  35: 'Inspecting package',
  36: 'Parsing package',
  37: 'Package inspected',
  256: 'Installing permissions',
  257: 'Installing permissions',
  258: 'Permissions installed',
  262: 'Reading package info',
  263: 'Reading package info',
  264: 'Package info ready',
  265: 'Finalizing install',
  266: 'Finalizing install',
  267: 'Finalizing install',
  268: 'Verifying package',
  269: 'Verifying package',
  270: 'Verifying package',
  271: 'Verifying package',
  272: 'Verifying package',
  273: 'Package verified'
};

// Turns one appInstallService/dev/install response into progress, success or error.
function describeInstallResponse(res) {
  if (!isPlainObject(res)) return { kind: 'ignore' };
  const details = isPlainObject(res.details) ? res.details : {};
  const statusValue = typeof res.statusValue === 'number' ? res.statusValue : null;
  const stateText = typeof details.state === 'string' ? details.state.trim() : '';

  if (res.returnValue === false) {
    let message = String(res.errorText || '').trim();
    if (!message) message = res.errorCode !== undefined ? 'Installer error ' + res.errorCode : 'Installer rejected the request.';
    return { kind: 'error', message, statusValue, stateText };
  }

  if (details.errorCode !== undefined) {
    const reason = String(details.reason || details.errorText || '').trim();
    const code = String(details.errorCode);
    let message = reason || 'Installation failed';
    if (details.errorCode !== '' && message.indexOf(code) === -1) message += ' (error ' + code + ')';
    return { kind: 'error', message, statusValue, stateText };
  }

  if (statusValue === 22 || statusValue === 23 || statusValue === 24 || /fail|error/i.test(stateText)) {
    const reason = String(details.reason || '').trim();
    const fallback = statusValue === 22 ? 'Installation was cancelled.' : 'Installation failed.';
    return { kind: 'error', message: reason || stateText || fallback, statusValue, stateText };
  }

  if (statusValue === 30) {
    const packageId = details.packageId;
    if (typeof packageId !== 'string' || !packageId) {
      return { kind: 'error', message: 'Installer reported success without a package ID.', statusValue, stateText };
    }
    return { kind: 'success', packageId, statusValue, stateText: stateText || 'installed' };
  }

  if (/^(installed|install_success)$/i.test(stateText)) {
    const packageId = typeof details.packageId === 'string' ? details.packageId : '';
    return { kind: 'success', packageId, statusValue, stateText };
  }

  const message = stateText || (statusValue !== null && STATUS_LABELS[statusValue]) || 'Installing…';
  const packageId = typeof details.packageId === 'string' ? details.packageId : '';
  return { kind: 'progress', message, statusValue, stateText, packageId };
}

// Non-internal IPv4 addresses, with Wi-Fi/Ethernet first and virtual adapters last.
function pickAddresses(interfaces) {
  const found = [];
  const addrs = interfaces || {};
  Object.keys(addrs).forEach((name) => {
    (addrs[name] || []).forEach((entry) => {
      if (!entry || (entry.family !== 'IPv4' && entry.family !== 4) || entry.internal) return;
      const ip = entry.address;
      if (!net.isIPv4(ip) || ip === '0.0.0.0' || /^169\.254\./.test(ip)) return;
      let score = 0;
      if (/^(wlan|wl|wifi|eth|en)/i.test(name)) score += 10;
      if (/^(usb|rndis)/i.test(name)) score -= 5;
      if (/^(docker|br-|veth|virbr|tun|tap)/i.test(name)) score -= 20;
      if (/^192\.168\./.test(ip)) score += 3;
      else if (/^10\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) score += 2;
      found.push({ address: ip, iface: name, score });
    });
  });
  found.sort((a, b) => (b.score - a.score) || a.iface.localeCompare(b.iface) || a.address.localeCompare(b.address));
  const seen = new Set();
  const out = [];
  found.forEach((item) => {
    if (seen.has(item.address)) return;
    seen.add(item.address);
    out.push(item.address);
  });
  return out;
}

// Six-digit upload PIN. Never repeats the previous PIN so a refresh is visible on the TV.
function generatePin(previous) {
  let pin;
  do {
    pin = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  } while (pin === previous);
  return pin;
}

module.exports = {
  MAX_UPLOAD_BYTES,
  AR_MAGIC,
  generatePin,
  sanitizeFilename,
  validateIpkFile,
  parseLunaLine,
  describeInstallResponse,
  pickAddresses
};
