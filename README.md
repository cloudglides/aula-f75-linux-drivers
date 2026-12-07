# AULA F75 Controller for Linux

> Unofficial community project. Not affiliated with, endorsed by, or supported by AULA. "AULA" and "F75" are used only to identify the hardware this works with. No AULA software or firmware is distributed here.

A browser app that configures the AULA F75 mechanical keyboard from Linux, over WebHID. AULA only ships a Windows driver; this speaks the keyboard's own config protocol directly from Chromium, so there's nothing to install and nothing runs as root. All traffic stays on your machine.

Wired, it can do most of what the official driver does:

| Feature                                 | Status                                                         | Where                |
| --------------------------------------- | -------------------------------------------------------------- | -------------------- |
| RGB effect switching, speed, brightness | works (wired)                                                  | Effects              |
| Per-key colors, live                    | works (wired + 2.4G dongle)                                    | Per-Key / Animations |
| Key remapping, Default + FN1 layers     | works (wired)                                                  | Remap                |
| Device info, keybind profiles           | works                                                          | Settings             |
| Debounce, sleep timer                   | disabled until the offsets are confirmed on hardware           | Settings             |
| Snapshot & restore lighting defaults    | works (wired)                                                  | Macros               |
| Macro recording                         | upload protocol worked out on paper, not wired in or tested    | Macros               |

The 2.4G dongle currently only supports the live per-key animation stream. Reading or writing settings over the radio is still unsolved — use the cable for anything except Animations.

## Setup

