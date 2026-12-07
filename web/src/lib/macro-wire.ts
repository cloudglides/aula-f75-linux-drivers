// AULA F75 (wired, 258A:010C) macro wire format — pure encode/decode, no
// device I/O. Derived by STATIC ANALYSIS of the OEM driver (OemDrv.exe,
// class CDevG5KB); nothing here is hardware-verified yet. See
// docs/MACRO-PROTOCOL-NOTES.md for the evidence (function addresses) and the
// list of things that still need confirming on a real keyboard.
//
// Layering:
//   macro buffer  = index table (N x {u16 offset, u16 size}) + N records
//   record        = [nameLen][UTF-16LE name][events x 4 bytes]
//   event         = [rel|type<<4|delay19..16][delay15..8][delay7..0][code]
//   upload        = buffer split into 512-byte chunks, cmd 0x05 frames
//   key binding   = keymap slot [0x03, repeatMode, repeatCount, macroIndex]
import { buildFrame, HEADER_SIZE, REPORT_SIZE } from "./f75";
import { BLOB_SIZE, slotOffset } from "./keybind";

export const CMD_WRITE_MACRO = 0x05; // OEM SetMacro, vtable+0x58 -> 0x48b7e0
export const CMD_READ_MACRO = 0x85; // OEM GetMacro, vtable+0x5c -> 0x48b830
export const CHUNK_SIZE = 0x200; // 512 data bytes per 520-byte frame
export const MACRO_BUFFER_SIZE = 0x1000; // OEM default for KB.ini MacroBufferSize
export const MACRO_MAX_COUNT = 100; // OEM index table is 400 bytes (100 entries)
export const MACRO_NAME_MAX_UNITS = 30; // wcsnlen(name, 30)
export const MACRO_DELAY_MAX = 0xfffff; // 20-bit delay field
export const SLOT_TYPE_MACRO = 0x03; // keymap slot byte 0 for a macro binding

export class MacroWireError extends Error {}

export type MacroEventType = "key" | "modifier" | "mouse" | "moveX" | "moveY" | "wheel";

const TYPE_NIBBLE: Record<MacroEventType, number> = {
  key: 0, modifier: 1, mouse: 2, moveX: 3, moveY: 4, wheel: 5,
};
const NIBBLE_TYPE: MacroEventType[] = ["key", "modifier", "mouse", "moveX", "moveY", "wheel"];

// Mouse-button event codes (bit mask in the code byte). The OEM swaps the
// 0x08/0x10 pair on some device configs, so they are named by bit, not by
// back/forward.
export const MOUSE_BUTTON = { left: 0x01, right: 0x02, middle: 0x04, button4: 0x08, button5: 0x10 } as const;

export interface MacroEvent {
  type: MacroEventType;
  /** true = key/button up. Only meaningful for key/modifier/mouse. */
  release: boolean;
  /** HID usage (key), 0xe0..0xe7 (modifier), button mask (mouse), or signed delta (moveX/moveY/wheel). */
  code: number;
  /** Wait after this event before the next one, ms (unit inferred). 0..0xFFFFF. */
  delayMs: number;
}

export interface WireMacro { name: string; events: MacroEvent[]; }

const isMove = (t: MacroEventType) => t === "moveX" || t === "moveY" || t === "wheel";

export function encodeMacroEvent(e: MacroEvent): Uint8Array {
  const nibble = TYPE_NIBBLE[e.type];
  if (nibble === undefined) throw new MacroWireError(`Unknown event type ${String(e.type)}.`);
  if (!Number.isInteger(e.delayMs) || e.delayMs < 0 || e.delayMs > MACRO_DELAY_MAX) {
    throw new MacroWireError(`Delay ${e.delayMs} out of range 0..${MACRO_DELAY_MAX}.`);
  }
  let code: number;
  if (isMove(e.type)) {
    if (e.release) throw new MacroWireError(`${e.type} events have no release flag.`);
    if (!Number.isInteger(e.code) || e.code < -128 || e.code > 127 || e.code === 0) {
      throw new MacroWireError(`${e.type} delta ${e.code} must be a non-zero int8.`);
    }
    code = e.code & 0xff;
  } else {
    if (!Number.isInteger(e.code) || e.code < 1 || e.code > 0xff) {
      throw new MacroWireError(`Event code ${e.code} must be 1..255.`);
    }
    code = e.code;
  }
  const b0 = (e.release ? 0x80 : 0) | (nibble << 4) | ((e.delayMs >> 16) & 0x0f);
  return Uint8Array.of(b0, (e.delayMs >> 8) & 0xff, e.delayMs & 0xff, code);
}

