#!/usr/bin/env node
'use strict';
// Fake luna-send used by tests/browser.test.js: slowly succeeds with a com.example.demo install.
function emit(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('SIGTERM', () => process.exit(0));
(async () => {
  emit({ subscribed: true, returnValue: true });
  await wait(60);
  emit({ statusValue: 35, details: { state: 'ipk parsing', packageId: '' } });
  await wait(60);
  emit({ statusValue: 17, details: { state: 'installing : installing', packageId: 'com.example.demo' } });
  await wait(80);
  emit({ statusValue: 30, details: { state: 'installed', packageId: 'com.example.demo' } });
  await wait(5000);
  process.exit(0);
})();
