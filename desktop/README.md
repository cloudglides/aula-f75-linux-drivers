# AULA F75 Controller: desktop app (Linux)

An Electron shell around the web app in [`../web`](../web). It bundles a static export of the UI and serves it from a private `app://aula` origin, so you don't need a Chromium browser or a running dev server. The device logic is the same client-side WebHID code; this directory only adds the window, permissions and packaging.

## Before first use: allow your user to open the keyboard (udev)

Linux only lets root open the keyboard's `/dev/hidraw*` nodes until a udev rule grants access. **The app never runs as root (it refuses to start as root), and it never installs the rule or asks for a password.** Install the rule once yourself:

```bash
# from a checkout of this repository
sudo cp udev/99-aula-f75.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules && sudo udevadm trigger
```

Then **unplug and replug the keyboard** (or the 2.4G dongle).

- Using the AppImage without a checkout? Open **Help → Linux device access (udev rule)…** in the app. It shows these commands and can copy them, or save a copy of the rule file to a location you choose. Installing it is still up to you.
- The rule grants read/write on the F75 (`258A:*`) and dongle (`3554:FA09`) hidraw nodes with `MODE="0666"`. For tighter permissions, the header of [`udev/99-aula-f75.rules`](../udev/99-aula-f75.rules) shows a `MODE="0660", GROUP="input"` variant (add yourself to `input`, then log out and back in).
- Symptom of a missing rule: the app's console says *Failed to open … cannot access the keyboard's /dev/hidraw node*.

## Use

Click **Connect keyboard**. Unlike in a browser, there's no device list to pick from:

- **One F75 connected:** it's connected straight away, using the vendor interface (the one exposing feature report `0x06`). You no longer choose between two identical entries.
- **Nothing connected:** a small prompt waits; plug the keyboard in and it continues on its own.
- **Genuinely ambiguous** (wired board *and* dongle, or two boards): a small native dialog asks which one to use.

Everything else works as described in the [top-level README](../README.md). The 2.4G dongle still only does Animations.

## Build and run

