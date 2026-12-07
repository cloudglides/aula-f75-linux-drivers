<h1 align="center">AULA F75 Controller for Linux</h1>

<p align="center">
  Configure the AULA F75 keyboard on Linux.
</p>

<p align="center">
  <a href="https://github.com/cloudglides/aula-f75-linux-drivers/releases/latest">Download</a> · <a href="docs/PROTOCOL.md">Protocol</a> · <a href="https://github.com/cloudglides/aula-f75-linux-drivers/issues">Issues</a>
</p>

<p align="center">
  <a href="https://github.com/cloudglides/aula-f75-linux-drivers/actions/workflows/ci.yml"><img src="https://github.com/cloudglides/aula-f75-linux-drivers/actions/workflows/ci.yml/badge.svg" alt="ci"></a>
  <a href="https://github.com/cloudglides/aula-f75-linux-drivers/releases/latest"><img src="https://img.shields.io/github/v/release/cloudglides/aula-f75-linux-drivers" alt="release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="license: MIT"></a>
</p>

---

The F75 is configured through AULA's own software, and that software
only runs on Windows. This project sends the same configuration commands
to the keyboard from Linux, so you can change lighting, remap keys and
manage profiles without a Windows machine.

It is available as a **desktop app** (AppImage) and as a **web app** that
runs in any Chromium based browser. Both use WebHID. Nothing runs as root
and nothing is sent over the network.

> [!WARNING]
>
> This is an unofficial project. It is not affiliated with or supported
> by AULA, and no AULA software or firmware is distributed here.
>
> Releases from v0.2.0 onward have not been tested on a real keyboard yet.
> If the keyboard misbehaves, hold Fn+Esc for five seconds to factory
> reset it, then please open an issue.

## Why?

I use an F75 every day and I use Linux. Out of the box that means the
keyboard is stuck on whatever settings it shipped with. There was no
way to pick an effect, set a color or remap a key.

The keyboard itself has no such limit. It accepts configuration over
plain USB HID, and the protocol can be worked out by observing the
keyboard and reading how the Windows driver talks to it. So I did that
and wrote an app on top.

## Features

| Feature                             | USB cable | 2.4G dongle |
| ----------------------------------- | --------- | ----------- |
| RGB effects, speed, brightness      | Yes       | No          |
| Live per-key colors and animations  | Yes       | Yes         |
| Key remapping, Default and FN layer | Yes       | No          |
| Keybind profiles                    | Yes       | No          |
| Snapshot and restore lighting       | Yes       | No          |
| Debounce, sleep timer               | Disabled  | No          |
| Macros                              | No        | No          |

