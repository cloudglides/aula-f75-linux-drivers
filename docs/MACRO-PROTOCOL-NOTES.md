# AULA F75 macro protocol: static analysis of OemDrv.exe

Static reverse-engineering notes for the **wired** F75 (`258A:010C`) macro
upload/download path. They cover the protocol gap noted in
`docs/PROTOCOL.md` § "Macro protocol". **Nothing here has been run against a
keyboard.** Every claim is tagged:

- **certain**: read directly from the disassembly or decompile, with a
  function address you can check.
- **inferred**: follows from the code plus naming, UI strings or a verified
  sibling command, but the firmware side was not observed.
- **guess**: plausible, with weak evidence.

A pure encoder/decoder for everything below is in `web/src/lib/macro-wire.ts`,
with tests in `macro-wire.test.ts`. It does no device I/O and nothing in the
UI uses it yet.

## Source and method

- Input: `AULA F75 Setup v2.0 20240509.exe` (Inno Setup), extracted with
  `innoextract` into a scratch directory outside the repo. `app/OemDrv.exe`
  is PE32 i386, built 2024-05-08, ImageBase `0x400000`, `.text` @
  `0x401000`/file `0x400`, `.rdata` @ `0x5d0000`/file `0x1cf000`.
- Tools: `objdump -d -M intel`, plus a Ghidra 12.2 headless decompile of the
  functions named below. No code from the binary is reproduced here. The
  notes give layouts, constants and addresses only.
- Data files checked: `app/Cfg.ini`, `app/Dev/kb/{1,F75KR,wired}/KB.ini`,
  `app/Text/en/text.xml`.
- The device class is chosen from RTTI. `.?AVCDevG5KB@@` gives the
  complete-object-locator `0x61c4e8` and vtable `0x60ff9c`. The vtable slots
  used below are:

| vtable off | VA | role (name from log strings / behaviour) |
| --- | --- | --- |
| `+0x34` | `0x48da30` | `CDevG5KB::ApplySetting` (log string `0x60f938`) |
| `+0x50` | `0x48b590` | SetMatrix(layer, buf, len): engine cmd `0x03` |
| `+0x54` | `0x48b5d0` | GetMatrix: read cmd `0x83` |
| `+0x58` | `0x48b7e0` | **SetMacro(buf, len): engine cmd `0x05`** |
| `+0x5c` | `0x48b830` | **GetMacro(buf, len): read cmd `0x85`** ("GetMacro failed" `0x60f5f4`) |
| `+0x60` / `+0x64` | `0x48ba30` / `0x48ba80` | SetLED / GetLED: cmd `0x04` / `0x84` (the 128-byte config region that is already hardware-verified) |
| `+0x84` | `0x48c690` | `keyinfo_to_hardware_code` (key function → 4-byte keymap slot) |

## 1. Transport: the 520-byte chunk engine (certain)

There is one write/read engine, `0x48b350`. SetMatrix, SetMacro, SetLED and
the other setters all call it. It is `__thiscall`-like, with the data pointer
in `ecx` and the stack args `(dev, hDev, mode, cmd, sub, size, sleepMs)`.
Each chunk is a 520-byte (`0x208`) feature report:

```
off  0   prefix / report id : 0x06 if KB.ini Fw == 0x18 else 0x09
off  1   cmd                : 0x05 = write macro buffer
off  2   sub                : 0x00 for macros (layer index for cmd 0x03)
off  3   0x00
off  4   total chunk count  : ceil(size / 512)
off  5   chunk index        : 0, 1, 2 ...
off  6-7 chunk length, u16 LE (512, last chunk may be shorter)
off  8.. chunk data (up to 512 B), rest of the 520 B zero-filled (memset)
```

- The prefix is computed as `(((cfg.Fw != 0x18) - 1) & 0xfd) + 9`. All three
  F75 `KB.ini` variants have `Fw=24` (0x18), so the prefix is **0x06**. That
  is the report id the app already uses (certain).
- `HidD_SetFeature(hDev, frame, 0x208)` is sent with up to 3 tries and a
  70 ms sleep between them. Before each chunk the engine sleeps `sleepMs`,
  which SetMacro passes as 20 ms (certain).
- Mode 1 means write. Mode 2 means "send the header, sleep, then
  `HidD_GetFeature` the same 520 bytes and copy `frame[8..]` out". SetMacro
  uses mode 1 and has no read-back verify (certain).
- Read path GetMacro (`0x48b830`) builds the same header with
  `frame[1] = 0x85`, `frame[2..3] = 0`, `[4]` = total chunks, `[5]` = index
  and `[6..7]` = length. It then does SetFeature, sleeps 20 ms, does
  `GetFeature(0x208)` and copies the reply's bytes `8..8+len` (certain). This
  is the same SET-then-GET pattern the repo already verified for `0x84`/`0x8a`.