export function decodeMacroEvent(b: Uint8Array, off = 0): MacroEvent {
  if (off + 4 > b.length) throw new MacroWireError("Truncated macro event.");
  const nibble = (b[off] >> 4) & 0x07;
  const type = NIBBLE_TYPE[nibble];
  if (!type) throw new MacroWireError(`Unknown event type nibble ${nibble}.`);
  const delayMs = ((b[off] & 0x0f) << 16) | (b[off + 1] << 8) | b[off + 2];
  const raw = b[off + 3];
  const code = isMove(type) ? (raw << 24) >> 24 : raw;
  return { type, release: (b[off] & 0x80) !== 0, code, delayMs };
}

/** Key press or release; usages 0xe0..0xe7 are emitted as "modifier" like the OEM does. */
export function keyEvent(usage: number, release: boolean, delayMs = 0): MacroEvent {
  const type: MacroEventType = usage >= 0xe0 && usage <= 0xe7 ? "modifier" : "key";
  return { type, release, code: usage, delayMs };
}

/** Press + release of one HID usage: held for holdMs, then gapMs before the next event. */
export function tap(usage: number, holdMs = 20, gapMs = 20): MacroEvent[] {
  return [keyEvent(usage, false, holdMs), keyEvent(usage, true, gapMs)];
}

function nameUnits(name: string): string {
  let s = name.slice(0, MACRO_NAME_MAX_UNITS);
  const last = s.charCodeAt(s.length - 1);
  if (s.length && last >= 0xd800 && last <= 0xdbff) s = s.slice(0, -1); // don't split a surrogate pair
  return s;
}

export function encodeMacroRecord(m: WireMacro): Uint8Array {
  const name = nameUnits(m.name);
  const out = new Uint8Array(1 + name.length * 2 + m.events.length * 4);
  out[0] = name.length * 2;
  for (let i = 0; i < name.length; i++) {
    const u = name.charCodeAt(i);
    out[1 + 2 * i] = u & 0xff;
    out[2 + 2 * i] = u >> 8;
  }
  let o = 1 + name.length * 2;
  for (const e of m.events) { out.set(encodeMacroEvent(e), o); o += 4; }
  return out;
}

export function decodeMacroRecord(rec: Uint8Array): WireMacro {
  if (rec.length < 1) throw new MacroWireError("Empty macro record.");
  const nameLen = rec[0];
  if (nameLen % 2 !== 0 || 1 + nameLen > rec.length) throw new MacroWireError(`Bad name length ${nameLen}.`);
  if ((rec.length - 1 - nameLen) % 4 !== 0) throw new MacroWireError("Event area is not a multiple of 4 bytes.");
  let name = "";
  for (let i = 0; i < nameLen; i += 2) name += String.fromCharCode(rec[1 + i] | (rec[2 + i] << 8));
  const events: MacroEvent[] = [];
  for (let o = 1 + nameLen; o < rec.length; o += 4) events.push(decodeMacroEvent(rec, o));
  return { name, events };
}

/** Builds the buffer the OEM uploads: table of {u16le offset, u16le size}, then the records. */
export function encodeMacroBuffer(macros: WireMacro[], maxSize = MACRO_BUFFER_SIZE): Uint8Array {
  if (macros.length > MACRO_MAX_COUNT) throw new MacroWireError(`At most ${MACRO_MAX_COUNT} macros (got ${macros.length}).`);
  const records = macros.map(encodeMacroRecord);
  const tableSize = records.length * 4;
  const total = tableSize + records.reduce((n, r) => n + r.length, 0);
  if (total > maxSize) throw new MacroWireError(`Macro buffer ${total} bytes exceeds ${maxSize}.`);
  const out = new Uint8Array(total);
  let off = tableSize;
  records.forEach((r, i) => {
    out[4 * i] = off & 0xff; out[4 * i + 1] = off >> 8;
    out[4 * i + 2] = r.length & 0xff; out[4 * i + 3] = r.length >> 8;
    out.set(r, off);
    off += r.length;
  });
  return out;
}

/**
 * Parses a macro buffer read back from the device. The table has no count
 * field: N = (offset of record 0) / 4. An all-0x00 or all-0xFF start is
 * treated as "no macros" (blank state is a guess, unconfirmed on hardware).
 */
export function decodeMacroBuffer(buf: Uint8Array): WireMacro[] {
  if (buf.length < 4) return [];
  const first = buf[0] | (buf[1] << 8);
  if (first === 0 || first === 0xffff) return [];
  if (first % 4 !== 0 || first > buf.length) throw new MacroWireError(`Bad first record offset ${first}.`);
  const n = first / 4;
  const out: WireMacro[] = [];
  for (let i = 0; i < n; i++) {
    const off = buf[4 * i] | (buf[4 * i + 1] << 8);
    const size = buf[4 * i + 2] | (buf[4 * i + 3] << 8);
    if (off < first || size < 1 || off + size > buf.length) throw new MacroWireError(`Bad table entry ${i}: offset ${off}, size ${size}.`);
    out.push(decodeMacroRecord(buf.subarray(off, off + size)));
  }
  return out;
}