See [Limitations](#limitations) for the details behind each "No".

## Usage

### Device Access

Linux does not let normal users open the keyboard's configuration
interface by default. Install the udev rule once to allow it:

```bash
sudo cp udev/99-aula-f75.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules && sudo udevadm trigger
```

Unplug the keyboard and plug it back in afterwards.

If you only downloaded the AppImage, **Help → Linux device access** in
the app shows these commands and can save the rule file for you.

### Desktop App

Download the AppImage from the
[latest release](https://github.com/cloudglides/aula-f75-linux-drivers/releases/latest).

```bash
chmod +x aula-f75-desktop-*.AppImage
./aula-f75-desktop-*.AppImage
```

Click **Connect keyboard**. With one F75 plugged in, the app connects to
the right interface on its own.

On NixOS, run it with `appimage-run`. A `SHA256SUMS` file is attached to
every release if you want to verify the download.

### Web App

Requires a Chromium based browser (Chrome, Edge, Brave) and
[Bun](https://bun.sh).

```bash
cd web
bun install
bun dev
```

Open http://localhost:3000 and click **Connect keyboard**. The browser
lists the F75 twice. Choose the entry with feature report `0x06`. The app
warns you if you choose the other one.

## Troubleshooting

Click **Save trace** above the console before anything else. It
downloads a file with the device state and everything the app logged.
Attach it to your issue.

**The keyboard is not listed.**
Run `journalctl -k` and look for `258a:010c`. If the line is missing,
Linux cannot see the keyboard. Connect it directly to the computer
instead of a hub and check that the side switch is set to Wired.

**"Failed to open" when connecting.**
The udev rule is not loaded yet, or another tab or app already has the
keyboard open. Replug the keyboard and close other tabs. Only one
program can hold the device at a time.

**Connected, but nothing changes.**
In the browser, you chose the plain keyboard entry. Disconnect and
choose the other one.

**The lighting is in a strange state.**
Hold Fn+Esc for five seconds. This is the keyboard's built-in factory
reset.

**USB stopped working but 2.4G still types.**
The keyboard is in wireless mode. Set the side switch to Wired, replug,
and use the Fn+Esc reset if needed.

## Limitations

- **Macros** can be recorded but not uploaded to the keyboard. The
  upload format is documented and an encoder exists in
  `web/src/lib/macro-wire.ts`, but it is not connected to the UI or
  tested on hardware.
- **Debounce and sleep timer** are disabled. Earlier versions wrote them
  to the wrong bytes and changed effect settings instead. They return
  once the correct bytes are confirmed on hardware.
- **The 2.4G dongle** only supports animations. Use the cable for
  everything else.
- **F1 to F12** cannot be remapped. The firmware does not allow it.
- **Profiles** store keybinds only, not lighting.

## Protocol

The keyboard uses a different protocol depending on the connection.

| Connection  | USB ID      | Transport                            |
| ----------- | ----------- | ------------------------------------ |
| USB cable   | `258A:010C` | 520 byte feature reports, id `0x06`  |
| 2.4G dongle | `3554:FA09` | 20 byte output reports, id `0x13`    |

| Document                                                           | Contents                                                | Tested on hardware |
| ------------------------------------------------------------------ | ------------------------------------------------------- | ------------------ |
| [PROTOCOL.md](docs/PROTOCOL.md)                                    | Framing, config layout, effects, keybinds, direct mode  | Mostly             |
| [MACRO-PROTOCOL-NOTES.md](docs/MACRO-PROTOCOL-NOTES.md)            | Macro format, upload and key binding                    | No                 |
| [PERKEY-AND-DONGLE-NOTES.md](docs/PERKEY-AND-DONGLE-NOTES.md)      | Saved per-key lighting, settings over the dongle        | No                 |

The untested documents come from reading the Windows driver. Each one
ends with the list of checks to run on a real keyboard.

If you own an AULA keyboard and have measured something, please open an
issue. Other models are welcome.

## Development

```bash
cd web
bun test            # unit tests
bunx tsc --noEmit   # typecheck
bun run lint
```

All keyboard logic is in `web/src/lib` and does not depend on React.
The desktop app is in [`desktop/`](desktop/) and has its own
[README](desktop/README.md). Run `bun run dist` there to build the
AppImage.

To release, bump the version in both `package.json` files and push a
`vX.Y.Z` tag. CI builds the AppImage and creates a draft release.

## Credits and Licenses

My own code is MIT licensed. See [LICENSE](LICENSE). Some files come
from other projects under their own terms, and [NOTICE](NOTICE) lists
exactly which ones.

- [marcoslor/Aula-F87-Controller](https://github.com/marcoslor/Aula-F87-Controller):
  the web app started as a fork of this project. The UI shell, lighting
  protocol, animation engine and wireless modes are its code, extended
  for the F75. That project has no license, so those files are **not**
  covered by this repository's MIT license.
- [vndarkblue/aula-keybind](https://github.com/vndarkblue/aula-keybind)
  (MIT, © 2026 aula-keybind contributors): the keybind format.
  `keybind.ts` is adapted from its `protocol.py`, and its factory
  templates are used as test fixtures.
- [veysiemrah/aula-rgb-controller](https://github.com/veysiemrah/aula-rgb-controller)
  (GPL-3.0): read to cross-check the lighting protocol. No code was copied.
- [xx12ek/aula-f99-pro-hub](https://github.com/xx12ek/aula-f99-pro-hub):
  F99 Pro dongle measurements.
- [create-next-app](https://nextjs.org) (MIT, Vercel): project scaffold.
- The key layout in `web/src/data/f75-keymap.json` was derived from the
  layout table in AULA's Windows driver, which is not distributed here.
  See [PROVENANCE.md](assets/oem/PROVENANCE.md).

## AI Usage

AI was heavily used throughout this codebase, mostly Claude through
Claude Code, for implementation, debugging, reverse engineering and
code exploration.
