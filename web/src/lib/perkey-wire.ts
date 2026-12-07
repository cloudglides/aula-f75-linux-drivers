/**
 * Wired (258A:010C) frame encoders that reproduce what the OEM Windows driver
 * (OemDrv.exe, class `CDevG5KB`) sends. Pure functions only: no I/O.
 *
 * Provenance: static analysis of OemDrv.exe (AULA F75 Setup v2.0 20240509).
 * See docs/PERKEY-AND-DONGLE-NOTES.md for addresses and evidence levels.
 * The byte layouts here are CERTAIN as "what the OEM driver emits". Whether
 * the firmware renders/persists the result is NOT hardware-verified.
 *
 * Frame (feature report 0x06, 520 bytes incl. report id), from the generic
 * write engine 0x48b350 and the read engines 0x48b5d0/0x48ba80/0x48bce0:
 *
 *   [0] 0x06          report id (0x09 for INI Fw != 24; F75 has Fw=24)
 *   [1] cmd           see G5_CMD
 *   [2] sub           layer / profile / 0
 *   [3] 0x00
 *   [4] total chunks  ceil(len / 512)
 *   [5] chunk index
 *   [6..7] chunk length, little-endian (<= 512)
 *   [8..519] chunk data (writes) / zero (read requests)
 *
 * Reads are SET(request) then GET_FEATURE(0x06); the payload is at [8..].
 */

export const G5_REPORT_ID = 0x06;
export const G5_FRAME_SIZE = 520;
export const G5_HEADER_SIZE = 8;
export const G5_CHUNK_SIZE = 512;

/** OEM command bytes (frame[1]). Reads are 0x80 | write-cmd. */
export const G5_CMD = {
  SET_MATRIX: 0x03, // keybind layer (sub = layer)
  SET_LED: 0x04, // 128-byte LED record
  SET_MACRO: 0x05,
  SET_GAME: 0x06, // per-key "self-define" colour planes (sub = profile)
  SET_REAL_DATA: 0x08, // live stream (direct mode)
  SET_LED_RGB_TAB: 0x0a, // per-effect 7-colour palettes (NOT per-key colours)
  SET_SCREEN_PARAM: 0x0b,
  SET_LIGHTBAR_MUSIC: 0x0e,
  RESET_DEVICE: 0x11,
  GET_PSD: 0x82, // sub = 0x01, len 6
  GET_MATRIX: 0x83,
  GET_LED: 0x84,
  GET_MACRO: 0x85,
  GET_GAME: 0x86,
  GET_LED_RGB_TAB: 0x8a,
} as const;

// ── LED record (cmd 0x04 / 0x84), built by 0x48d680 ─────────────────────
export const LED_RECORD_LEN = 128;
/** 1 when the selected UI mode is the self-define ("Gaoshou") mode, else 0. */
export const REC_CUSTOM_FLAG = 9;
/** Hardware effect id (KB.ini LedOpt hw column). */
export const REC_EFFECT = 10;
/** StartGp (INI, default 0x20) + selected self-define group. */
export const REC_GROUP = 11;
export const REC_MAGIC_OFFSET = 0x7e; // 5A A5, checked after every GetLED
export const LED_MAGIC: readonly [number, number] = [0x5a, 0xa5];

/** KB.ini `LedOpt19=21,...` — Self-define is hw effect 21 on the F75. */
export const HW_EFFECT_SELF_DEFINE = 21;
/** INI `StartGp` default (the F75 KB.ini does not override it). */
export const START_GP_DEFAULT = 0x20;

// ── Game planes (cmd 0x06 / 0x86), built in ApplySetting 0x48e2ca.. ────
/** Fixed plane stride in the OEM buffer (imul 0x7e). */
export const GAME_PLANE_LEN = 126;
/** INI MatrixLen for the F75. Bytes sent = 3 * MatrixLen. */
export const F75_MATRIX_LEN = 128;
/** INI GameRGBIndex=0,1,2 → plane index for R, G, B. */
export const F75_GAME_RGB_INDEX: readonly [number, number, number] = [0, 1, 2];

// ── RGB table (cmd 0x0A / 0x8A) ─────────────────────────────────────────
export const RGB_TAB_LEN = 512;
/** With INI CRC=1 the OEM stamps 5A A5 here (0x48e26c). */
export const RGB_TAB_MAGIC_OFFSET = 0x1fa;
export const RGB_TAB_ENTRY_LEN = 21; // 7 colours x 3 bytes

// ── PSD (product signature), read with cmd 0x82 sub 0x01 len 6 ──────────
export const PSD_F75 = [0x03, 0x00, 0x00, 0x00, 0x00, 0xcd] as const; // Dev/kb/1
export const PSD_F75_WIRED_ONLY = [0x03, 0x00, 0x00, 0x00, 0x00, 0xe1] as const; // Dev/kb/wired
export const PSD_F75_KR = [0x03, 0x00, 0x00, 0x00, 0x01, 0x91] as const; // Dev/kb/F75KR

