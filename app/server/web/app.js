(function () {
  'use strict';

  var tokenMeta = document.querySelector('meta[name="ipkinstaller-token"]');
  var TOKEN = tokenMeta ? tokenMeta.getAttribute('content') || '' : '';
  var byId = function (id) { return document.getElementById(id); };
  var els = {
    drop: byId('drop'), file: byId('file'), dropTitle: byId('drop-title'), dropSub: byId('drop-sub'),
    pin: byId('pin'),
    fileRow: byId('file-row'), fileName: byId('file-name'), fileSize: byId('file-size'),
    upload: byId('upload'), error: byId('error'),
    statusCard: byId('status-card'), statusTitle: byId('status-title'), statusMessage: byId('status-message'),
    bar: byId('bar'), barFill: byId('bar-fill'), statusMeta: byId('status-meta')
  };

  var state = {
    file: null,
    pin: '',
    uploading: false,
    status: null,
    maxBytes: 256 * 1024 * 1024,
    pollTimer: null
  };

  function normalizePin(value) {
    return String(value == null ? '' : value).replace(/\D/g, '').slice(0, 6);
  }

  function humanSize(bytes) {
    var n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    var units = ['KB', 'MB', 'GB'];
    var value = n;
    var i = -1;
    do { value /= 1024; i++; } while (value >= 1024 && i < units.length - 1);
    return (value >= 100 ? value.toFixed(0) : value.toFixed(1)) + ' ' + units[i];
  }

  function setError(message) {
    if (!message) {
      els.error.hidden = true;
      els.error.textContent = '';
      return;
    }
    els.error.textContent = message;
    els.error.hidden = false;
  }
  function clearError() { setError(''); }

  function isInstalling(install) {
    return !!(install && install.state === 'installing');
  }
  function isLocked() {
    return state.uploading || !!(state.status && (state.status.busy || isInstalling(state.status.install)));
  }

  function updateDropText() {
    els.dropTitle.textContent = state.file ? 'Choose a different .ipk file' : 'Choose an .ipk file';
    els.dropSub.textContent = 'or drop it here · up to ' + Math.round(state.maxBytes / 1048576) + ' MB';
  }

  function renderFile() {
    updateDropText();
    if (!state.file) {
      els.fileRow.hidden = true;
      els.fileName.textContent = '';
      els.fileSize.textContent = '';
    } else {
      els.fileName.textContent = state.file.name;
      els.fileSize.textContent = humanSize(state.file.size);
      els.fileRow.hidden = false;
    }
    syncControls();
  }

  function syncControls() {
    var locked = isLocked();
    els.drop.classList.toggle('disabled', locked);
    els.file.disabled = locked;
    els.upload.disabled = locked || !state.file || state.pin.length !== 6;
    els.upload.textContent = state.uploading ? 'Uploading…' : locked ? 'Installing…' : 'Upload & install';
  }

  function pickFile(file) {
    clearError();
    if (!file) {
      state.file = null;
      renderFile();
      return;
    }
    if (!/\.ipk$/i.test(file.name)) {
      state.file = null;
      els.file.value = '';
      setError('Choose a file ending in .ipk.');
      renderFile();
      return;
    }
    if (!(file.size > 0)) {
      state.file = null;
      els.file.value = '';
      setError('That file is empty.');
      renderFile();
      return;
    }
    if (file.size > state.maxBytes) {
      state.file = null;
      els.file.value = '';
      setError('That IPK is too large (limit ' + Math.round(state.maxBytes / 1048576) + ' MB).');
      renderFile();
      return;
    }
    state.file = file;
    renderFile();
  }

  function showCard(kind, title, message, barMode, barPercent, meta) {
    els.statusCard.hidden = false;
    els.statusCard.className = 'card status-card' + (kind ? ' ' + kind : '');
    els.statusTitle.textContent = title;
    els.statusMessage.textContent = message || '';
    els.bar.className = 'bar' + (barMode ? ' ' + barMode : '');
    els.barFill.style.width = barMode === 'determinate' ? Math.max(0, Math.min(100, Number(barPercent) || 0)) + '%' : '';
    els.statusMeta.textContent = meta || '';
  }

  function renderInstall(install) {
    if (!install) {
      els.statusCard.hidden = true;
      return;
    }
    var meta = [];
    if (install.filename) meta.push(install.filename);
    if (install.size) meta.push(humanSize(install.size));
    if (install.packageId) meta.push('Package: ' + install.packageId);
    if (typeof install.statusValue === 'number') meta.push('Status: ' + install.statusValue);
    var metaText = meta.join(' · ');

    if (install.state === 'installing') {
      showCard('working', 'Installing…', install.message || 'Installing package…', 'indeterminate', null, metaText);
    } else if (install.state === 'success') {
      showCard('success', 'Installed', install.message || 'The app was installed on the TV.', 'success', null, metaText);
    } else {
      showCard('error', 'Install failed', install.message || 'The TV could not install this package.', 'error', null, metaText);
    }
  }

  function applyStatus(status) {
    state.status = status && typeof status === 'object' ? status : {};
    if (typeof state.status.maxUploadBytes === 'number' && state.status.maxUploadBytes > 0) {
      state.maxBytes = state.status.maxUploadBytes;
    }
    updateDropText();
    if (state.uploading) {
      syncControls();
      return;
    }

    var install = state.status.install;
    if (state.status.busy && !isInstalling(install)) {
      showCard('working', 'Waiting for installer…', 'Another upload or installation is in progress on the TV. This page will update when it finishes.', 'indeterminate', null, '');
    } else if (install) {
      renderInstall(install);
    } else {
      els.statusCard.hidden = true;
    }

    syncControls();
    if (isLocked()) schedulePoll(500);
  }

  var pollStatus = async function () {
    state.pollTimer = null;
    try {
      var res = await fetch('/api/status', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var data = await res.json();
      applyStatus(data);
    } catch (err) {
      if (isLocked() && (state.status.busy || isInstalling(state.status.install))) {
        showCard('working', 'Reconnecting…', 'Connection to the TV was lost. Retrying — the install may still finish.', 'indeterminate', null, '');
        schedulePoll(1500);
      } else {
        setError('Could not reach the TV server. Check that the TV is still on the same network.');
        syncControls();
      }
    }
  };

  function schedulePoll(delay) {
    if (state.pollTimer) return;
    state.pollTimer = setTimeout(function () {
      state.pollTimer = null;
      pollStatus();
    }, delay);
  }

  async function refreshNow() {
    if (state.uploading) return;
    try {
      var res = await fetch('/api/status', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      applyStatus(await res.json());
    } catch (err) {
      if (!isLocked()) setError('Could not reach the TV server.');
    }
  }

  function uploadFile() {
    if (state.uploading || !state.file) return;
    if (state.pin.length !== 6) {
      setError('Enter the 6-digit PIN shown at the top of the TV.');
      els.pin.focus();
      return;
    }
    if (state.status && (state.status.busy || isInstalling(state.status.install))) {
      setError('Another upload or installation is already in progress. Wait for it to finish.');
      return;
    }
    clearError();
    var file = state.file;
    var name = file.name;
    state.uploading = true;
    syncControls();
    showCard('working', 'Uploading ' + name, 'Starting upload…', 'determinate', 0, humanSize(file.size));

    var xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/install?name=' + encodeURIComponent(name), true);
    xhr.setRequestHeader('X-Ipkinstaller-Token', TOKEN);
    xhr.setRequestHeader('X-Ipkinstaller-Pin', state.pin);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');

    xhr.upload.onprogress = function (event) {
      if (!event.lengthComputable) return;
      var percent = Math.min(100, Math.round((event.loaded / event.total) * 100));
      showCard(
        'working',
        'Uploading ' + name,
        percent >= 100 ? 'Upload complete. Waiting for the TV to verify the package…' : 'Sending the package to the TV…',
        'determinate', percent,
        humanSize(event.loaded) + ' / ' + humanSize(event.total)
      );
    };
    xhr.upload.onload = function () {
      showCard('working', 'Uploading ' + name, 'Upload complete. Waiting for the TV to verify the package…', 'determinate', 100, humanSize(file.size));
    };

    xhr.onload = function () {
      state.uploading = false;
      var data = null;
      try { data = JSON.parse(xhr.responseText); } catch (err) { data = null; }
      if (xhr.status === 202 && data && data.install) {
        state.status = { busy: true, install: data.install };
        renderInstall(data.install);
        syncControls();
        schedulePoll(200);
        return;
      }
      var message = data && data.error ? data.error : ('Upload failed (HTTP ' + xhr.status + ').');
      if (data && data.code === 'bad-token') message += ' Reload this page and try again.';
      setError(message);
      showCard('error', 'Upload failed', message, 'error', null, '');
      if (data && (data.code === 'bad-pin' || data.code === 'pin-locked')) {
        els.pin.focus();
        els.pin.select();
      }
      syncControls();
      schedulePoll(400);
    };
    xhr.onerror = function () {
      state.uploading = false;
      setError('Upload failed: the connection to the TV was lost.');
      showCard('error', 'Upload failed', 'The connection to the TV was lost.', 'error', null, '');
      syncControls();
      schedulePoll(1000);
    };
    xhr.onabort = xhr.onerror;
    xhr.send(file);
  }

  els.file.addEventListener('change', function () {
    pickFile(els.file.files && els.file.files[0] ? els.file.files[0] : null);
  });
  els.pin.addEventListener('input', function () {
    var normalized = normalizePin(els.pin.value);
    if (els.pin.value !== normalized) els.pin.value = normalized;
    state.pin = normalized;
    if (!els.error.hidden) clearError();
    syncControls();
  });
  els.upload.addEventListener('click', uploadFile);

  ['dragenter', 'dragover'].forEach(function (name) {
    els.drop.addEventListener(name, function (event) {
      event.preventDefault();
      if (!isLocked()) els.drop.classList.add('dragover');
    });
  });
  els.drop.addEventListener('dragleave', function () {
    els.drop.classList.remove('dragover');
  });
  els.drop.addEventListener('drop', function (event) {
    event.preventDefault();
    els.drop.classList.remove('dragover');
    if (isLocked()) return;
    var files = event.dataTransfer && event.dataTransfer.files;
    if (files && files.length) pickFile(files[0]);
  });

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) refreshNow();
  });

  updateDropText();
  renderFile();
  refreshNow();
})();