// Frame header bytes 2..5 as written by the OEM chunk engine (0x48b350):
// [sub, 0x00, totalChunks, chunkIndex]. f75.ts calls these four bytes "addr".
function chunkAddr(total: number, index: number): number[] {
  return [0x00, 0x00, total & 0xff, index & 0xff];
}

function chunkCount(size: number): number {
  const n = Math.ceil(size / CHUNK_SIZE);
  if (n > 0xff) throw new MacroWireError(`${size} bytes needs ${n} chunks (max 255).`);
  return n;
}

/** 520-byte feature-report frames (report id at [0]) that upload a macro buffer. */
export function macroWriteFrames(buffer: Uint8Array): Uint8Array[] {
  const n = chunkCount(buffer.length);
  const frames: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    const chunk = buffer.subarray(i * CHUNK_SIZE, Math.min(buffer.length, (i + 1) * CHUNK_SIZE));
    const f = buildFrame(CMD_WRITE_MACRO, chunkAddr(n, i), chunk.length);
    f.set(chunk, HEADER_SIZE);
    frames.push(f);
  }
  return frames;
}

/** SET-then-GET request frames (cmd 0x85) that read `size` bytes of macro buffer. */
export function macroReadRequestFrames(size = MACRO_BUFFER_SIZE): Uint8Array[] {
  const n = chunkCount(size);
  return Array.from({ length: n }, (_, i) =>
    buildFrame(CMD_READ_MACRO, chunkAddr(n, i), Math.min(CHUNK_SIZE, size - i * CHUNK_SIZE)));
}

/** Concatenates the payloads (offset 8) of GET replies, in request order. */
export function joinMacroReadReplies(replies: Uint8Array[], size = MACRO_BUFFER_SIZE): Uint8Array {
  const out = new Uint8Array(size);
  replies.forEach((r, i) => {
    if (r.length < REPORT_SIZE) throw new MacroWireError(`Reply ${i} is ${r.length} bytes, expected ${REPORT_SIZE}.`);
    const len = Math.min(CHUNK_SIZE, size - i * CHUNK_SIZE);
    if (len > 0) out.set(r.subarray(HEADER_SIZE, HEADER_SIZE + len), i * CHUNK_SIZE);
  });
  return out;
}

// ── Key binding (keymap slot, cmd 0x03 blob from keybind.ts) ─────────────
export type RepeatMode = "count" | "untilReleased" | "untilAnyKey";

// keyinfo +0x0f values 0/1/2 -> slot byte 1 values 0x01/0x02/0x04 (certain);
// the 0/1/2 -> UI label mapping follows the UI string order (inferred).
export const REPEAT_MODE_BYTE: Record<RepeatMode, number> = { count: 0x01, untilReleased: 0x02, untilAnyKey: 0x04 };

export interface MacroBinding {
  /** 0-based position of the macro in the uploaded buffer's table. */
  macroIndex: number;
  mode: RepeatMode;
  /** Repeat count for mode "count" (1..255); the OEM writes 1 for the other modes. */
  count: number;
}

export function encodeMacroSlot(b: MacroBinding): Uint8Array {
  const mode = REPEAT_MODE_BYTE[b.mode];
  if (mode === undefined) throw new MacroWireError(`Unknown repeat mode ${String(b.mode)}.`);
  if (!Number.isInteger(b.macroIndex) || b.macroIndex < 0 || b.macroIndex >= MACRO_MAX_COUNT) {
    throw new MacroWireError(`Macro index ${b.macroIndex} out of range 0..${MACRO_MAX_COUNT - 1}.`);
  }
  let count = 1;
  if (b.mode === "count") {
    if (!Number.isInteger(b.count) || b.count < 1 || b.count > 0xff) throw new MacroWireError(`Repeat count ${b.count} out of range 1..255.`);
    count = b.count;
  }
  return Uint8Array.of(SLOT_TYPE_MACRO, mode, count, b.macroIndex);
}

export function decodeMacroSlot(slot: Uint8Array): MacroBinding | null {
  if (slot.length < 4 || slot[0] !== SLOT_TYPE_MACRO) return null;
  const mode = (Object.keys(REPEAT_MODE_BYTE) as RepeatMode[]).find(k => REPEAT_MODE_BYTE[k] === slot[1]);
  if (!mode) return null;
  return { macroIndex: slot[3], mode, count: slot[2] };
}

function slotStart(index: number): number {
  const { page, usage } = slotOffset(index);
  if (index < 0 || !Number.isInteger(index) || usage >= BLOB_SIZE - 2) throw new MacroWireError(`Slot index ${index} out of range.`);
  return page;
}

/** Writes a macro binding into a 520-byte keymap blob (keybind.ts layout). */
export function setMacroSlot(blob: Uint8Array, keyIndex: number, b: MacroBinding): void {
  blob.set(encodeMacroSlot(b), slotStart(keyIndex));
}

export function getMacroSlot(blob: Uint8Array, keyIndex: number): MacroBinding | null {
  const o = slotStart(keyIndex);
  return decodeMacroSlot(blob.subarray(o, o + 4));
}
