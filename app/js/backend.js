/* Ipk Installer TV-side backend helpers: builds Homebrew Channel exec commands and parses their output.
 * No DOM / Node dependencies. */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.IpkInstallerBackend = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var APP_ID = 'org.homebrew.ipkinstaller';
  var DEFAULTS = {
    port: 8080,
    nodePath: '/usr/bin/node',
    statePath: '/tmp/ipkinstaller-status.json',
    pidPath: '/tmp/ipkinstaller.pid',
    logPath: '/tmp/ipkinstaller.log',
    tmpDir: '/tmp',
    appRoots: [
      '/media/developer/apps/usr/palm/applications/' + APP_ID,
      '/media/cryptofs/apps/usr/palm/applications/' + APP_ID,
      '/usr/palm/applications/' + APP_ID
    ]
  };

  // BusyBox is always present on webOS; _bb keeps applet use explicit and falls back to PATH.
  var BB = '_bb() { if command -v busybox >/dev/null 2>&1; then busybox "$@"; elif [ -x /bin/busybox ]; then /bin/busybox "$@"; else "$@"; fi; }; ';

  function q(s) {
    return "'" + String(s).replace(/'/g, "'\\''") + "'";
  }

  function config(overrides) {
    var o = overrides || {};
    var port = Number(o.port);
    if (!isFinite(port) || Math.floor(port) !== port || port < 0 || port > 65535) port = DEFAULTS.port;
    return {
      port: port,
      nodePath: typeof o.nodePath === 'string' ? o.nodePath : DEFAULTS.nodePath,
      statePath: typeof o.statePath === 'string' ? o.statePath : DEFAULTS.statePath,
      pidPath: typeof o.pidPath === 'string' ? o.pidPath : DEFAULTS.pidPath,
      logPath: typeof o.logPath === 'string' ? o.logPath : DEFAULTS.logPath,
      tmpDir: typeof o.tmpDir === 'string' ? o.tmpDir : DEFAULTS.tmpDir,
      appRoots: Array.isArray(o.appRoots) && o.appRoots.length ? o.appRoots.slice() : DEFAULTS.appRoots.slice()
    };
  }

  function buildProbe() {
    return BB + '_bb id -u';
  }

  // Reads the PID file, checks the process is alive, then prints "RUNNING <pid>" followed by
  // the server's status JSON, or just "STOPPED".
  function buildStatusCommand(overrides) {
    var c = config(overrides);
    return BB +
      'PIDF=' + q(c.pidPath) + '; STATE=' + q(c.statePath) + '; ' +
      'pid=; [ -f "$PIDF" ] && pid=$(cat "$PIDF" 2>/dev/null); ' +
      'case "$pid" in ""|*[!0-9]*) pid=;; esac; ' +
      'if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then ' +
        'printf "RUNNING %s\\n" "$pid"; ' +
        'if [ -f "$STATE" ]; then cat "$STATE" 2>/dev/null; fi; ' +
      'else printf "STOPPED\\n"; fi';
  }

  // Starts the bundled Node server detached (HBC exec must be running as root).
  function buildStartCommand(overrides) {
    var c = config(overrides);
    var roots = c.appRoots.map(q).join(' ');
    var logArgs = '--port ' + c.port +
      ' --state ' + q(c.statePath) +
      ' --pid-file ' + q(c.pidPath) +
      ' --tmp-dir ' + q(c.tmpDir);
    return BB +
      'NODE=' + q(c.nodePath) + '; PIDF=' + q(c.pidPath) + '; STATE=' + q(c.statePath) + '; LOG=' + q(c.logPath) + '; ' +
      '[ -x "$NODE" ] || { echo "Node.js was not found at $NODE." >&2; exit 1; }; ' +
      'DIR=; for d in ' + roots + '; do [ -f "$d/server/server.js" ] && { DIR="$d"; break; }; done; ' +
      '[ -n "$DIR" ] || { echo "Bundled server files were not found. Reinstall Ipk Installer." >&2; exit 1; }; ' +
      'if [ -f "$PIDF" ]; then ' +
        'pid=$(cat "$PIDF" 2>/dev/null); ' +
        'case "$pid" in ""|*[!0-9]*) pid=;; esac; ' +
        'if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo "RUNNING $pid"; exit 0; fi; ' +
      'fi; ' +
      'rm -f "$PIDF" "$STATE"; ' +
      'if command -v nohup >/dev/null 2>&1; then ' +
        'nohup "$NODE" "$DIR/server/server.js" ' + logArgs + ' > "$LOG" 2>&1 </dev/null & child=$!; ' +
      'else ' +
        '"$NODE" "$DIR/server/server.js" ' + logArgs + ' > "$LOG" 2>&1 </dev/null & child=$!; ' +
      'fi; ' +
      'printf "%s\\n" "$child" > "$PIDF"; ' +
      'echo "STARTED $child"';
  }

  function buildStopCommand(overrides) {
    var c = config(overrides);
    return BB +
      'PIDF=' + q(c.pidPath) + '; STATE=' + q(c.statePath) + '; ' +
      'pid=; [ -f "$PIDF" ] && pid=$(cat "$PIDF" 2>/dev/null); ' +
      'case "$pid" in ""|*[!0-9]*) pid=;; esac; ' +
      'if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then ' +
        'kill "$pid" 2>/dev/null || true; i=0; ' +
        'while [ $i -lt 20 ] && kill -0 "$pid" 2>/dev/null; do sleep 0.1; i=$((i + 1)); done; ' +
        'kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null || true; ' +
      'fi; ' +
      'rm -f "$PIDF" "$STATE"; ' +
      'echo "STOPPED"';
  }

  // Asks the running server to generate a new upload PIN without restarting it.
  function buildPinRefreshCommand(overrides) {
    var c = config(overrides);
    return BB +
      'PIDF=' + q(c.pidPath) + '; pid=; [ -f "$PIDF" ] && pid=$(cat "$PIDF" 2>/dev/null); ' +
      'case "$pid" in ""|*[!0-9]*) pid=;; esac; ' +
      'if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then ' +
        'kill -HUP "$pid" 2>/dev/null || { echo "Could not signal the server." >&2; exit 1; }; ' +
        'printf "REFRESHED %s\\n" "$pid"; ' +
      'else printf "STOPPED\\n"; fi';
  }

  function parseRefreshOutput(text) {
    var first = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n')[0].trim();
    var match = /^REFRESHED (\d+)$/.exec(first);
    if (match) return { ok: true, pid: Number(match[1]) };
    return { ok: false, pid: null };
  }

  function buildLogCommand(overrides) {
    var c = config(overrides);
    return BB + 'tail -n 12 ' + q(c.logPath) + ' 2>/dev/null || true';
  }

  function parseStatusOutput(text) {
    var lines = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n');
    var first = (lines.shift() || '').trim();
    if (first === 'STOPPED') return { running: false, status: null, error: null };
    var match = /^RUNNING(?:\s+(\d+))?$/.exec(first);
    if (!match) return { running: false, status: null, error: 'Unexpected status response from Homebrew Channel.' };
    var rest = lines.join('\n').trim();
    if (!rest) return { running: true, status: null, error: null };
    try {
      var parsed = JSON.parse(rest);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      return { running: true, status: parsed, error: null };
    } catch (err) {
      return { running: true, status: null, error: 'Server is running, but its status could not be read.' };
    }
  }

  // "STARTED 123" / "RUNNING 123" from the start command.
  function parseStartOutput(text) {
    var first = String(text == null ? '' : text).replace(/\r\n/g, '\n').split('\n')[0].trim();
    if (/^STARTED \d+$/.test(first)) return { ok: true, started: true, pid: Number(first.split(' ')[1]) };
    if (/^RUNNING \d+$/.test(first)) return { ok: true, started: false, pid: Number(first.split(' ')[1]) };
    return { ok: false, started: false, pid: null };
  }

  return {
    APP_ID: APP_ID,
    BB: BB,
    q: q,
    config: config,
    buildProbe: buildProbe,
    buildStatusCommand: buildStatusCommand,
    buildStartCommand: buildStartCommand,
    buildStopCommand: buildStopCommand,
    buildPinRefreshCommand: buildPinRefreshCommand,
    parseRefreshOutput: parseRefreshOutput,
    buildLogCommand: buildLogCommand,
    parseStatusOutput: parseStatusOutput,
    parseStartOutput: parseStartOutput
  };
});
