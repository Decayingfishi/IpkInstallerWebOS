/* Ipk Installer TV UI — controls the bundled Node upload server through Homebrew Channel exec. */
(function () {
  'use strict';

  const B = window.IpkInstallerBackend;
  const HBC_SERVICE = 'luna://org.webosbrew.hbchannel.service';
  const HBC_TIMEOUT_MS = 20000;
  const POLL_MS = 1500;
  const KEY = { left: 37, up: 38, right: 39, down: 40, ok: 13, back: 461, esc: 27 };
  const MAX_TOAST = 600;

  const byId = (id) => document.getElementById(id);
  const els = {
    rootCard: byId('root-card'), rootTitle: byId('root-title'), rootSub: byId('root-sub'),
    pinCard: byId('pin-card'), pinValue: byId('pin-value'),
    card: byId('server-card'), headline: byId('server-headline'), sub: byId('server-sub'),
    connectArea: byId('connect-area'), qr: byId('qr'), urlMain: byId('url-main'),
    altWrap: byId('alt-wrap'), urlAlt: byId('url-alt'), hint: byId('server-hint'),
    installEmpty: byId('install-empty'), installBox: byId('install-box'), installState: byId('install-state'),
    installFile: byId('install-file'), installMsg: byId('install-msg'), installMeta: byId('install-meta'),
    btnStart: byId('btn-start'), btnStop: byId('btn-stop'), btnPin: byId('btn-pin'),
    btnRefresh: byId('btn-refresh'), btnExit: byId('btn-exit'), toast: byId('toast')
  };

  if (window.qrcode && window.qrcode.stringToBytesFuncs && window.qrcode.stringToBytesFuncs['UTF-8']) {
    window.qrcode.stringToBytes = window.qrcode.stringToBytesFuncs['UTF-8'];
  }

  const state = {
    connected: false,
    rootChecked: false,
    isRoot: false,
    uid: null,
    running: false,
    status: null,
    statusError: '',
    startFailure: '',
    cardKind: '',
    busy: false,
    polling: false,
    viewOverride: null,
    autoStartTried: false,
    userStopped: false,
    lastConnError: ''
  };

  let lastQrUrl = '';
  let toastTimer = null;

  function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

  function toast(message, kind) {
    let text = String(message || 'Something went wrong.').trim();
    if (text.length > MAX_TOAST) text = text.slice(0, MAX_TOAST) + '…';
    els.toast.textContent = text;
    els.toast.className = 'toast show' + (kind === 'error' ? ' error' : '');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      els.toast.className = 'toast' + (kind === 'error' ? ' error' : '');
    }, kind === 'error' ? 5600 : 3200);
  }

  function humanSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    const units = ['KB', 'MB', 'GB'];
    let value = n;
    let i = -1;
    do { value /= 1024; i++; } while (value >= 1024 && i < units.length - 1);
    return (value >= 100 ? value.toFixed(0) : value.toFixed(1)) + ' ' + units[i];
  }

  // ---------- Homebrew Channel transport ----------
  function execRaw(command) {
    return new Promise((resolve, reject) => {
      if (!window.webOS || !window.webOS.service || typeof window.PalmServiceBridge === 'undefined') {
        const err = new Error('Homebrew Channel service is not available here. Open this app on the TV.');
        err.kind = 'noenv';
        reject(err);
        return;
      }
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        const err = new Error('Homebrew Channel did not respond in time.');
        err.kind = 'timeout';
        reject(err);
      }, HBC_TIMEOUT_MS);
      const finish = (fn, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        fn(value);
      };
      try {
        window.webOS.service.request(HBC_SERVICE, {
          method: 'exec',
          parameters: { command: command },
          onSuccess: (res) => finish(resolve, res || {}),
          onFailure: (res) => {
            const payload = res || {};
            const stderr = String(payload.stderrString || '').trim();
            const raw = String(payload.errorText || '').trim();
            let msg = stderr;
            if (!msg) {
              if (/maxBuffer/i.test(raw)) msg = 'The response was too large for Homebrew Channel (1 MB limit).';
              else if (/command timed out|ETIMEDOUT/i.test(raw)) msg = 'The command timed out.';
              else if (/^Command failed:/i.test(raw)) msg = 'Command failed without an error message.';
              else msg = raw || 'Command failed.';
            }
            const err = new Error(msg);
            err.remote = true;
            err.payload = payload;
            finish(reject, err);
          }
        });
      } catch (e) {
        finish(reject, e);
      }
    });
  }

  const isServiceMissing = (err) => /service does not exist/i.test(err.message || '');
  const isReadTransient = (err) => isServiceMissing(err) || /message status unknown|no response|not connected|did not respond in time/i.test(err.message || '');

  async function runCmd(command, opts) {
    const mutating = !!(opts && opts.mutating);
    const maxAttempts = mutating ? 2 : 4;
    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await execRaw(command);
      } catch (err) {
        lastErr = err;
        if (err.kind === 'noenv' || attempt === maxAttempts) break;
        if (mutating ? !isServiceMissing(err) : !isReadTransient(err)) break;
        await sleep(attempt * 600);
      }
    }
    throw lastErr;
  }

  // ---------- root status ----------
  function setRootStatus(kind, title, sub) {
    state.cardKind = kind;
    els.rootCard.className = 'root-card ' + kind;
    els.rootTitle.textContent = title;
    els.rootSub.textContent = sub;
  }

  function applyRootCardFromState() {
    if (state.isRoot) setRootStatus('ok', 'Root access ready', 'uid 0 · Homebrew Channel exec');
    else setRootStatus('warn', 'Not running as root', 'uid ' + state.uid + ' · root is required to install IPKs');
  }

  async function probeRoot(silent) {
    if (!silent) setRootStatus('checking', 'Connecting…', 'Checking Homebrew Channel');
    try {
      const res = await runCmd(B.buildProbe());
      const uid = parseInt(String(res.stdoutString || '').trim(), 10);
      if (!isFinite(uid)) throw new Error('Unexpected response from Homebrew Channel.');
      state.uid = uid;
      state.isRoot = uid === 0;
      state.connected = true;
      state.rootChecked = true;
      applyRootCardFromState();
      return true;
    } catch (err) {
      state.connected = false;
      state.rootChecked = true;
      state.lastConnError = err.message || 'Unknown error';
      setRootStatus('error', 'Homebrew Channel offline', state.lastConnError);
      return false;
    }
  }

  // ---------- render ----------
  function setHint(text) {
    els.hint.textContent = text || '';
    els.hint.hidden = !text;
  }

  function renderQr(url) {
    const target = url || '';
    if (target === lastQrUrl) return;
    lastQrUrl = target;
    els.qr.replaceChildren();
    if (!target || typeof window.qrcode !== 'function') return;
    try {
      const qr = window.qrcode(0, 'M');
      qr.addData(target);
      qr.make();
      els.qr.innerHTML = qr.createSvgTag({ scalable: true, margin: 16, alt: 'QR code for ' + target });
    } catch (err) {
      els.qr.replaceChildren();
    }
  }

  function renderPin(view) {
    const status = state.status;
    const pin = view === 'running' && status && !state.statusError &&
      typeof status.pin === 'string' && /^\d{6}$/.test(status.pin) ? status.pin : '';
    if (pin) {
      els.pinValue.textContent = pin.slice(0, 3) + ' ' + pin.slice(3);
      els.pinValue.setAttribute('aria-label', 'Upload PIN ' + pin);
      els.pinCard.classList.add('active');
    } else {
      els.pinValue.textContent = '------';
      els.pinValue.setAttribute('aria-label', 'No PIN while server is stopped');
      els.pinCard.classList.remove('active');
    }
  }

  function renderView() {
    const offline = !state.connected || state.cardKind === 'error';
    let view;
    if (offline) view = 'offline';
    else if (!state.isRoot) view = 'noroot';
    else if (state.viewOverride) view = state.viewOverride;
    else if (state.running) view = 'running';
    else view = 'stopped';

    renderPin(view);
    els.card.className = 'server-card view-' + view;
    els.connectArea.hidden = true;
    const hasUrl = view === 'running' && state.status && !state.statusError &&
      Array.isArray(state.status.addresses) && state.status.addresses.length > 0;
    if (!hasUrl) renderQr('');

    if (view === 'offline') {
      els.headline.textContent = 'Homebrew Channel is offline';
      els.sub.textContent = state.lastConnError || 'Could not reach Homebrew Channel.';
      setHint('Open Homebrew Channel in root mode, then press Refresh. Ipk Installer needs its exec service to start the server.');
      return;
    }
    if (view === 'noroot') {
      els.headline.textContent = 'Root access required';
      els.sub.textContent = 'Homebrew Channel is running as uid ' + state.uid + '.';
      setHint('Ipk Installer must run as root to listen on the network and install packages. Elevate Homebrew Channel, then press Refresh.');
      return;
    }
    if (view === 'starting') {
      els.headline.textContent = 'Starting server…';
      els.sub.textContent = 'Launching the local upload server on the TV.';
      setHint('');
      return;
    }
    if (view === 'stopping') {
      els.headline.textContent = 'Stopping server…';
      els.sub.textContent = 'Shutting down the local upload server.';
      setHint('');
      return;
    }
    if (view === 'stopped') {
      els.headline.textContent = 'Server is stopped';
      els.sub.textContent = 'Start the server to make the upload page available on your network.';
      setHint(state.startFailure || 'Press Start server. Then open the address shown here on a phone or computer on the same Wi-Fi or LAN.');
      return;
    }

    // view === 'running'
    const status = state.status;
    const port = status && Number.isInteger(Number(status.port)) ? Number(status.port) : 8080;
    const addresses = status && Array.isArray(status.addresses) ? status.addresses.filter((a) => typeof a === 'string' && a) : [];
    els.headline.textContent = 'Server is running';
    if (state.statusError || !status) {
      els.sub.textContent = 'The server process is alive, but its status could not be read.';
      setHint(state.statusError || 'Press Stop server, then Start server to recover.');
      return;
    }
    if (!addresses.length) {
      els.sub.textContent = 'Connect the TV to Wi-Fi or Ethernet to get a LAN address.';
      setHint('The server is running on port ' + port + ', but the TV has no LAN IPv4 address yet. This screen refreshes automatically.');
      return;
    }

    els.sub.textContent = 'Open this address on a phone or computer connected to the same Wi-Fi or LAN.';
    els.connectArea.hidden = false;
    const urls = addresses.map((address) => 'http://' + (address.indexOf(':') !== -1 ? '[' + address + ']' : address) + ':' + port);
    els.urlMain.textContent = urls[0];
    renderQr(urls[0]);

    els.urlAlt.replaceChildren();
    if (urls.length > 1) {
      urls.slice(1).forEach((url) => {
        const row = document.createElement('div');
        row.className = 'alt-url';
        row.textContent = url;
        els.urlAlt.appendChild(row);
      });
      els.altWrap.hidden = false;
    } else {
      els.altWrap.hidden = true;
    }
    setHint('');
  }

  function renderInstall() {
    const status = state.status;
    const job = status && status.install && typeof status.install === 'object' ? status.install : null;
    if (!job) {
      if (status && status.busy) {
        els.installEmpty.hidden = true;
        els.installBox.hidden = false;
        els.installBox.className = 'install-box working';
        els.installState.textContent = 'Uploading…';
        els.installFile.textContent = '';
        els.installFile.hidden = true;
        els.installMsg.textContent = 'A file is being sent to the TV.';
        els.installMeta.textContent = '';
        return;
      }
      els.installBox.hidden = true;
      els.installEmpty.hidden = false;
      return;
    }

    const kind = job.state === 'success' ? 'success' : job.state === 'error' ? 'error' : 'working';
    els.installEmpty.hidden = true;
    els.installBox.hidden = false;
    els.installBox.className = 'install-box ' + kind;
    els.installState.textContent = kind === 'success' ? 'Installed' : kind === 'error' ? 'Install failed' : 'Installing…';

    const fileParts = [];
    if (job.filename) fileParts.push(job.filename);
    if (job.size) fileParts.push(humanSize(job.size));
    els.installFile.textContent = fileParts.join(' · ');
    els.installFile.hidden = !fileParts.length;
    els.installMsg.textContent = job.message || (kind === 'working' ? 'Installing package…' : '');

    const meta = [];
    if (job.packageId) meta.push('Package: ' + job.packageId);
    if (typeof job.statusValue === 'number') meta.push('Status: ' + job.statusValue);
    els.installMeta.textContent = meta.join(' · ');
  }

  function updateControls() {
    const offline = !state.connected || state.cardKind === 'error';
    const busy = state.busy || !!state.viewOverride;
    els.btnStart.disabled = offline || !state.isRoot || busy || state.running;
    els.btnStop.disabled = offline || !state.isRoot || busy || !state.running;
    els.btnPin.disabled = offline || !state.isRoot || busy || !state.running;
    els.btnRefresh.disabled = state.busy;
    els.btnExit.disabled = false;
  }

  function render() {
    renderView();
    renderInstall();
    updateControls();
  }

  function buttonList() {
    return [els.btnStart, els.btnStop, els.btnPin, els.btnRefresh, els.btnExit];
  }

  function focusableButtons() {
    return buttonList().filter((button) => !button.disabled && button.getClientRects().length > 0);
  }

  function preferredButton() {
    if (!els.btnStart.disabled) return els.btnStart;
    if (!els.btnStop.disabled) return els.btnRefresh;
    if (!els.btnRefresh.disabled) return els.btnRefresh;
    return els.btnExit;
  }

  function ensureFocus() {
    const active = document.activeElement;
    if (active && buttonList().indexOf(active) !== -1 && !active.disabled && active.getClientRects().length > 0) return;
    const target = preferredButton();
    if (target) target.focus({ preventScroll: true });
  }

  function focusPreferred() {
    const target = preferredButton();
    if (target) target.focus({ preventScroll: true });
  }

  // ---------- server status and lifecycle ----------
  let pollInFlight = null;

  function pollStatus() {
    if (pollInFlight) return pollInFlight;
    state.polling = true;
    pollInFlight = (async () => {
      try {
        const res = await runCmd(B.buildStatusCommand());
        const parsed = B.parseStatusOutput(res.stdoutString || '');
        state.connected = true;
        if (state.cardKind === 'error') applyRootCardFromState();
        state.running = parsed.running;
        state.status = parsed.running ? parsed.status : null;
        state.statusError = parsed.error || '';
        if (!parsed.running) state.startFailure = '';
      } catch (err) {
        state.connected = false;
        state.running = false;
        state.status = null;
        state.statusError = '';
        state.lastConnError = err.message || 'Unknown error';
        setRootStatus('error', 'Homebrew Channel offline', state.lastConnError);
      } finally {
        state.polling = false;
        pollInFlight = null;
        render();
      }
    })();
    return pollInFlight;
  }

  // Mutating actions must not reuse a status poll that started before the command ran.
  async function pollStatusFresh() {
    if (pollInFlight) {
      try { await pollInFlight; } catch (err) { /* handled inside pollStatus */ }
    }
    return pollStatus();
  }

  async function startServer(auto) {
    if (state.busy) return;
    state.busy = true;
    state.viewOverride = 'starting';
    state.startFailure = '';
    state.userStopped = false;
    render();
    ensureFocus();

    let startedOk = false;
    let failure = '';
    try {
      const res = await runCmd(B.buildStartCommand(), { mutating: true });
      const parsed = B.parseStartOutput(res.stdoutString || '');
      if (!parsed.ok) {
        throw new Error(String(res.stderrString || '').trim() || 'Unexpected response from the start command.');
      }
      await sleep(500);
      await pollStatusFresh();
      if (state.running) {
        startedOk = true;
      } else {
        let log = '';
        try {
          const logRes = await runCmd(B.buildLogCommand());
          log = String(logRes.stdoutString || '').trim();
        } catch (err) { /* use the generic message */ }
        failure = log || 'The server process exited right after starting.';
      }
    } catch (err) {
      failure = err && err.message ? err.message : 'Could not start server.';
    } finally {
      state.busy = false;
      state.viewOverride = null;
      state.autoStartTried = true;
      if (!startedOk) state.startFailure = failure;
      render();
      focusPreferred();
    }
    if (startedOk) {
      if (!auto) toast('Server started.');
    } else {
      toast('Could not start server: ' + state.startFailure, 'error');
    }
  }

  async function refreshPin() {
    if (state.busy) return;
    const oldPin = state.status && typeof state.status.pin === 'string' ? state.status.pin : '';
    state.busy = true;
    render();
    ensureFocus();

    let changed = false;
    let failure = '';
    try {
      const res = await runCmd(B.buildPinRefreshCommand(), { mutating: true });
      const parsed = B.parseRefreshOutput(res.stdoutString || '');
      if (!parsed.ok) {
        failure = String(res.stderrString || '').trim() || 'Unexpected response from the PIN refresh command.';
      } else {
        // The server writes the new PIN to its state file asynchronously; wait for it to change.
        for (let attempt = 0; attempt < 15; attempt++) {
          await sleep(150);
          await pollStatusFresh();
          if (!state.connected) { failure = 'Lost connection to Homebrew Channel.'; break; }
          if (!state.running) { failure = 'The server stopped.'; break; }
          const pin = state.status && typeof state.status.pin === 'string' ? state.status.pin : '';
          if (pin && pin !== oldPin) { changed = true; break; }
        }
        if (!changed && !failure) failure = 'The PIN did not change. Try again.';
      }
    } catch (err) {
      failure = err && err.message ? err.message : 'Could not refresh PIN.';
    } finally {
      state.busy = false;
      render();
      focusPreferred();
    }
    if (changed) toast('PIN refreshed. The old PIN no longer works.');
    else toast('Could not refresh PIN: ' + failure, 'error');
  }

  async function stopServer() {
    if (state.busy) return;
    state.busy = true;
    state.viewOverride = 'stopping';
    state.userStopped = true;
    render();
    ensureFocus();

    let stoppedOk = false;
    let failure = 'The server is still running.';
    try {
      await runCmd(B.buildStopCommand(), { mutating: true });
      await sleep(150);
      await pollStatusFresh();
      if (!state.running) stoppedOk = true;
    } catch (err) {
      failure = err && err.message ? err.message : 'Could not stop server.';
    } finally {
      state.busy = false;
      state.viewOverride = null;
      render();
      focusPreferred();
    }
    if (stoppedOk) toast('Server stopped.');
    else toast('Could not stop server: ' + failure, 'error');
  }

  async function refresh() {
    if (state.busy) return;
    state.busy = true;
    updateControls();
    try {
      const online = await probeRoot(false);
      if (online) await pollStatusFresh();
    } finally {
      state.busy = false;
      render();
      focusPreferred();
    }
  }

  // Runs every POLL_MS while the app is open. Also keeps Homebrew Channel's service from idling out.
  async function tick() {
    if (state.busy || state.polling || document.hidden) return;
    if (!state.connected) {
      const online = await probeRoot(true);
      if (!online) {
        render();
        ensureFocus();
        return;
      }
    }
    await pollStatus();
    if (state.connected && state.isRoot && !state.running && !state.autoStartTried && !state.userStopped) {
      await startServer(true);
      return;
    }
    render();
    ensureFocus();
  }

  function goBack() {
    if (state.busy) return;
    if (window.webOS && typeof window.webOS.platformBack === 'function' && window.PalmSystem && typeof window.PalmSystem.platformBack === 'function') {
      window.webOS.platformBack();
    } else {
      toast('Back exits the app on the TV. The server keeps running.');
    }
  }

  function eventKeyCode(e) {
    if (e.keyCode) return e.keyCode;
    const map = { Escape: 27, Enter: 13, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
    return map[e.key] || 0;
  }

  function handleKey(e) {
    const key = eventKeyCode(e);
    if (!key) return;
    if (key === KEY.back || key === KEY.esc) {
      e.preventDefault();
      goBack();
      return;
    }
    if (key === KEY.left || key === KEY.up || key === KEY.right || key === KEY.down) {
      e.preventDefault();
      const list = focusableButtons();
      if (!list.length) return;
      const current = list.indexOf(document.activeElement);
      const step = key === KEY.left || key === KEY.up ? -1 : 1;
      if (current < 0) list[0].focus({ preventScroll: true });
      else list[(current + step + list.length) % list.length].focus({ preventScroll: true });
      return;
    }
    if (key === KEY.ok) {
      const active = document.activeElement;
      if (active && active.tagName === 'BUTTON' && !active.disabled) {
        e.preventDefault();
        active.click();
      }
    }
  }

  function bindEvents() {
    els.btnStart.addEventListener('click', () => { startServer(false); });
    els.btnStop.addEventListener('click', () => { stopServer(); });
    els.btnPin.addEventListener('click', () => { refreshPin(); });
    els.btnRefresh.addEventListener('click', () => { refresh(); });
    els.btnExit.addEventListener('click', goBack);
    document.addEventListener('keydown', handleKey);
  }

  async function init() {
    bindEvents();
    render();
    ensureFocus();

    const online = await probeRoot(false);
    if (online) {
      await pollStatusFresh();
      if (!state.running && state.isRoot && !state.autoStartTried && !state.userStopped) {
        state.autoStartTried = true;
        await startServer(true);
      }
    }
    render();
    focusPreferred();
    setInterval(tick, POLL_MS);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