Requirements: [Bun](https://bun.sh) and Node 18+. Commands run from `desktop/`.

```bash
bun install
bun run build      # static export of ../web → renderer/, then compile src/ → dist/
bun run start      # launch (non-Nix distros; npm's Electron binary)
```

`bun run build` runs these steps:

1. `bun run build:web`: `AULA_STATIC_EXPORT=1 bun run build` in `web/`, which writes `web/out/`. The env var is the only switch in `web/next.config.ts`; without it, `bun dev`, `bun run build`/`bun start` and the Vercel deploy behave as before. The export reuses `web/.next` as its scratch directory, so run `bun run build` in `web/` again before `bun start` there.
2. `bun run prepare:web`: copies `web/out/` to `renderer/`. It fails if the markup still loads anything remote, and points any Google Fonts link at an empty local stylesheet.
3. `bun run build:main`: `tsc` → `dist/`.

### NixOS / Nix

npm-downloaded Electron binaries don't run on NixOS. Use nixpkgs' Electron instead:

```bash
nix develop path:./desktop      # from the repo root: electron_45, bun, node, xvfb-run
cd desktop && bun install && bun run build && bun run start
```

Inside that shell, `ELECTRON_OVERRIDE_DIST_PATH` redirects the npm `electron` CLI to nixpkgs' build, so all the scripts work unchanged. Without the flake: `nix shell nixpkgs#electron -c electron .`

(`path:` is needed while `desktop/` is untracked in git; once it's committed, `nix develop ./desktop` works.)

### Dev mode

```bash
cd web && bun dev                 # terminal 1
cd desktop && bun run dev         # terminal 2: loads http://localhost:3000
```

Dev mode relaxes the CSP for React Refresh/HMR (`'unsafe-eval'`, inline scripts, `ws://localhost:3000`). It still allows only the loopback dev server, nothing remote.

## Package

```bash
bun run dist       # AppImage + unpacked dir
bun run dist:dir   # unpacked dir only
```

Output in `release/`:

- `aula-f75-desktop-<version>-x86_64.AppImage`: `chmod +x` it and run it.
- `linux-unpacked/aula-f75-controller`: plain directory, nothing to install.

Both ship the udev rule under `resources/udev/` for the Help menu; neither installs it. On NixOS, run the AppImage with `appimage-run`.

If the AppImage exits with a sandbox error on Ubuntu 24.04+ (AppArmor restricts unprivileged user namespaces), add an AppArmor profile for it or use the unpacked directory. Don't run it with `--no-sandbox`.

## Security model

- Renderer: `contextIsolation`, `sandbox`, no `nodeIntegration`, no preload, no `<webview>`.
- Content: served only from the bundled `renderer/` via `protocol.handle('app')` (path-traversal guarded). Every http(s)/ws(s) request is cancelled in `webRequest`; in `--dev` only `http://localhost:3000` is allowed.
- CSP (sent as a header for each HTML file): `default-src 'none'`; `script-src 'self'` plus sha256 hashes of the export's inline RSC scripts, computed per file at serve time (no `'unsafe-inline'`, no `'unsafe-eval'`); `style-src`, `img-src`, `connect-src` same-origin; `object-src`, `frame-src`, `base-uri`, `form-action`, `frame-ancestors` set to `'none'`.
- Navigation: `will-frame-navigate`/`will-redirect` block anything off the app origin; `window.open` is always denied; downloads only for `blob:` URLs the app created (Save trace).
- Permissions: only `hid` (and `clipboard-sanitized-write`, used by Profiles → Export) for the app origin; every other permission check and request is denied.
- WebHID: `setDevicePermissionHandler` allows only `258A:010C` and `3554:FA09`, only for the app origin, only for `hid`. With that handler installed, Electron uses it as the whole policy.
- A single instance only: WebHID lets one page hold the keyboard.

### How device selection works

`select-hid-device` is answered in `src/hid-chooser.ts`; the decision itself is the pure function `selectDevice()` in `src/hid-select.ts`. One Linux detail (from Electron's `hid_chooser_controller.cc` and Chromium's `hid_service_linux.cc`) shapes the design: all HID interfaces of a USB device share one `deviceId`, the USB device's sysfs path. The `deviceList` shows one entry per physical device, and granting it grants every interface that matched the page's filters. So the app chooses a physical device, preferring the entry that exposes the vendor collection: feature report `0x06` wired, output report `0x13` on the dongle. `hid-device-added`/`-removed` re-run the decision while a request is open: plugging the keyboard in closes the wait prompt, and unplugging one of two devices closes the chooser. Main-process decisions are logged to stdout with the prefix `[aula-desktop]`.

## Checks

```bash
bun test            # selection logic, chooser state machine (mocked dialogs), app:// handler, CSP
bun run typecheck
bun run lint
```

The headless self-check: launch the real app, confirm the UI rendered under the CSP with no console errors or warnings, click **Connect keyboard** (no device attached, so nothing is opened), and probe that remote fetch, `window.open`, eval and off-origin navigation are blocked. It exits 0 or 1.

```bash
env -u WAYLAND_DISPLAY xvfb-run -a bun run smoke -- --ozone-platform=x11
# against a packaged build:
xvfb-run -a electron release/linux-unpacked/resources/app.asar --ozone-platform=x11 --smoke-test
```

Add `--smoke-screenshot=/path/out.png` to save a capture. Smoke runs use a throwaway profile, `$TMPDIR/aula-desktop-smoke-profile`, which is wiped at the start of each run; your real profile is never touched. Unset `WAYLAND_DISPLAY`, or Electron draws on your real Wayland session instead of Xvfb. The smoke test finds the UI by its visible labels ("Connect keyboard" and the tab names), so update `src/smoke.ts` if those change.

## Layout

| Path | What |
| --- | --- |
| `src/main.ts` | app lifecycle, window, protocol, request blocking, navigation guards |
| `src/hid-chooser.ts` | WebHID permission handlers and the `select-hid-device` chooser |
| `src/hid-select.ts` | pure device-selection logic |
| `src/app-protocol.ts`, `src/csp.ts` | `app://` file server and CSP |
| `src/menu.ts` | menu, udev help, About |
| `src/smoke.ts` | `--smoke-test` |
| `scripts/prepare-web.mjs` | `web/out` → `renderer/` |
| `electron-builder.yml` | AppImage + dir packaging |
| `flake.nix` | Nix dev shell |
| `build-resources/` | app icon (SVG source + PNG sizes) |