export type Rgb = readonly [number, number, number];

function header(cmd: number, sub: number, total: number, index: number, len: number): Uint8Array {
  const f = new Uint8Array(G5_FRAME_SIZE);
  f[0] = G5_REPORT_ID;
  f[1] = cmd & 0xff;
  f[2] = sub & 0xff;
  f[3] = 0x00;
  f[4] = total & 0xff;
  f[5] = index & 0xff;
  f[6] = len & 0xff;
  f[7] = (len >> 8) & 0xff;
  return f;
}

/** Write frames exactly as engine 0x48b350 (mode 1) chunks them. */
export function encodeG5Write(cmd: number, sub: number, data: Uint8Array): Uint8Array[] {
  if (data.length === 0) throw new RangeError("OEM write engine refuses len <= 0");
  const total = Math.ceil(data.length / G5_CHUNK_SIZE);
  const frames: Uint8Array[] = [];
  for (let i = 0; i < total; i++) {
    const chunk = data.subarray(i * G5_CHUNK_SIZE, Math.min(data.length, (i + 1) * G5_CHUNK_SIZE));
    const f = header(cmd, sub, total, i, chunk.length);
    f.set(chunk, G5_HEADER_SIZE);
    frames.push(f);
  }
  return frames;
}

/** Read-request frames (SET these, then GET_FEATURE 0x06 after each). */
export function encodeG5ReadRequests(cmd: number, sub: number, len: number): Uint8Array[] {
  if (len <= 0) throw new RangeError("OEM read engine refuses len <= 0");
  const total = Math.ceil(len / G5_CHUNK_SIZE);
  const frames: Uint8Array[] = [];
  for (let i = 0; i < total; i++) {
    frames.push(header(cmd, sub, total, i, Math.min(G5_CHUNK_SIZE, len - i * G5_CHUNK_SIZE)));
  }
  return frames;
}

/** `06 82 01 00 01 00 06 00` — read-only probe; reply payload = 6-byte PSD. */
export function buildPsdReadRequest(): Uint8Array {
  return encodeG5ReadRequests(G5_CMD.GET_PSD, 0x01, 6)[0]!;
}

/** `06 84 00 00 01 00 80 00` — GetLED. */
export function buildLedReadRequest(): Uint8Array {
  return encodeG5ReadRequests(G5_CMD.GET_LED, 0x00, LED_RECORD_LEN)[0]!;
}

/** `06 86 <profile> 00 01 00 80 01` — GetGame (3 * MatrixLen bytes). */
export function buildGameReadRequest(profile = 0, matrixLen = F75_MATRIX_LEN): Uint8Array {
  return encodeG5ReadRequests(G5_CMD.GET_GAME, profile, 3 * matrixLen)[0]!;
}

export function hasLedMagic(rec: Uint8Array): boolean {
  return rec.length >= LED_RECORD_LEN
    && rec[REC_MAGIC_OFFSET] === LED_MAGIC[0]
    && rec[REC_MAGIC_OFFSET + 1] === LED_MAGIC[1];
}

/**
 * Patch a record read back with GetLED the way 0x48d680 does for the
 * self-define mode: [9]=1, [10]=21, [11]=StartGp+group. Every other byte is
 * kept (the OEM additionally rewrites the effect table from its UI state).
 * The OEM retries GetLED up to 5x until 5A A5 is present; we refuse instead.
 */
export function patchLedRecordForSelfDefine(rec: Uint8Array, group = 0, startGp = START_GP_DEFAULT): Uint8Array {
  if (!hasLedMagic(rec)) throw new Error("LED record lacks 5A A5 at 0x7E — re-read it (OEM retries 5x)");
  const out = Uint8Array.from(rec.subarray(0, LED_RECORD_LEN));
  out[REC_CUSTOM_FLAG] = 0x01;
  out[REC_EFFECT] = HW_EFFECT_SELF_DEFINE;
  out[REC_GROUP] = (startGp + group) & 0xff;
  return out;
}

/** Same builder for a normal effect: [9]=0, [10]=hw id, [11]=StartGp+group. */
export function patchLedRecordForEffect(rec: Uint8Array, hwEffect: number, group = 0, startGp = START_GP_DEFAULT): Uint8Array {
  if (!hasLedMagic(rec)) throw new Error("LED record lacks 5A A5 at 0x7E — re-read it (OEM retries 5x)");
  const out = Uint8Array.from(rec.subarray(0, LED_RECORD_LEN));
  out[REC_CUSTOM_FLAG] = hwEffect === HW_EFFECT_SELF_DEFINE ? 0x01 : 0x00;
  out[REC_EFFECT] = hwEffect & 0xff;
  out[REC_GROUP] = (startGp + group) & 0xff;
  return out;
}