You need a Chromium-based browser (Chrome, Edge, Brave) and [Bun](https://bun.sh) or Node 18+. Then give your user access to the keyboard's hidraw node:

```bash
sudo cp udev/99-aula-f75.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules && sudo udevadm trigger
```

Unplug and replug the keyboard once after this. The rule grants read/write on the F75's `/dev/hidraw` devices (`MODE="0666"`); if that's too wide for your taste, the file header shows a `GROUP="input"` variant.

Run it:

```bash
cd web
bun install
bun dev
```

Open http://localhost:3000 and click **Connect keyboard**. Chromium will ask which device to share. You'll see the F75 twice — pick the entry whose collections include feature report `0x06` (the app warns you if you pick the plain keyboard interface).

Production build:

```bash
bun run build
bun start
```

## If something doesn't work

Click **Save trace** above the console first — it downloads a `.trace` file with your browser info, device state, and everything the app logged. Attach it when opening an issue and diagnosis gets much faster.

Things we've run into, in roughly the order people hit them:

- **The keyboard isn't in the chooser at all.** Check `journalctl -k`. No `258a:010c` line means the OS doesn't see it: try a port on the computer itself rather than a hub (we watched a flaky hub eat half a day), make sure the side switch is set to Wired, and remember the cable matters.
- **"Failed to open" on connect.** The udev rule isn't loaded (replug after installing it), or another tab/app is holding the keyboard — WebHID allows one claimant at a time. Close other tabs, including old ones.
- **Connected but nothing applies.** You probably picked the plain keyboard interface. Disconnect and reconnect, choosing the vendor interface.
- **Lights went haywire from experimenting.** Hold Fn+Esc for ~5 seconds: that's the keyboard's built-in factory reset and it recovers from almost anything, wireless modes included. Macros → _Snapshot defaults_ before heavy tinkering gives you a one-click undo.
- **Wired suddenly won't enumerate but 2.4G still types.** The MCU is fine; it's sitting in a wireless state. Flip the side switch to Wired, replug, and if needed do the Fn+Esc reset.

## Desktop app

Prefer a normal app window to a browser tab? [`desktop/`](desktop/) wraps the same UI in Electron. You don't need Chromium or a dev server, and nothing is fetched from the network.

The udev rule from [Setup](#setup) is still required. The app never installs it and refuses to run as root. If you only have the AppImage, **Help → Linux device access** in the app shows the commands and can save a copy of the rule file.

Build the AppImage:

```bash
cd desktop
bun install
bun run dist        # release/aula-f75-desktop-<version>-x86_64.AppImage and release/linux-unpacked/
```

On NixOS, run the AppImage with `appimage-run`, or use the dev shell: `nix develop path:./desktop`, then `bun run build && bun run start`.

**Connect keyboard** works differently from the browser: with one F75 plugged in, the app connects straight to the vendor interface (feature report `0x06`). You no longer pick between two identical entries. It only asks when there's a real choice to make, such as the wired board and the dongle both being connected.

Build details, dev mode, the security model and the headless self-check (`bun run smoke`) are in [desktop/README.md](desktop/README.md).

## How it works

Two protocols live inside this keyboard, selected by USB product ID:

- Wired (`258A:010C`) uses 520-byte feature reports with id `0x06`. A 128-byte config region holds the current-effect byte (offset 10), a debounce value, and a table of per-effect brightness/speed/color slots starting at offset 64. Writes apply live — no save command observed.
- The dongle (`3554:FA09`) takes 20-byte output reports (id `0x13`) carrying grouped per-key colors, which is what powers the Animations tab.

We found the current-effect offset by snapshotting the config region while pressing the keyboard's own knob and diffing the reads — no writes involved. There's a button for this under Macros (_Probe select, read-only_) if you want to reproduce it on yours.

Full wire details, offsets, and framing are documented in [docs/PROTOCOL.md](docs/PROTOCOL.md). Two further sets of notes come from static analysis of the vendor driver and have not been confirmed on a keyboard yet: [macros](docs/MACRO-PROTOCOL-NOTES.md) and [persistent per-key lighting and dongle configuration](docs/PERKEY-AND-DONGLE-NOTES.md). Each ends with the list of hardware checks still to run.

## Development

```bash
cd web
bun test            # unit tests (protocol, layout, keybind, profiles, ...)
bunx tsc --noEmit   # typecheck
```

The protocol layer is separated from React: `web/src/lib/f75.ts` is the transport, `f75-layout.ts` maps config bytes to meaning, and `webhid.ts` dispatches per connection type. Layout constants that came from hardware experiments are marked as such in comments.

## Credits and licences

This project's own code is MIT licensed (see [LICENSE](LICENSE)). Some files come from other projects under other terms; [NOTICE](NOTICE) lists them.

- [marcoslor/Aula-F87-Controller](https://github.com/marcoslor/Aula-F87-Controller): this app began as a fork of its `web/` app. The UI shell, the lighting protocol (`protocol.ts`), `webhid.ts`, the animation engine and the direct and wireless modes are its code, extended here for the F75. That project has no licence, so those files are not covered by this repo's MIT licence; see [NOTICE](NOTICE).
- [vndarkblue/aula-keybind](https://github.com/vndarkblue/aula-keybind) (MIT, © 2026 aula-keybind contributors): the keybind blob format (`keybind.ts` is adapted from its `protocol.py`) and the factory templates used as test fixtures.
- [veysiemrah/aula-rgb-controller](https://github.com/veysiemrah/aula-rgb-controller) (GPL-3.0): read to cross-check the lighting protocol. No code was copied.
- [create-next-app](https://nextjs.org) (MIT, Vercel): project scaffold and default config files.
- The key matrix in `web/src/data/f75-keymap.json` was derived from the layout table in AULA's Windows driver (not distributed here); see `assets/oem/PROVENANCE.md`.

## Known limitations

- Macros never leave the app. The upload format is documented in
  `docs/MACRO-PROTOCOL-NOTES.md` and encoded in `web/src/lib/macro-wire.ts`,
  but it is untested on hardware and not connected to the UI.
- Debounce and sleep timer are disabled over USB until their config offsets
  are confirmed on a keyboard; earlier versions wrote them to the wrong bytes.
- Nothing changed since the last hardware session has been run against a
  real keyboard yet, including the desktop app.
- F1–F12 can't be remapped; those firmware slots are pinned.
- Config over the 2.4G dongle isn't implemented (animations only).
- Profiles capture keybind layers only; lighting isn't saved into profiles.

> **AI usage:** AI was heavily used throughout this codebase, primarily through OpenCode with GLM-5.3-Flash, for implementation, debugging, and code exploration.