- Command pairs that go through this engine: `03`/`83` matrix, `04`/`84` LED
  config, `05`/`85` macro, `06`/`86`, `0a`/`8a` colors. Write-only call sites
  also use `08`, `0b`, `0e` and `11` (certain, from the call sites of
  `0x48b350` and the `frame[1]` stores in the readers). Two of these pairs
  (`04`/`84` and `0a`/`8a`) are hardware-verified in `docs/PROTOCOL.md`.
  That makes it likely the firmware also accepts `05`/`85` in the same
  framing (**inferred**).

**Side note (inferred, not about macros):** in the engine, bytes 2–5 are
`[sub, 0, totalChunks, chunkIndex]`. `f75.ts`'s `CFG_ADDR = 00 00 01 00` fits
that reading: sub 0, 1 chunk, chunk 0. `RESEARCH-LOG.md`'s "a3 acts as a page
selector" is then `frame[5]` = 512-byte chunk index. `macro-wire.ts` reuses
`f75.buildFrame` with `addr = [0x00, 0x00, total, index]`.

## 2. Macro buffer layout (certain)

The buffer is built by `0x48d140`, which ApplySetting calls at `0x48dbc1`:

```
offset 0         : index table, N entries x 4 bytes
                     u16 LE  offset of record i (absolute, from buffer start)
                     u16 LE  size of record i in bytes
offset 4*N       : record 0, record 1, ... packed back to back, in table order
```

- Records are serialized into a 0x2000-byte scratch area. Each entry's
  offset is first relative and then has `4*N` added, so **record 0 always
  sits at offset `4*N`**. The table has no count field and no terminator, so
  a reader gets `N = u16(buf[0..1]) / 4`.
- After building, the function checks that the sum of the sizes equals the
  running offset ("`!!!!nTotalSize!=nAddr`" `0x60f820`). It returns
  `total = 4*N + Σsize` through its in/out size argument (certain).
- **SetMacro is sent with exactly `total` bytes**, not the configured
  maximum: `ApplySetting` → `vtable+0x58(buf, total)` at `0x48de73`
  (certain).