/** `06 04 00 00 01 00 80 00 <128-byte record>` — SetLED. */
export function buildLedWriteFrame(rec: Uint8Array): Uint8Array {
  if (rec.length !== LED_RECORD_LEN) throw new RangeError(`LED record must be ${LED_RECORD_LEN} bytes`);
  return encodeG5Write(G5_CMD.SET_LED, 0x00, rec)[0]!;
}

/**
 * Planar per-key payload: plane p starts at p*126; R goes to plane
 * rgbIndex[0], G to rgbIndex[1], B to rgbIndex[2]; byte position = the key's
 * LED index (KB.ini K-line field 9, defaulting to the matrix index, field 8).
 * Length = 3 * matrixLen (384 for the F75); the last 6 bytes stay 0 as in
 * the OEM's zeroed buffer.
 */
export function encodeGamePlanes(
  colors: ReadonlyMap<number, Rgb> | Readonly<Record<number, Rgb>>,
  matrixLen = F75_MATRIX_LEN,
  rgbIndex: readonly [number, number, number] = F75_GAME_RGB_INDEX,
): Uint8Array {
  const out = new Uint8Array(3 * matrixLen);
  const entries: Array<[number, Rgb]> = colors instanceof Map
    ? [...colors.entries()]
    : Object.entries(colors).map(([k, v]) => [Number(k), v as Rgb]);
  for (const [idx, rgb] of entries) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= Math.min(matrixLen, GAME_PLANE_LEN)) {
      throw new RangeError(`LED index ${idx} outside 0..${Math.min(matrixLen, GAME_PLANE_LEN) - 1}`);
    }
    for (let c = 0; c < 3; c++) out[rgbIndex[c]! * GAME_PLANE_LEN + idx] = rgb[c]! & 0xff;
  }
  return out;
}

/** Inverse of encodeGamePlanes (e.g. for a GetGame read-back). */
export function decodeGamePlanes(
  data: Uint8Array,
  rgbIndex: readonly [number, number, number] = F75_GAME_RGB_INDEX,
): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = [];
  for (let i = 0; i < GAME_PLANE_LEN; i++) {
    out.push([
      data[rgbIndex[0] * GAME_PLANE_LEN + i] ?? 0,
      data[rgbIndex[1] * GAME_PLANE_LEN + i] ?? 0,
      data[rgbIndex[2] * GAME_PLANE_LEN + i] ?? 0,
    ]);
  }
  return out;
}

/** `06 06 <profile> 00 01 00 80 01 <384 bytes>` — SetGame. */
export function buildGameWriteFrame(planes: Uint8Array, profile = 0): Uint8Array {
  const frames = encodeG5Write(G5_CMD.SET_GAME, profile, planes);
  if (frames.length !== 1) throw new RangeError("Game payload must fit one 512-byte chunk");
  return frames[0]!;
}

/** Stamp the CRC=1 magic into a 512-byte RgbTab image (what the OEM sends). */
export function withRgbTabMagic(tab: Uint8Array): Uint8Array {
  if (tab.length !== RGB_TAB_LEN) throw new RangeError(`RgbTab must be ${RGB_TAB_LEN} bytes`);
  const out = Uint8Array.from(tab);
  out[RGB_TAB_MAGIC_OFFSET] = 0x5a;
  out[RGB_TAB_MAGIC_OFFSET + 1] = 0xa5;
  return out;
}

export interface PlannedFeatureWrite {
  /** Busy-wait the OEM performs before this SET (ms). */
  delayBeforeMs: number;
  frame: Uint8Array;
  label: string;
}

/**
 * The OEM ApplySetting(flags 0x02|0x10) order for a saved self-define layout,
 * starting from a record already read with buildLedReadRequest():
 *   WaitTm(30) → GetLED (+5A A5 check) → patch → 60 ms → SetLED →
 *   WaitTm(30) → SetGame(profile 0).
 * Each SET is additionally preceded by the engine's own 20 ms wait.
 */
export function planSelfDefineSave(
  ledRecord: Uint8Array,
  colors: ReadonlyMap<number, Rgb> | Readonly<Record<number, Rgb>>,
  group = 0,
): PlannedFeatureWrite[] {
  const rec = patchLedRecordForSelfDefine(ledRecord, group);
  return [
    { delayBeforeMs: 60 + 20, frame: buildLedWriteFrame(rec), label: "SetLED (self-define)" },
    { delayBeforeMs: 30 + 20, frame: buildGameWriteFrame(encodeGamePlanes(colors), group), label: `SetGame profile ${group}` },
  ];
}

/** Space-separated hex for `hidraw_lab dev <node> featset <args>` (report id first). */
export function toHidrawLabArgs(frame: Uint8Array, trimTrailingZeros = true): string {
  let end = frame.length;
  if (trimTrailingZeros) while (end > G5_HEADER_SIZE && frame[end - 1] === 0) end--;
  return Array.from(frame.subarray(0, end), b => b.toString(16).padStart(2, "0")).join(" ");
}
