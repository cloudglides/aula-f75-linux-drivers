# OEM assets

Extracted 2026-08-19 from AULA's official Windows installer,
`AULA F75 Setup v2.0 20240509.exe`
(the header of which is "Inno Setup Setup Data (5.3.3) (u)"), using `innoextract`.

The installer is proprietary and is not distributed in this repository. To
reproduce the extraction, get the installer yourself from AULA's official
download page.

`KB.ini` layouts come from `app/Dev/kb/<variant>/KB.ini`:

| variant | VID:PID            | wireless VID:PID |
|---------|--------------------|------------------|
| 1       | 258A:010C          | 3554:FA09        |
| F75KR   | 258A:010C          | 3554:FA09        |
| wired   | 258A:010C          | none             |

`[KEY]` entry format (F75 `1` variant), one line per key:
`K<n>=x,y,w,h, <pageByte>, <windowsVk>, 0x00, <matrixIndex>`

`[FN1]` entry format:
`K<n>=0x09,0x01,<0xHHHHHHHH>` where the 32-bit value packs
HID usage page (high 16 bits) | usage id (low 16 bits).

The `KB.ini` files themselves are proprietary and are not distributed in this
repository (`assets/oem/Dev/` is git-ignored). Extract your own copy and run
`node tools/gen-keymap.mjs [path/to/KB.ini]` to regenerate
`web/src/data/f75-keymap.json`, which holds only the facts needed for
interoperability: matrix index, key geometry and default usages.