- The OEM's scratch table is 200 × u16, which gives **at most 100 macros**
  (certain about the buffer size; it is inferred that the UI cap "The number
  of macros has reached the maximum" `tc_msg19` matches it). The whole-buffer
  limit is `MacroBufferSize` from `[OPT]`. **Its default is `0x1000` (4096)**,
  read at `0x40f3db` and `0x410b55`, and no F75 `KB.ini` overrides it
  (certain). The OEM's own check is loose: it compares the running data
  offset to the limit *before* adding each macro and ignores the table
  (`0x48d41c`, "`!!!!Macro buffer too small`"). `macro-wire.ts` enforces
  `total <= 4096` strictly. That the firmware's buffer really is 4096 bytes
  is **inferred**.
- Macro numbering: each distinct macro bound to at least one key gets
  `Buffer_ID = 1, 2, 3 ...` in key-traversal order (layer 0..3, then key-table
  order) and is serialized once. Table position `j` holds the macro with
  `Buffer_ID = j+1` (certain, `0x48d416`–`0x48d46f`). Macros that are not
  bound to any key are **not uploaded** (certain).

## 3. Macro record (certain)

The record is built by the serializer `0x48cd70`, whose error string
"`StMacro_To_HdMacro: get wrong hid`" (`0x60df88`) names it. The same
function computes the size when its out-pointer is NULL.

```
[0]               nameLen = 2 * wcsnlen(name, 30)   (bytes, 0..60)
[1 .. nameLen]    name, UTF-16LE, no terminator
[1+nameLen ..]    events, 4 bytes each, no count and no terminator
record size       = 1 + nameLen + 4 * nEvents   (stored in the index table)
```

Note that the name really is stored on the device.

## 4. Event encoding (certain unless tagged)

```
byte 0 : bit7      release (key/button up)
         bits 6..4 type
         bits 3..0 delay bits 19..16
byte 1 : delay bits 15..8
byte 2 : delay bits 7..0
byte 3 : code
```

- **Delay** is item field `+4` (u32), clamped to `0xFFFFF` (20 bits,
  `0x48ce80`). It is the wait **after** this event before the next one:
  `InitByMacro` (`0x4028a0`) places item *i* at Σdelay(0..i-1) (certain). The
  unit is **ms** (inferred from the UI strings "Delay" and "ms" `tc_msg38`;
  the recorder was not traced).
- **release bit** is set when item field `+2` (u16) is 0. It is never set for
  types 3–5. `InitByMacro` treats `+2 & 1` as press (it opens an action) and
  `+2 == 0` as release (it closes the pending action for the same key, or
  logs "has no release action"). So **bit7 = 1 means up, 0 means down**
  (certain about the code; inferred that the firmware reads it the same way).
- Type and code values come from the item VK code via the switch at
  `0x48ce48` and the VK→HID table at `0x607280`, which holds 0x73
  `(hid, vk)` pairs:

| type | meaning | code byte | source VK / internal code |
| --- | --- | --- | --- |
| 0 | keyboard key | HID usage (page 0x07) | any VK in the `0x607280` table; unknown VK → event dropped with a log line |
| 1 | modifier | HID usage `0xE0..0xE7` | `0x11/0xA2`→E0, `0x10/0xA0`→E1, `0x12/0xA4`→E2, `0x5B`→E3, `0xA3`→E4, `0xA1`→E5, `0xA5`→E6, `0x5C`→E7 |
| 2 | mouse button | bit mask `01` L, `02` R, `04` M, `08`, `10` | internal `0xF0..0xF4`; `08`/`10` swap when `cfg+0x10 == 1` |
| 3 | mouse X move | int8 delta (item `+8`) | `0xF8` |
| 4 | mouse Y move | int8 delta | `0xF9` |
| 5 | wheel | int8: `+n` (`0xF5`) or `-n` (`0xF6`) | which sign is "up" is a **guess** |

Events with a zero delta for types 3–5 are dropped (certain). Whether
types 2–5 actually do anything on this keyboard's firmware is **unknown**:
the same OemDrv serves mice. The F75 UI does show "X Move", "Y Move" and
mouse-button entries in the macro editor.

## 5. Binding a key to a macro (certain)

The binding is written into the per-layer keymap blob, the existing
`keybind.ts` format sent with cmd `0x03`. There is one 4-byte slot per
matrix index. It is filled by `keyinfo_to_hardware_code` (`0x48c690`, case
Major = 5) and then patched by `0x48d140`:

```
slot byte 0 : 0x03                 slot type "macro"
slot byte 1 : repeat mode          0x01 | 0x02 | 0x04
slot byte 2 : repeat count         keyinfo +0x0e when mode == 0x01, else 0x01
slot byte 3 : macro index          Buffer_ID - 1  = position in the index table
```

- Mode mapping: keyinfo `+0x0f` value `0` → `0x01`, `1` → `0x02`,
  `2` → `0x04` (certain). The 0/1/2 → UI label mapping is **inferred** from
  the order of the UI strings `tc_macro_msg17/18/19`: "Cycle times",
  "Cycle until the key released", "Cycle until any key pressed". So
  `0x01` = repeat N times, `0x02` = repeat while held, `0x04` = repeat until
  any key is pressed. The count is one byte. UI limit `MaxLoopCnt` is not set
  in the F75 ini (default 0 → meaning unknown), so 1..255 is **inferred**.
- The slot dword is stored little-endian. Byte 0 is the type byte, which is
  the same position `keybind.ts` calls `page` (`0x00` key, `0x02` consumer).
  Byte 3 is the `usage` position. With today's `keybind.ts`,
  `getSlot(blob, i)` on a macro slot gives `{page: 0x03, usage: index}`.
  `setSlot` cannot write one because it zeroes bytes 1–2, so
  `macro-wire.ts` has `setMacroSlot`/`getMacroSlot`.
- Related slot types seen in the same function, for context: `0x00` keyboard
  `[00, modMask, hid(vk2), hid(vk1)]`, `0x01` mouse functions, `0x02`
  consumer, and `0x05`–`0x10` misc/system functions.
- The trailer `5A A5` is the last slot (`0xA55A0000` at `MatrixLen*4 - 4`,
  `0x48d271`) (certain). This matches `keybind.ts`.

## 6. Upload sequence used by the OEM app (certain)

`CDevG5KB::ApplySetting` (`0x48da30`), flag bit `0x01`:

1. `Sleep(WaitTm)`. `WaitTm` defaults to 30 ms (`[OPT] WaitTm`, `0x40e56c`).
2. Build the keymaps for 4 layers (minus the layers masked by the device
   config) and the macro buffer (`0x48d140`).
3. Every layer that has a macro-bound key is marked dirty (`0x48dc61`–`0x48dca6`).
4. For each dirty layer: **SetMatrix** (cmd `0x03`, sub = layer, 512 bytes,
   so one frame `06 03 LL 00 01 00 00 02 …`), then `Sleep(50)`.
5. If `nMacroNum > 0` and at least one key is bound to a macro: `Sleep(WaitTm)`,
   then **SetMacro** (cmd `0x05` chunks, see §1), then `Sleep(50)`.

So the keymap goes **before** the macro buffer. When no macros are bound,
SetMacro is skipped entirely and old macro data stays on the device, with
nothing referencing it (certain for the app; inferred for the device).

## 7. Worked example (bytes produced by `macro-wire.ts`)

Macro "ab": press A (usage 0x04), hold 20 ms, release, then a 30 ms gap. It is
bound to key index 9 on layer 0, repeat 3 times.

```
record  : 04 61 00 62 00 | 00 00 14 04 | 80 00 1e 04            (13 B)
buffer  : 04 00 0d 00 | <record>                                (17 B)
frame   : 06 05 00 00 01 00 11 00 04 00 0d 00 04 61 00 … (zero-padded to 520)
slot 9  : blob[44..47] = 03 01 03 00   (inside the cmd 0x03 layer-0 frame)
```

## 8. Discrepancy spotted (inferred, not changed)

The OEM SetMatrix frame carries length `0x0200` in bytes 6–7, i.e. `00 02`.
The F87 factory fixtures in `web/tests/fixtures/` agree. `keybind.ts`
`emptyBlob` writes `00 ff` instead (line 47), and `PROTOCOL.md` documents it
that way. The firmware may ignore those bytes, but this should be checked on
hardware, because a macro binding is useless if the keymap write is rejected.

## 9. Still to confirm on hardware (nothing above is verified)

1. A cmd `0x05` upload is accepted: send the §7 frame, then read it back with
   cmd `0x85` (`06 85 00 00 01 00 11 00`, SET-then-GET) and compare the
   payload at offset 8.
2. Key index 9 bound with slot `03 01 03 00` (via cmd `0x03`) actually plays
   the macro, A typed 3 times, and `03 02 01 00` / `03 04 01 00` behave as
   "while held" and "until any key". This is also the test of the inferred
   UI-order mapping.
3. The delay unit is ms. Try a 1000 ms gap between two taps.
4. bit7 = release. Swap it and check for stuck keys.
5. Multi-chunk uploads larger than 512 bytes (`[4]=total, [5]=index`)
   reassemble correctly, and the real firmware limit (4096?) holds. Check
   what happens past it.
6. Name bytes: confirm the firmware tolerates them; it presumably ignores
   them.
7. What a fresh/blank device returns for cmd `0x85`: all `00`, all `FF` or
   junk. `decodeMacroBuffer` treats `00 00` / `FF FF` at offset 0 as "no
   macros" (guess).
8. Whether macro data persists across replug/power cycles with no explicit
   save. No save command was found for this engine; compare `PROTOCOL.md`'s
   auto-commit of the config region.
9. Whether the firmware validates the slot's macro index against the table.
   That decides whether the order of SetMatrix and SetMacro matters. The OEM
   always sends SetMatrix first.
10. The `keybind.ts` header-length discrepancy in §8.
11. Whether mouse event types 2–5 do anything on a keyboard-only firmware,
    and which wheel sign is up.
12. Wireless/dongle: `SetMacro` forwards to another object when
    `this+0x23c` is set (`0x48b7e0`). The dongle path (`CDev3632::SetMacro`,
    "`WriteMacroData %d`" `0x60d4f4`) was **not analysed**, and nothing here
    applies to `3554:FA09`.

## Address index

| VA | what |
| --- | --- |
| `0x48b350` | chunk write/read engine (header layout, prefix 06/09, retries) |
| `0x48b7e0` | SetMacro → engine(cmd 5, sub 0, mode 1, sleep 20) |
| `0x48b830` | GetMacro, header `[pfx] 85 00 00 total idx lenLo lenHi` |
| `0x48b590` | SetMatrix → engine(cmd 3, sub = layer) |
| `0x48c690` | keyinfo → slot code; Major 5 → bytes `03, mode, count` (byte 3 patched later) |
| `0x48cd70` | per-macro serializer (record + event encoding) |
| `0x48d140` | keymap fill + macro buffer/table builder, slot byte 3 = index |
| `0x48d9f0` | counts keys with Major type 5 (macro) in a layer |
| `0x48da30` | `CDevG5KB::ApplySetting` (write order, sleeps) |
| `0x4028a0` | `InitByMacro` (press/release pairing, delay accumulation) |
| `0x607280` | VK → HID usage table (0x73 pairs) |
| `0x40f3db` / `0x410b55` | `MacroBufferSize` default `0x1000` |
| `0x410b70`–`0x410b9c` | `MaxLoopCnt` / `MaxDelay` / `MaxAction` (default 0; not set for F75) |
