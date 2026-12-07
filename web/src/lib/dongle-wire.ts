/**
 * 2.4 GHz dongle (3554:FA09) frame encoders/decoders reproducing the OEM
 * Windows driver class `CDev3632` (OemDrv.exe). Pure functions only.
 *
 * Provenance: static analysis of OemDrv.exe; see
 * docs/PERKEY-AND-DONGLE-NOTES.md. Layouts are CERTAIN as "what the OEM
 * driver emits/accepts"; firmware behaviour is NOT hardware-verified.
 *
 * The OEM runs the very same CDevG5KB::ApplySetting over the dongle
 * (CDev3632::ApplySetting 0x4872d0 builds a temporary CDevG5KB whose
 * transport pointer +0x23c is the dongle object), so payloads (128-byte LED
 * record, 384-byte Game planes, 512-byte RgbTab, keybind layers) are
 * identical to wired; only framing and command numbers differ.
 *
 * Frame = output/input report 0x13, 20 bytes (incl. report id):
 *   [0]  0x13
 *   [1]  cmd
 *   [2]  total packets          (reply: bit 7 = error/NAK)
 *   [3]  packet index
 *   [4]  (nibble << 4) | len    nibble = layer/profile/page, len <= 14
 *   [5..18] data (14 bytes)
 *   [19] sum(bytes 0..18) & 0xff
 */

export const DONGLE_REPORT_ID = 0x13;
export const DONGLE_FRAME_SIZE = 20;
export const DONGLE_CHUNK = 14;

export const DONGLE_CMD = {
  SET_MATRIX: 0x01, // nibble = layer      (wired 0x03)
  SET_GAME: 0x02, // nibble = profile      (wired 0x06)
  SET_MACRO: 0x03, // nibble = 512-B page  (wired 0x05)
  SET_LED: 0x04, //                        (wired 0x04)
  GET_PSD: 0x05, // 6-byte product signature (wired 0x82 sub 1)
  RESET_DEVICE: 0x06, // 1 byte, no ack    (wired 0x11)
  GET_STATUS: 0x07, // 1 byte: 0 = keyboard not linked
  SET_LED_RGB_TAB: 0x09, //                (wired 0x0A)
  SET_ONBOARD: 0x0a, // 1 byte; never used by the F75 ApplySetting path
  SET_SCREEN_PARAM: 0x0b,
  GET_MATRIX: 0x41,
  GET_GAME: 0x42,
  GET_MACRO: 0x43,
  GET_LED: 0x44,
  GET_LED_RGB_TAB: 0x49,
  GET_ONBOARD: 0x4a,
  REAL_DATA: 0x88, // live stream, no ack  (wired 0x08)
  LIGHTBAR_MUSIC: 0x8e, // no ack          (wired 0x0E)
} as const;

/** Unsolicited input report: 13 0A .. .. .. <type> <value> ... */
export const DONGLE_EVENT_CMD = 0x0a;
export const DONGLE_EVENT_ONLINE = 0x02;

/** Wired CDevG5KB command → dongle CDev3632 command for the same operation. */
export const WIRED_TO_DONGLE_CMD: Readonly<Record<number, number>> = {
  0x03: 0x01, 0x83: 0x41,
  0x06: 0x02, 0x86: 0x42,
  0x05: 0x03, 0x85: 0x43,
  0x04: 0x04, 0x84: 0x44,
  0x0a: 0x09, 0x8a: 0x49,
  0x0b: 0x0b,
  0x11: 0x06,
  0x08: 0x88,
  0x0e: 0x8e,
  0x82: 0x05,
};

export function dongleChecksum(frame: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < DONGLE_FRAME_SIZE - 1; i++) s += frame[i] ?? 0;
  return s & 0xff;
}

/** AccessData (0x486260) waits for an ack unless cmd has bit 7 set or is 0x06. */
export function dongleNeedsAck(cmd: number): boolean {
  return (cmd & 0x80) === 0 && cmd !== DONGLE_CMD.RESET_DEVICE;
}

/** Split a payload into 14-byte packets the way CDev3632::AccessData does. */
export function encodeDongleWrite(cmd: number, nibble: number, data: Uint8Array): Uint8Array[] {
  if (data.length === 0) throw new RangeError("OEM AccessData refuses len <= 0");
  const total = Math.ceil(data.length / DONGLE_CHUNK);
  if (total > 0xff) throw new RangeError("payload too large for one transfer");
  const frames: Uint8Array[] = [];
  for (let i = 0; i < total; i++) {
    const chunk = data.subarray(i * DONGLE_CHUNK, Math.min(data.length, (i + 1) * DONGLE_CHUNK));
    const f = new Uint8Array(DONGLE_FRAME_SIZE);
    f[0] = DONGLE_REPORT_ID;
    f[1] = cmd & 0xff;
    f[2] = total;
    f[3] = i;
    f[4] = ((nibble & 0x0f) << 4) | chunk.length;
    f.set(chunk, 5);
    f[19] = dongleChecksum(f);
    frames.push(f);
  }
  return frames;
}

