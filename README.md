# Ipk Installer

Install webOS `.ipk` packages on your TV straight from your phone or computer.

Ipk Installer is a small webOS TV app that starts a local web server on the TV. Open the page in a browser on the same Wi-Fi/LAN, enter the PIN shown on the TV, pick an `.ipk`, and the TV installs it automatically.

## IMPORTANT
- **Project is entirely made with AI (Deepseek)**

## Compatibility

- **Compatible with webOS 5.x through webOS 26.**
- **Only tested on webOS 25.**
- Requires a rooted TV with [Homebrew Channel](https://github.com/webosbrew/webos-homebrew-channel) installed and running in root mode, and Node.js at `/usr/bin/node`.

## Features

- **TV app**
  - Checks root access through Homebrew Channel's `exec` service and shows a clear warning if not root.
  - Starts the local server automatically on launch.
  - Shows the upload PIN, server status, QR code, and LAN URL(s).
  - Auto-refreshes the LAN address if the TV IP changes.
  - Shows live install progress and the last install result.
  - Buttons: **Start server**, **Stop server**, **PIN refresh**, **Refresh**, **Exit app**.
  - Remote-friendly navigation with Back key support.
  - Closing the app leaves the server running; use **Stop server** to shut it down.
- **Upload security**
  - Random 6-digit upload PIN shown on the TV, required before any upload starts.
  - **PIN refresh** button generates a new PIN immediately without restarting the server or changing its port.
  - PIN expires when the server stops and regenerates on every server start.
  - 10 wrong PIN attempts from one device locks that device out for 60 seconds.
  - PIN is enforced server-side and is never exposed by the status API.
  - Per-launch upload token protects against cross-site uploads.
  - Strict IPK checks: `.ipk` filename, `!<arch>` ar header, `debian-binary` `2.0`, gzip `control.tar.gz`, and gzip `data.tar.gz`.
- **Web upload page (phone and desktop)**
  - Responsive layout for mobile and desktop browsers.
  - PIN input with digit filtering.
  - File picker and drag-and-drop.
  - Upload progress bar and live install status.
  - Clear errors for wrong PIN, lockout, wrong file type, bad IPK, oversized files, or busy server.
- **Upload server**
  - Streams uploads directly to `/tmp`; no multipart overhead.
  - 256 MiB upload limit.
  - One upload/install at a time (new attempts return HTTP 409 while busy).
  - Automatically picks the first free port in `8080–8099`.
  - Installs through `luna://com.webos.appInstallService/dev/install`.
  - Treats only status `30` / `installed` / `install_success` as success.
  - 5-minute install timeout.
  - Cleanup of temp upload files and stale files from previous runs.
  - No directory browsing or arbitrary file serving.
- **No dependencies on the TV**: the server uses Node core modules only. QR code generation is vendored in the app.

## Install

Download `org.homebrew.ipkinstaller_1.1.1_all.ipk` from the [Releases](https://github.com/Decayingfishi/IpkInstallerWebOS/releases/tag/Release) folder (or build it yourself) and transfer it to the TV.

### Homebrew Channel

Use Homebrew Channel's install-from-URL or local-file install screen with the IPK.

### SSH / telnet on the TV

Copy the IPK to `/tmp` on the TV (for example with `scp`), then run:

```sh
luna-send -i luna://com.webos.appInstallService/dev/install \
  '{"id":"org.homebrew.IpkInstaller","ipkUrl":"/tmp/org.homebrew.ipkinstaller_1.1.1_all.ipk","subscribe":true}'
```

Wait for `"statusValue":30` and `"state":"installed"`.

### webOS CLI

```sh
ares-install -d <device-name> org.homebrew.ipkinstaller_1.1.1_all.ipk
```

After installing, open **Ipk Installer** from the TV launcher.

## Use

1. Open **Ipk Installer** on the TV. The server starts automatically and a 6-digit PIN appears at the top of the screen.
2. Open the displayed URL (for example `http://192.168.1.50:8080`) or scan the QR code on your phone or computer.
3. Enter the PIN shown on the TV.
4. Choose an `.ipk` and press **Upload & install**.
5. Watch progress on the browser and the TV.

The phone/computer and TV must be on the same network, and the router must not block device-to-device traffic (client isolation).

## Build

Requires only Python 3:

```sh
python3 build.py
```

The package is written to `dist/org.homebrew.ipkinstaller_1.1.1_all.ipk`.

## Tests

```sh
node tests/lib.test.js
node tests/backend.test.js
node tests/server.test.js
node tests/browser.test.js   # optional, needs Chromium/Playwright Chromium
```

`tests/server.test.js` and `tests/browser.test.js` use Node 18+ APIs; the TV server itself supports Node 16+.

## Files on the TV

| Path | Purpose |
| --- | --- |
| `/usr/palm/applications/org.homebrew.ipkinstaller/` (or developer/cryptofs app path) | App UI and server files |
| `/tmp/ipkinstaller-status.json` | Live server state, install status, and current PIN for the TV UI |
| `/tmp/ipkinstaller.pid` | Server PID |
| `/tmp/ipkinstaller.log` | Server log |
| `/tmp/ipkinstaller-upload-*.ipk` | In-flight uploads, removed after install |

## Notes and limitations

- Compatible with webOS 5.x–26 in theory, but **only tested on webOS 25**; other versions are unverified.
- Requires Homebrew Channel root mode and Node at `/usr/bin/node`.
- The server uses plain HTTP with a PIN, so use it only on a trusted local network.
- Installing an IPK that replaces **Ipk Installer** or **Homebrew Channel** can interrupt the running server or install session.
- The built-in tests use a fake `luna-send`; actual installation depends on your TV's `appInstallService`.

## App ID

`org.homebrew.ipkinstaller`
