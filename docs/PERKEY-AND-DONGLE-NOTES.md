# Persistent per-key lighting (wired) and configuration over the 2.4G dongle

Static analysis of the official Windows driver `OemDrv.exe` (from
`AULA_F75_Setup_v2.0_20240509/AULA F75 Setup v2.0 20240509.exe`, PE32, MSVC 9,
ImageBase 0x400000, linked 2024-05-08). Nothing here is hardware-verified: no
keyboard was attached and no HID device was opened. Every claim carries a tag:

- **[certain]**: read directly from the disassembly or decompile at the given address. This covers what the OEM driver sends, not what the firmware then does.
- **[inferred]**: a strong conclusion from several certain facts, not proven.
- **[guess]**: plausible, weakly supported.

Tooling: `innoextract` 1.9, GNU `objdump -M intel`, Ghidra 12.2 headless
decompile, run offline in a scratch directory. No vendor code is reproduced
here, only byte layouts, constants and addresses. All addresses are VAs.

---

## 0. TL;DR

**(A) Persistent per-key lighting on wired 258A:010C**

1. **[certain]** Per-key colours are **not** sent with cmd `0x0A`. The OEM
   puts them in a separate object it calls *Game* (`SetGame`), wired cmd
   **`0x06`**: `06 06 <profile> 00 01 00 80 01` followed by 384 bytes. That
   payload is three 126-byte planes R[126] G[126] B[126], indexed by the key's
   matrix index, plus 6 zero bytes (3 × `MatrixLen` = 384).