/** Read / query request (0x486500, 0x486f70): `13 cmd 01 00 (nibble<<4) 00.. sum`. */
export function encodeDongleRequest(cmd: number, nibble = 0): Uint8Array {
  const f = new Uint8Array(DONGLE_FRAME_SIZE);
  f[0] = DONGLE_REPORT_ID;
  f[1] = cmd & 0xff;
  f[2] = 0x01;
  f[3] = 0x00;
  f[4] = (nibble & 0x0f) << 4;
  f[19] = dongleChecksum(f);
  return f;
}

export function buildDongleStatusQuery(): Uint8Array { return encodeDongleRequest(DONGLE_CMD.GET_STATUS); }
export function buildDonglePsdQuery(): Uint8Array { return encodeDongleRequest(DONGLE_CMD.GET_PSD); }
export function buildDongleLedRead(): Uint8Array { return encodeDongleRequest(DONGLE_CMD.GET_LED); }
export function buildDongleGameRead(profile = 0): Uint8Array { return encodeDongleRequest(DONGLE_CMD.GET_GAME, profile); }

/** 128-byte LED record → 10 frames (9 x 14 + 2). */
export function buildDongleLedWrite(rec: Uint8Array): Uint8Array[] {
  if (rec.length !== 128) throw new RangeError("LED record must be 128 bytes");
  return encodeDongleWrite(DONGLE_CMD.SET_LED, 0, rec);
}

/** Game planes (3 * MatrixLen = 384 B for the F75) → 28 frames. */
export function buildDongleGameWrite(planes: Uint8Array, profile = 0): Uint8Array[] {
  return encodeDongleWrite(DONGLE_CMD.SET_GAME, profile, planes);
}

/** 512-byte RgbTab → 37 frames (36 x 14 + 8). */
export function buildDongleRgbTabWrite(tab: Uint8Array): Uint8Array[] {
  if (tab.length !== 512) throw new RangeError("RgbTab must be 512 bytes");
  return encodeDongleWrite(DONGLE_CMD.SET_LED_RGB_TAB, 0, tab);
}

export type DongleReply =
  | { kind: "fail" } // [0] == 0xFF: driver-side "device gone" sentinel / failure
  | { kind: "nak"; cmd: number } // error bit set → OEM retransmits (max 5)
  | { kind: "other"; cmd: number } // not for us (OEM keeps reading, max 20)
  | { kind: "ok"; cmd: number; total: number; index: number; data: Uint8Array };

function okReply(frame: Uint8Array, cmd: number): DongleReply {
  const len = Math.min((frame[4] ?? 0) & 0x0f, DONGLE_CHUNK);
  return { kind: "ok", cmd, total: (frame[2] ?? 0) & 0x7f, index: frame[3] ?? 0, data: frame.slice(5, 5 + len) };
}

/**
 * Ack / read-reply classification of the queued path (0x485f20, used by
 * AccessData 0x486260 and the reader 0x486500), in the OEM's check order:
 * [0]==FF → fail; [2] bit 7 → nak (whatever [1] is); [1] != cmd → other.
 */
export function parseDongleReply(frame: Uint8Array, expectedCmd: number): DongleReply {
  if (frame[0] === 0xff) return { kind: "fail" };
  const cmd = frame[1] ?? 0;
  if ((frame[2] ?? 0) & 0x80) return { kind: "nak", cmd };
  if (cmd !== (expectedCmd & 0xff)) return { kind: "other", cmd };
  return okReply(frame, cmd);
}

/**
 * Direct-read query path (0x486f70, used for status 0x07 and PSD 0x05):
 * [1]&0x7F != cmd → other; [1] bit 7 → device-reported CRC error ("redo it").
 */
export function parseDongleQueryReply(frame: Uint8Array, expectedCmd: number): DongleReply {
  const cmd = frame[1] ?? 0;
  if ((cmd & 0x7f) !== (expectedCmd & 0x7f)) return { kind: "other", cmd };
  if (cmd & 0x80) return { kind: "nak", cmd };
  return okReply(frame, cmd);
}

/** Reassemble a multi-frame read reply (frames may arrive with other traffic). */
export function assembleDongleRead(frames: Uint8Array[], expectedCmd: number): Uint8Array | null {
  const parts = new Map<number, Uint8Array>();
  let total = -1;
  for (const f of frames) {
    const r = parseDongleReply(f, expectedCmd);
    if (r.kind !== "ok") continue;
    total = r.total;
    parts.set(r.index, r.data);
  }
  if (total <= 0) return null;
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < total; i++) {
    const p = parts.get(i);
    if (!p) return null;
    chunks.push(p);
  }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/** Unsolicited `13 0A` events (ServiceThread_3632, 0x485e90). Type 2 = online flag. */
export function parseDongleEvent(frame: Uint8Array): { type: number; value: number } | null {
  if (frame[0] !== DONGLE_REPORT_ID || frame[1] !== DONGLE_EVENT_CMD) return null;
  return { type: frame[5] ?? 0, value: frame[6] ?? 0 };
}

/** Space-separated hex, e.g. for the Raw HID debug tab (debug.ts sendRaw). */
export function toHex(frame: Uint8Array): string {
  return Array.from(frame, b => b.toString(16).padStart(2, "0")).join(" ");
}