2. **[certain]** Cmd `0x0A`/`0x8A` (the app's "colour table") is
   `SetLedRgbTab`/`GetLedRgbTab`. That is the per-effect 7-colour palette
   table: 21-byte entries, with the OEM stamping `5A A5` at offset `0x1FA`
   because `KB.ini` has `CRC=1`.
3. **[certain]** The OEM enters self-define mode through the 128-byte LED
   record (cmd `0x04`/`0x84`). That is the same block the app calls the
   "config region". The OEM writes:
   - `rec[9] = 0x01`: the **self-define flag**. The app never sets it.
   - `rec[10] = 0x15`: hw effect 21, from `LedOpt19=21`.
   - `rec[11] = 0x20 + group`: `StartGp` plus the selected group.
4. **[certain]** OEM order on Save/Apply (flags `0x02|0x10`):
   1. `GetLED`, then check `rec[0x7E..0x7F] == 5A A5` (up to 5 tries).
   2. Patch the record.
   3. Wait 60 ms, then `SetLED`.
   4. Wait 30 ms, then `SetGame(profile 0)`.

   There is no commit/save command. Feature report 0x05 is never used for
   this keyboard class. Neither report 0x39 nor report 0x3C appears in the
   OEM's traffic.
5. **[inferred]** The boot sanitiser the research log saw (select > 18
   reverts) is most likely satisfied by `rec[9]=1` + `rec[10]=21`, with the
   colours coming from the Game object rather than the RgbTab. The experiment
   plan in §5 tests this directly.

**(B) Configuration over the 2.4G dongle 3554:FA09**

1. **[certain]** The OEM runs the **same** `CDevG5KB::ApplySetting` over the
   dongle. `CDev3632::ApplySetting` (0x4872d0) builds a temporary `CDevG5KB`
   whose transport pointer (+0x23c) is the dongle object, and every G5 I/O
   method forwards to the matching `CDev3632` method. Payloads are therefore
   identical to wired (128-B LED record, 384-B Game planes, 512-B RgbTab,
   512-B keybind layers, macro pages). Only framing and command numbers
   differ.
2. **[certain]** Frames are output/input report `0x13`, 20 bytes:
   `13 cmd total idx (nibble<<4|len) data[14] sum(0..18)`. Every write packet
   is acked by an input report with `[1]==cmd`. Bit 7 of `[2]` is a NAK and
   triggers a retransmit (up to 5 times). `[0]==0xFF` aborts.
3. **[certain]** Command map:

   | Function | Dongle write / read | Wired write / read |
   | --- | --- | --- |
   | Matrix (keybinds) | `01` / `41` | `03` / `83` |
   | Game (per-key colours) | `02` / `42` | `06` / `86` |
   | Macro | `03` / `43` | `05` / `85` |
   | LED record | `04` / `44` | `04` / `84` |
   | RgbTab | `09` / `49` | `0A` / `8A` |
   | Reset | `06` | `11` |
   | PSD | `05` | `82` |
   | Status (dongle only) | `07` | — |
   | Real-time | `88` | `08` |
   | Light-bar music | `8E` | `0E` |
   | On-board profile (dongle only) | `0A` / `4A` | — |

4. **[certain]** Handshake: status query `07` returns 1 byte, 0 = keyboard not
   linked. While it is 0, wait for the unsolicited event `13 0A .. .. .. 02 01`.
   Then the PSD query `05` returns 6 bytes, compared with `KB.ini Psd=`.
   ApplySetting refuses to run while status is 0.
5. **[certain]** The app's existing F87-derived dongle code is byte-identical
   to the OEM framing (unit tests prove it). The app's "subcmd" byte is really
   the packet count, and its "Save" (`0A 01 04 07`) is the OEM's
   `SetOnBoard`, which the F75 path never sends.

New pure encoders with tests: `web/src/lib/perkey-wire.ts` and
`web/src/lib/dongle-wire.ts` (+ `.test.ts`). They reproduce the OEM byte
sequences. They are **not** hardware-verified.

---

## 1. Which OEM class drives the F75

| What | Where | Tag |
| --- | --- | --- |
| Device enumeration picks the class from INI `Fw=` (`[dev+0x14]`). `Fw==0x18 (24)` or `0x1a` → alloc 0x294, vtable **0x60ff9c**, type `0x916` = **CDevG5KB**. `0x19` → ctor 0x48ec10. `0x16` → ctor 0x487440 (`CDev916KB`). | 0x40b826..0x40b8f4 | certain |
| F75 `KB.ini` (`Dev/kb/1`, `wired`, `F75KR`) all have `Fw=24`, so F75 = `CDevG5KB`. | KB.ini | certain |
| G5 frame prefix `sel = (Fw==0x18) ? 0x06 : 0x09` (setne/dec/and 0xfd/add 9). For the F75 it is always **0x06**. The earlier notes call this a "hw-rev switch"; it is the INI `Fw` field. | 0x48b449.. | certain |
| `CDevG5KB::FindHIDDevice`: for Fw 0x18 it opens the collection with UsagePage 0xFF00, Usage 1, feature length 0x208. It also flags `bFindWireless` for an FF02/2/In 20/Out 20/RID 0x13 collection on the wired VID/PID. | 0x48afa0 | certain |
| Dongle caps classifier (UsagePage FF02, Usage 2): In=20, Out=20, RID=0x13 → type **0x3632**. Feature=0x208, In=8 → 0x8805. In/Out/RID=0x15 → 0x5588. Paths containing `pid&fa07` are skipped (FA09 is not). | 0x40c240, 0x40c2f0 | certain |
| FA09 matches the 0x3632 rule | — | inferred (the app already drives FA09 with 20-byte report-0x13 output reports) |
| `OnNewDongle` creates `CDev3632` (alloc 0x28c, ctor **0x485fb0**, vtable **0x60dc54**). | 0x40c530 | certain |
| `CDev3632::ApplySetting` constructs a temporary CDevG5KB (ctor 0x48ae00), sets its +0x23c to the dongle object and calls `CDevG5KB::ApplySetting` 0x48da30. It sleeps 200 ms before and 50 ms after. If `[this+0x238]` (online flag) is 0, it shows a message and does nothing. | 0x4872d0 | certain |
| Every G5 I/O vtable method starts with `if (this+0x23c) jump to that object's same-slot method` (slots 0x4c..0x80). | 0x48b590, 0x48b5d0, 0x48b7e0, 0x48ba30, 0x48ba80, 0x48bc80, 0x48c0d0, 0x48c320, 0x48c370 … | certain |

### Vtable slot map (same slot = same operation)

| slot | name (log string) | G5 wired impl → cmd | CDev3632 impl → cmd |
| --- | --- | --- | --- |
| 0x38 | SetRealData | 0x48c550 → `08` | 0x487230 → `88` (no ack) |
| 0x3c | light-bar music | 0x48c580 → `0E` | 0x487280 → `8E` / `0x80\|LightBarMusicCmd` |
| 0x4c | SetScreenParam | 0x48c370 → `0B` | 0x486a90 → `0B` |
| 0x50 | SetMatrix(layer) | 0x48b590 → `03`, sub=layer | 0x486730 → `01`, nibble=layer |
| 0x54 | GetMatrix(layer) | 0x48b5d0 → `83` | 0x486770 → `41` |
| 0x58 | SetMacro | 0x48b7e0 → `05` | 0x486840 → `03`, nibble=page, 512-B pages, 100 ms apart |
| 0x5c | GetMacro | 0x48b830 → `85` | 0x486880 → `43` |
| 0x60 | SetLED | 0x48ba30 → `04` | 0x4868a0 → `04` |
| 0x64 | GetLED | 0x48ba80 → `84` | 0x4868f0 → `44` |
| 0x68 | SetGame(profile) | 0x48bc80 → `06`, sub=profile | 0x4869d0 → `02`, nibble=profile |
| 0x6c | GetGame | 0x48bce0 → `86` | 0x486a10 → `42` |
| 0x70 | SetLedRgbTab | 0x48c0d0 → `0A` | 0x486a30 → `09` |
| 0x74 | GetLedRgbTab | 0x48c120 → `8A` | 0x486a70 → `49` |
| 0x78 / 0x7c | Set/GetOnBoard | stub (0x485cc0) | 0x486920 → `0A` (1 B) / 0x486970 → `4A` |
| 0x80 | ResetDevice | 0x48c320 → `11`, 1 B | 0x486ad0 → `06`, 1 B |
| 0x2c | online status | 0x4874f0 → `return 1` | 0x486b10 → query `07` → `[this+0x238]` |

`CDevG5KB::ApplySetting` only calls slots 0x50, 0x58, 0x60, 0x64, 0x68 and
0x70 **[certain]** (vtable-call scan of 0x48da30..0x48e51e).

---

## 2. Wired framing (feature report 0x06, 520 bytes)

Generic write engine 0x48b350 `(this, hDev, mode, cmd, sub, len, delayMs)`,
data pointer in ecx. Readers 0x48b5d0, 0x48b830, 0x48ba80, 0x48bce0 and
0x48c120 use the same header with a hard-coded read cmd. **[certain]**

```
[0]    06          (09 if INI Fw != 24)
[1]    cmd
[2]    sub         layer / profile / 0   (PSD read uses 01)
[3]    00
[4]    total       ceil(len/512)
[5]    index       chunk number
[6..7] chunk len   little-endian, <= 0x200
[8..]  data        (writes) / zeros (read requests)
```

- **[certain]** Timing: busy-wait `delayMs` (20 ms for these calls,
  QueryPerformanceCounter loop at 0x405100) before each chunk. SetFeature is
  tried up to 3 times, 70 ms apart. Reads: SET, wait 20 ms, then GET; the
  payload is at `[8..]`.
- **[certain]** This reinterprets the app's "address" `00 00 01 00`
  (`f75.ts CFG_ADDR`) as `sub=0, 0, total=1, index=0`. The research log's
  "a3 page selector" is the **chunk index** byte. That the firmware maps index
  values ≥1 onto other flash pages is **[inferred]** from the research log
  observations.
- **[certain]** The app's direct-mode header `06 08 00 00 01 00 7A 01` is the
  OEM `SetRealData` (cmd 08, total 1, len 0x017A = 378).
- **[certain]** The keybind fixture header `06 03 00 00 01 00 00 02` is
  `SetMatrix`: total 1, len 0x0200. PROTOCOL.md lists bytes 6–7 as `00 ff`;
  they are really `00 02`.
- **[certain]** Wired PSD read (0x48c3c0): SET `06 82 01 00 01 00 06 00`, then
  GET. Bytes 8..13 hold the PSD. `KB.ini`: `Dev/kb/1` `Psd=3,0,0,0,0,cd`;
  `wired` `…,e1`; `F75KR` `3,0,0,0,1,91`.
- **[certain]** Report 0x05, "GetPassword" (0x487a10), is only called from
  `CDev916KB` (0x4876f2). The SET_FEATURE "flash-commit probe" on report 0x05
  in `wired-ops.ts` therefore has no OEM counterpart for the F75.

---

## 3. (A) Persistent per-key lighting on wired

### 3.1 How a save reaches the device

| Step | Evidence | Tag |
| --- | --- | --- |
| The custom-colour page copies the edited colours into the profile struct P. It sets `P+0x2440 = group`, `P+0x2444 = 1<<group` (dirty mask) and fills `P+0x2448+group*0x240` (one DWORD `00BBGGRR` per INI key). With `ApplyNow` it posts apply flags **0x12** = LED (0x02) + Game (0x10). | 0x42fe16..0x42fe7e | certain |
| `Cfg.ini` has `ApplyNow=0` (global 0x644a58), so the page above only marks the data dirty. The other callers of the deferred-apply helper 0x404e50 pass `0x10013` (0x41e0ce) and `0x100ff` (0x455654); both contain 0x02 and 0x10. The `0xff` call at 0x427dd3 is itself gated on `ApplyNow`. | 0x40e40f, 0x404e50 callers | certain (flag values) / inferred (which UI control triggers which) |
| The apply thread 0x404f10 calls vtable+0x34 `ApplySetting(P, hwnd, …, nFlag, nData)`. | 0x405017 | certain |

### 3.2 `CDevG5KB::ApplySetting` 0x48da30 with flags 0x02|0x10 [certain]

```
isCustom = (INI GaoshouIndex @base+0x2f08 == P.mode @P+0x243c)       ; F75: GaoshouIndex=18
flag 0x02:
  Sleep(WaitTm)                                                       ; Cfg.ini WaitTm, default 30 ms
  repeat up to 5x: GetLED(rec,128); ok if rec[0x7E]==5A && rec[0x7F]==A5 else Sleep(100)
  BuildLedRecord(rec)  (0x48d680, see 3.3)
  Sleep(60); log "Cfg(Save): " + hexdump
  SetLED(rec,128)
  if !isCustom && flag 0x40: SetLedRgbTab(...)                        ; palettes only outside self-define
flag 0x10 and isCustom:
  for g in 0..GaoshouGroupNum-1 (F75: 1) with dirty bit g:
     build planes (3.4); Sleep(flag&0x40 ? 100 : WaitTm)
     SetGame(g, planes, 3*MatrixLen)                                  ; 0x48e462 → slot 0x68
  P.dirty = 0
```

Ghidra cross-check: `(**(code **)(*piVar6 + 0x68))(group, buf, piVar6[0xa3]*3)`,
where `piVar6[0xa3]` = this+0x28c = `MatrixLen`.

### 3.3 LED record, 128 bytes, cmd 04/84 (builder 0x48d680)

| offset | OEM writes | source | tag |
| --- | --- | --- | --- |
| 3 | debounce (P+0x3340) | only if INI `ShowDebounce`≠0 (F75: `0x04000101`) | certain (write) / inferred (meaning) |
| **9** | **1 if P.mode == GaoshouIndex, else 0** | self-define flag | **certain** |
| **10** | `LedOpt[P.mode].hw` (base+0x301e + 0x28·i) | effect select; self-define = **21 (0x15)** | **certain** |
| **11** | `StartGp` (INI default 0x20) + P+0x2440 | 0x20 + selected group | **certain** |
| 0x16 | P+0x3334 ? 0 : P+0x3338 | unknown sleep-related | certain (write) |
| 0x17 | only if INI ShowAutoDetect==1 | — | certain |
| 0x18 | P+0x333c ? 0 : table@base+0x2de8[P+0x333e] | **inferred:** sleep code from `SleepHW=2,3,4,6,8,10,20,30,40` (value/2 = minutes; matches the F87 template "frame 1 byte 15") | inferred |
| 0x1a | only if INI WheelMode (F75: none) | — | certain |
| 0x12..0x15 / 0x32..0x35 | side-LED fields, only if `ShowSideLED` (F75: none) | — | certain |
| 0x38, 0x39 | `FF FF` | constant | certain |
| 0x3a+2i, 0x3b+2i | `LightHW[light]`, `(SpeedHW[speed]<<4) \| (colorful ? RandomVal(7) : colour) & 0xF` for UI effect i (P+0x2f88+0x24·i), i < visible-effect count | effect table | certain (layout) |
| `CfgVal&0xFF` | `CfgVal>>8`, only with flag 0x20 (F75: CfgVal commented out) | — | certain |
| 0x7e, 0x7f | `5A A5` (checked on read, never rewritten) | magic | certain |

UI effect index i equals the `LedOpt` index (`LedOpt1`=Fixed_on hw1 …
`LedOpt18`=Rotating storm hw18, `LedOpt19`=Self-define hw21, `LedOpt20`=OFF
hw0). Evidence: rec[10] and P+0x2f88 are both indexed by P.mode
(`FUN_0042ff30` writes P+0x2f88+mode·0x24), and `GaoshouIndex=18` is
`LedOpt19`. So **effect hw n sits at rec[0x38+2n] / rec[0x39+2n]**
**[inferred, strong]**. The app's dongle code (`effectTableLoc`) agrees. The
wired `EFFECT_TABLE_BASE = 64` (ripple at 78/79) disagrees by 8 bytes. See
§5 W7.

### 3.4 Game planes, cmd 06/86 [certain]

- **Plane stride:** fixed at 0x7E = 126 bytes (`imul …,0x7e`).
- **Bytes sent:** `3 × MatrixLen` = 384 (0x180) for the F75.
- **Per-profile buffer stride:** 0x17A (378). The OEM zeroes 0x762 bytes
  first, so bytes 378..383 are 0.
- **Plane order:** INI `GameRGBIndex=0,1,2`. The COLORREF low byte (R) goes
  to plane `GameRGBIndex[0]`, byte 1 (G) to `[1]`, byte 2 (B) to `[2]`. The
  default when the key is absent is `2,1,0`; the F75 sets `0,1,2`.
- **Position in a plane:** key-entry byte +0xd, the INI K-line field 9 (LED
  index). It defaults to field 8 (matrix index) when absent (parser
  0x4125cb..0x4125d6). The F75 K-lines have 8 fields, so **plane position =
  matrix index**: Esc=0, Q=8, W=14, etc. A key is used only if its index is
  `< MatrixLen`; F75 indexes are ≤ 101.
- **Frame:**
  ```
  06 06 00 00 01 00 80 01  R[0..125] G[0..125] B[0..125] 00 00 00 00 00 00
  ```
- **[inferred]** Read-back is `06 86 00 00 01 00 80 01` + GET. The OEM's
  GetGame caller was not traced, so the length 384 is assumed.

### 3.5 RgbTab, cmd 0A/8A, is not per-key [certain]

- **Layout:** 512 bytes. Entry k (k ≥ 1) sits at `0x15·k`: 7 colours × 3
  bytes in `RGBIndex` order (F75: R,G,B). Entry i of the UI list goes to
  slot i+1, so the slot is the hw id for hw 1..18 **[inferred]**. Slot 0 is
  zero.
- **Magic:** with `CRC=1` the OEM copies the table into a 512-byte buffer
  and sets `[0x1FA]=5A, [0x1FB]=A5` before sending (0x48e221..0x48e27c;
  Ghidra: `uStack_390a = 0x5a`, buffer at `uStack_3b04`).
- **When it is sent:** only when the current mode is **not** self-define.
- **[certain]** The app's F87 `PAL_TEMPLATE` (37 dongle packets) encodes
  exactly this table, with 5A A5 at 0x1FA.
- **[inferred]** The research log's "colour table only retained at select
  21/22" concerned this palette object. The app's writes lacked the 5A A5
  magic.

### 3.6 Things that do not exist in the OEM F75 path [certain]

- No save/commit/flash command on either transport. Persistence must come
  from the firmware itself; the research log observed auto-commit about
  600 ms after a record write.
- No feature report 0x05, 0x39 or 0x3C. The G5 class only ever sends report
  0x06.
- No "mode/source" byte besides rec[9]/rec[10]/rec[11].
- No streaming or keep-alive for static per-key lighting. Direct mode
  (`08`/`88`) is only used by the music/animation engines.

---

## 4. (B) Dongle protocol (CDev3632)

### 4.1 Frame [certain]

```
[0]  13
[1]  cmd
[2]  total packets      (reply: bit7 = NAK/"crc" error)
[3]  packet index
[4]  (nibble<<4) | len  len <= 14; nibble = layer / profile / macro page / 1 for 0x88 data
[5..18] data
[19] (sum of [0..18]) & 0xFF
```

- **Writes** (AccessData 0x486260): split into 14-byte packets.
  - Busy-wait 15 ms before each packet (10 ms for 0x88).
  - WriteFile of 20 bytes with a 500 ms timeout, up to 3 tries 10 ms apart
    (0x486e40).
  - Unless `cmd & 0x80` or `cmd == 06`, wait for an ack from the input-report
    queue (0x485f20). It accepts up to 20 frames at 1000 ms each. In order:
    `[0]==FF` → abort; `[2]&0x80` → NAK; `[1]==cmd` → OK; anything else →
    keep reading.
  - On NAK or timeout, resend the same packet, up to 5 times (when the retry
    argument is set, which all config writes do).
- **Reads** (0x486500): send `13 cmd 01 00 (nibble<<4) 00… sum` once, then
  collect replies `13 cmd total idx len data…`. The OEM copies data in
  arrival order until `idx == total-1`. The request is resent once or twice
  on timeout.
- **Queries** (0x486f70, used for 07 and 05): same request. The driver reads
  input reports directly. `[1]&0x7F` must equal cmd, and `[1]&0x80` = device
  CRC error ("redo it").
- **[certain]** The OEM never validates the checksum of inbound frames (no
  sum computed on RX paths).

### 4.2 Exact request bytes [certain]

| purpose | 20-byte frame |
| --- | --- |
| status | `13 07 01 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 1b` |
| PSD | `13 05 01 00 00 … 00 19` |
| GetLED | `13 44 01 00 00 … 00 58` (identical to the app's config-read request `buildFrame(CMD_READ, SUBCMD_CONFIRM, 0, zeros)`) |
| GetGame p0 | `13 42 01 00 00 … 00 56` |
| GetLedRgbTab | `13 49 01 00 00 … 00 5d` |
| GetOnBoard | `13 4a 01 00 00 … 00 5e` |
| SetLED | 10 packets `13 04 0a NN 0e …`, last `13 04 0a 09 02 5a a5 …` |
| SetGame p0 | 28 packets `13 02 1c NN 0e …`, last `13 02 1c 1b 06 …` |
| SetLedRgbTab | 37 packets `13 09 25 NN 0e …`, last `13 09 25 24 08 …` |
| SetMatrix layer L | 37 packets `13 01 25 NN (L<<4\|0e) …` (512-byte keybind payload) |

### 4.3 Link state [certain]

- **Watcher_Thread_3632** (0x40bc60), for FA09 (`bBT=0`):
  1. Query `07`. If the reply data is 0 (keyboard not linked), block on
     input reports until `[1]==0A && [6]==01`.
  2. Sleep 200 ms.
  3. Query `05` (6 bytes, up to 5 tries), then HidD_GetAttributes, then
     `OnNewDongle(psd, vid, pid)`. The INI entry is matched by PSD (0x46cab0).
- **ServiceThread_3632** (0x485d00 / 0x485e90) reads input reports
  continuously:
  - `13 0A .. .. .. 02 <v>` sets the online flag to `v` and posts a
    `WM_USER+0x3EB`-style message with `(v<<8)|type`.
  - Every other frame goes to the ack queue.
  - `ERROR_DEVICE_NOT_CONNECTED` queues a frame starting `FF`, which aborts
    pending waits.

### 4.4 Differences from wired

| | wired 258A:010C | dongle 3554:FA09 |
| --- | --- | --- |
| transport | SET/GET_FEATURE, report 06, 520 B | WriteFile/ReadFile, report 13, 20 B (OUT + IN) |
| chunk | 512 B, header `cmd sub 00 total idx lenLE` | 14 B, header `cmd total idx nibble\|len` + sum |
| reads | SET request + GET same report | one request, N input-report replies |
| ack | none (SetFeature success only) | per packet, NAK bit, ≤5 retransmits |
| integrity | none (F75 path; the 0x09-prefix checksummed engine 0x48f3b0 belongs to another class) | additive checksum |
| cmd numbers | 03/04/05/06/0A/0B/11/08/0E, reads 0x80\| | 01/04/03/02/09/0B/06/88/8E, reads 0x40\| |
| link state | none | status `07`, connect event `0A`, PSD `05` |

### 4.5 Relation to the app's existing dongle code [certain, by unit test]

`dongle-wire.test.ts` shows `buildFrame(CMD_WRITE, SUBCMD_CONFIG, seq, CFG_TEMPLATE[seq])`
is identical to `encodeDongleWrite(04, 0, record)` for all 10 packets. The
same holds for the 37 palette packets (cmd 09) and the 0x88 animation
packets.

| App code | OEM meaning |
| --- | --- |
| "subcmd" 0x0A / 0x25 / 0x1C | packet counts for 128 / 512 / 384 bytes |
| "per-key" cmd 02 | **SetGame** |
| trailer `06 00 00 5a a5` | OEM sends zeros in those 6 bytes |
| "Save" `0A 01 04 07` | **SetOnBoard**; the OEM sends 1 byte and never calls it for the F75 |
| dongle self-define write of `rec[9] = 0` (`f[14]=0x00`) | the OEM writes 1 |

---

## 5. Experiment plan (owner, keyboard attached)

**Rules:**

- Run the steps in order and stop at the first surprise.
- Keep every dump; the recovery steps need them.
- Find the vendor node with
  `grep -H . /sys/class/hidraw/hidraw*/device/uevent | grep -i -e 258A -e 3554`.
  - Wired: the interface-1 node (vendor page 0xFF00).
  - Dongle: the node whose `report_descriptor` contains report ID `85 13`.
- Universal recovery: hold **Fn+Esc ~5 s** (factory reset; the owner
  verified this earlier, see PROTOCOL.md). Replug on a root port with the side
  switch on wired.

Wired commands use `tools/hidraw_lab.c` (`L=tools/hidraw_lab; N=/dev/hidrawX`).
`featget` prints the 520-byte buffer with the report id first, so the payload
starts at byte 8. Encoder output for long frames:

```sh
cd web
bun -e 'import {buildGameWriteFrame,encodeGamePlanes,toHidrawLabArgs} from "./src/lib/perkey-wire.ts";
console.log(toHidrawLabArgs(buildGameWriteFrame(encodeGamePlanes({0:[255,0,0],8:[0,255,0],14:[0,0,255]}))))'
```

To send a saved 128-byte hex dump back as an LED record:
`$L dev $N featset 06 04 00 00 01 00 80 00 $(sed 's/../& /g' rec.hex)`.

### Wired

**W0. Baseline dumps (read-only).**
```sh
$L dev $N featset 06 82 01 00 01 00 06 00 && $L dev $N featget 06 520 > psd.txt
$L dev $N read 00 00 01 00 128 > rec.hex
$L dev $N featset 06 8a 00 00 01 00 00 02 && $L dev $N featget 06 520 > rgbtab.txt
$L dev $N featset 06 86 00 00 01 00 80 01 && $L dev $N featget 06 520 > game.txt
```
Use featset/featget for the RgbTab: `hidraw_lab colors` clamps at 504 bytes,
which hides offset 0x1FA. Recovery: none needed.

**W1. Check predictions offline (no I/O).**

| # | Prediction | Status |
| --- | --- | --- |
| P1 | psd.txt bytes 8..13 = `03 00 00 00 00 cd` (or `…e1` on a wired-only unit). This validates the `[4]=total [5]=idx` framing. | — |
| P2 | rec[0x7E..0x7F] = `5a a5`. | already true per the app |
| P3 | rec[0x38..0x39] = `ff ff`, rec[11] = `20`, rec[9] = `00` (unless the OEM app was ever used in self-define). | — |
| P4 | rgbtab bytes (8+0x1FA, 8+0x1FB) = `5a a5`, if the table was last written by OEM/factory firmware. | — |
| P5 | game.txt payload is 384 meaningful bytes. If it is all zero, the board never had a custom layout. | — |

Record every mismatch. A wrong P1 means the framing model is wrong: stop.

**W2. Upload Game planes only, without changing the effect.**
- Send `$L dev $N featset <args from the bun one-liner above>`, then repeat
  the W0 GetGame read.
- Expected: the read-back matches (bytes 8 and 8+126+8 and 8+252+14 =
  `ff`). The visible effect does not change.
- Recovery: `$L dev $N featset 06 06 00 00 01 00 80 01 $(cut -c17-784 game.txt | sed 's/../& /g')`
  (hex chars 17..784 = payload bytes 8..391), or Fn+Esc.

**W3. Enter self-define the OEM way.**
- Copy rec.hex, set byte 9 = `01`, byte 10 = `15`, byte 11 = `20`, and send
  it with the SetLED line above. Then `read 00 00 01 00 128` again.
- Expected: Esc red, Q green, W blue, other keys dark. Read-back shows
  `01 15 20` at 9..11.
- Recovery: SetLED with the original rec.hex, or Fn+Esc.

**W4. Persistence.**
- Wait 2 s, unplug, replug, then re-read the record and look at the board.
- Hypothesis: `01 15` survive boot and the markers return.
- If boot rewrites byte 10 again: try W6, then report rec.hex before and
  after replug.
- Recovery: as W3.

**W5. Negative control (only if W3 lit up).**
- Same record as W3 but byte 9 = `00`.
- Expected: blank or wrong, reproducing the earlier failure. This would prove
  rec[9] is the switch.
- Recovery: W3 record, or the original rec.hex.

**W6. OEM order (only if W3/W4 failed).**
- Exactly the ApplySetting order: read rec, patch, wait 60 ms, SetLED, wait
  30 ms, SetGame.
- Then a second variant that also rewrites the effect table, setting all
  pairs to the OEM pattern of the current values.
- Recovery: as W3.

**W7. Effect-table base (read-only).**
- With a known effect active (e.g. Fixed_on hw1 via the knob), change
  brightness/speed with the Fn hotkeys and diff successive `read 00 00 01 00 128`.
- The byte that moves tells whether hw n is at `0x38+2n` (OEM/dongle code) or
  `64+2n` (current wired code).
- Recovery: none needed.

**W8. Clean-up.** Restore rec.hex and game.txt, or keep the self-define state.

### Dongle

Use the web app's Raw HID tab (`debug.ts sendRaw`, 20-byte frames, first
reply only), or a shell on the dongle's vendor node:

```sh
exec 3<>/dev/hidrawD
tx(){ printf "$(echo "$1" | sed 's/\([0-9a-f][0-9a-f]\) */\\x\1/g')" >&3; }
rx(){ timeout ${1:-1} cat <&3 | xxd -c 20; }   # Ctrl-C if it blocks
```

Generate multi-packet writes with
`bun -e 'import {buildDongleGameWrite,toHex} from "./src/lib/dongle-wire.ts"; …'`.
Send them one packet at a time and wait for each ack.

**D0. Identify the node (read-only).** The descriptor should show usage page
FF02 with input and output report 0x13 of 19+1 bytes. If FA09 instead
exposes a 520-byte feature report, it is the OEM's 0x8805 class and this
section does not apply.

**D1. Status (read-only).**
- Send `tx "13 07 01 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 1b"; rx`.
- Expected `13 07 01 00 01 01 …` (data byte 1 = linked).
- If the data byte is `00`, press a key on the keyboard and expect an event
  `13 0a … 02 01`.

**D2. PSD (read-only).** Send `13 05 01 00 … 19`. Expected data
`03 00 00 00 00 cd`.

**D3. GetLED (read-only).**
- Send `13 44 01 00 … 58`. Expected 10 frames `13 44 0a 00..09 0e/02 …`.
- The 128 data bytes should equal the wired rec.hex. This proves the same
  object sits behind both transports.

**D4. GetGame (read-only).** Send `13 42 01 00 … 56`. Expected 28 frames. The
payload should equal the wired game.txt.

**D5. SetGame markers.**
- Send `buildDongleGameWrite(encodeGamePlanes({0:[255,0,0],8:[0,255,0],14:[0,0,255]}))`.
  Each packet should be acked with `13 02 …` and `[2]` bit 7 clear. Then
  repeat D4.
- Recovery: resend the D4 payload as SetGame, or Fn+Esc.

**D6. SetLED self-define.**
- Send `buildDongleLedWrite(patchLedRecordForSelfDefine(D3 record))`.
- Expected: the markers show and survive a keyboard power cycle.
- Recovery: resend the D3 record, or Fn+Esc.

**D7.** Do **not** send the app's "Save" (`13 0a 01 00 04 07 …`); it is
SetOnBoard. If curious, read it only: `13 4a 01 00 … 5e`.

---

## 6. What to implement (`web/src/lib`)

All of this is pending W1–W4 and D1–D6.

- **`wired-ops.ts` `applyPerKeyWired`**
  - Replace the current flow (select 22, `writeColorTable`, report-05
    "commit" probe, direct-mode keep-alive) with:
    1. `readConfigRegionStrict` (GetLED plus 5A A5).
    2. `patchLedRecordForSelfDefine`.
    3. `writeConfigRegion` (SetLED).
    4. Send `buildGameWriteFrame(encodeGamePlanes(colors))`.
    5. Optional verify with `buildGameReadRequest`.
  - Drop the keep-alive once W3 shows static display works.
- **`wired-ops.ts` `setEffectWired`**
  - Also write `rec[9]=0` and `rec[11]=0x20` via `patchLedRecordForEffect`.
  - Use hw ids exactly as `KB.ini LedOpt` (Fixed_on=1 … Rotating storm=18,
    self-define=21, OFF=0). The "hardware runs one ahead" note in PROTOCOL.md
    is not supported by the OEM tables.
- **`f75.ts`**
  - Add `writeGame` / `readGame` helpers around the new frames.
  - Rename or re-document `writeColorTable` / `readColorTable` as the RgbTab
    (effect palettes). Stamp 5A A5 with `withRgbTabMagic` when writing.
  - Stop using it for per-key colours.
- **`f75-layout.ts`**
  - `probeSelfDefineSlots` (select 20–23 sweep) becomes obsolete.
  - Revisit `EFFECT_TABLE_BASE` after W7.
  - Debounce is OEM rec[3]; sleep is OEM rec[0x18] (code = seconds/30).
    `calibrate` defaults (`select+8/+9`, `EFFECT_TABLE_BASE+9`) should be
    re-checked against these.
- **`direct-mode.ts`**: no change needed (header = OEM SetRealData). The
  0x39/0x3C enable reports have no OEM counterpart; keep them only if they
  are hardware-proven.
- **`dongle-ops.ts` `setEffectDongle` / `applyPerKeyDongle` / `setSleepDongle` / `setDebounceDongle` / `factoryResetDongle`**
  - Build frames with `dongle-wire.ts`.
  - Set `rec[9]=1` for self-define.
  - Remove `saveFrame()` (`output-report.ts`).
  - Pre-check status `07`.
  - Wait for a per-packet ack with `parseDongleReply`: retry on `nak`, abort
    on `fail`.
- **`output-report.ts` `transact` / `sendBurst` / `readConfigFrames`**
  - Implement the OEM ack loop: up to 20 replies, then ≤5 resends.
  - Ignore `13 0A` events; feed them to `parseDongleEvent`.
  - Reassemble reads with `assembleDongleRead`.
- **`connection.ts` `DONGLE_LIMIT` / `wiredOnlyReason`**: lift for effects,
  per-key and keybinds once D3–D6 pass.
- **`webhid.ts` `writeKeybindBlob`**: over the dongle, send the blob payload
  `[8..519]` as `encodeDongleWrite(0x01, layer, payload)` (37 packets)
  **[inferred]**.

---

## 7. Open questions

- Whether the firmware honours rec[9] (W3–W5) and whether boot keeps it (W4).
  This is the core unknown.
- Effect-table base: OEM code implies `0x38+2n`, the wired calibration says
  `64+2n` (W7).
- The meaning of rec[0x16]/[0x17] and the INI `LedMask=0x22120`, which hides
  four effects in the OEM UI.
- Whether OEM `SetRealData` payloads are planar like Game. The caller (music
  engine) was not traced; the app's interleaved direct-mode frames work per
  PROTOCOL.md.
- The exact GetGame read length used by the OEM (assumed 384).

## 8. Files added

- `web/src/lib/perkey-wire.ts` + `.test.ts`: G5 framing, LED-record patching,
  Game planes, RgbTab magic, PSD/GetLED/GetGame requests, `hidraw_lab`
  argument helper.
- `web/src/lib/dongle-wire.ts` + `.test.ts`: CDev3632 packetiser, requests,
  ack/query/event parsers, read reassembly, wired→dongle command map.
  Includes cross-check tests against `protocol.ts` templates and
  `wireless-mode.ts`.

## 9. Field report: F99 Pro over 2.4G (issue #1)

Hardware measurements on a sibling board, reported by @xx12ek in
[issue #1](https://github.com/cloudglides/aula-f75-linux-drivers/issues/1)
(full notes: https://github.com/xx12ek/aula-f99-pro-hub). These were measured
on an **F99 Pro**, not an F75, so they are **[inferred]** for the F75 until
repeated here. They are the only hardware data on the dongle config path so far.

Agrees with the static analysis in §4:

- 20-byte report `0x13`; byte 4 packs `(op << 4) | len`; byte 19 is the sum of
  bytes 0..18.
- Reads are the write command + `0x40`: `0x44` reads the 128-byte config page
  (ending `5A A5`), `0x04` writes it. Both worked on the F99 Pro.
- `0x41` reads the key matrix, `0x42` the per-key colours.
- Per-key colours are three planes, `planes[channel*126 + slot]`, not
  interleaved RGB. Same layout as the wired Game planes in §3.4.

New information:

- `0x41` returns 504 bytes (126 keys × 4) and `0x42` 378 bytes (126 × 3). The
  last 8 bytes of a 512-byte matrix are simply not served over the radio.
- **Writes other than the config page had no effect on the F99 Pro.** The
  reporter swept `cmd ∈ {01,02,03,40,41,42,43,45,47} × op ∈ {1,2,3}` and every
  read-back was unchanged: matrix, per-key colours and macros could not be
  written over 2.4G. If the F75 firmware behaves the same, experiments D3–D7
  in §5 will fail in the same way, and remap, per-key and macros stay
  cable-only, with effects, brightness and speed (config page) the only
  settings reachable through the dongle. This conflicts with the OEM driver
  running its full `ApplySetting` through the dongle class (§4); either the
  F99 Pro firmware differs or the driver's radio writes are silently dropped.
- `0x05` returns identity and `0x4A` battery: `[percent, flags]`, where flag
  bit 4 (`0x10`) means powered over USB. Bit 0 is set on battery alone, so
  testing `flags != 0` wrongly reports "charging".
- `0x43` returns 512 zero bytes; purpose unknown.
