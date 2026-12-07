import { describe, expect, it } from "vitest";
import {
  CHUNK_SIZE, CMD_READ_MACRO, CMD_WRITE_MACRO, MACRO_BUFFER_SIZE, MACRO_DELAY_MAX, MACRO_MAX_COUNT,
  MacroWireError, MOUSE_BUTTON, type WireMacro,
  decodeMacroBuffer, decodeMacroEvent, decodeMacroRecord, decodeMacroSlot,
  encodeMacroBuffer, encodeMacroEvent, encodeMacroRecord, encodeMacroSlot,
  getMacroSlot, joinMacroReadReplies, keyEvent, macroReadRequestFrames, macroWriteFrames,
  setMacroSlot, tap,
} from "./macro-wire";
import { emptyBlob, getSlot, LAYER_BASE, validateBlob } from "./keybind";
import { REPORT_SIZE } from "./f75";

const bytes = (u: Uint8Array) => [...u];

// "ab": tap A (usage 0x04) held 20 ms, then 30 ms gap. Hand-assembled from
// the OEM serializer at 0x48cd70: [nameLen][UTF-16LE name][4-byte events].
const AB: WireMacro = { name: "ab", events: tap(0x04, 20, 30) };
const AB_RECORD = [0x04, 0x61, 0x00, 0x62, 0x00, 0x00, 0x00, 0x14, 0x04, 0x80, 0x00, 0x1e, 0x04];

describe("macro events", () => {
  it("packs release bit, type nibble, 20-bit big-endian delay and code", () => {
    expect(bytes(encodeMacroEvent({ type: "key", release: false, code: 0x04, delayMs: 20 }))).toEqual([0x00, 0x00, 0x14, 0x04]);
    expect(bytes(encodeMacroEvent({ type: "modifier", release: false, code: 0xe1, delayMs: 0x12345 }))).toEqual([0x11, 0x23, 0x45, 0xe1]);
    expect(bytes(encodeMacroEvent({ type: "modifier", release: true, code: 0xe1, delayMs: 0 }))).toEqual([0x90, 0x00, 0x00, 0xe1]);
    expect(bytes(encodeMacroEvent({ type: "mouse", release: true, code: MOUSE_BUTTON.left, delayMs: 0 }))).toEqual([0xa0, 0x00, 0x00, 0x01]);
    expect(bytes(encodeMacroEvent({ type: "moveX", release: false, code: 5, delayMs: 10 }))).toEqual([0x30, 0x00, 0x0a, 0x05]);
    expect(bytes(encodeMacroEvent({ type: "wheel", release: false, code: -1, delayMs: 0 }))).toEqual([0x50, 0x00, 0x00, 0xff]);
    expect(bytes(encodeMacroEvent({ type: "key", release: false, code: 0x2c, delayMs: MACRO_DELAY_MAX }))).toEqual([0x0f, 0xff, 0xff, 0x2c]);
  });
  it("round-trips, sign-extending move/wheel deltas", () => {
    for (const e of [
      keyEvent(0x29, false, 7), keyEvent(0xe7, true, 0xfffff),
      { type: "mouse" as const, release: false, code: MOUSE_BUTTON.button5, delayMs: 1 },
      { type: "moveY" as const, release: false, code: -128, delayMs: 3 },
      { type: "wheel" as const, release: false, code: 127, delayMs: 0 },
    ]) expect(decodeMacroEvent(encodeMacroEvent(e))).toEqual(e);
  });
  it("keyEvent routes 0xe0..0xe7 to the modifier type like the OEM", () => {
    expect(keyEvent(0xe0, false).type).toBe("modifier");
    expect(keyEvent(0x04, false).type).toBe("key");
  });
  it("rejects out-of-range values", () => {
    expect(() => encodeMacroEvent({ type: "key", release: false, code: 4, delayMs: MACRO_DELAY_MAX + 1 })).toThrow(MacroWireError);
    expect(() => encodeMacroEvent({ type: "key", release: false, code: 4, delayMs: -1 })).toThrow(MacroWireError);
    expect(() => encodeMacroEvent({ type: "key", release: false, code: 0, delayMs: 0 })).toThrow(MacroWireError);
    expect(() => encodeMacroEvent({ type: "wheel", release: true, code: 1, delayMs: 0 })).toThrow(MacroWireError);
    expect(() => encodeMacroEvent({ type: "moveX", release: false, code: 0, delayMs: 0 })).toThrow(MacroWireError);
    expect(() => encodeMacroEvent({ type: "moveX", release: false, code: 200, delayMs: 0 })).toThrow(MacroWireError);
    expect(() => decodeMacroEvent(Uint8Array.of(0x60, 0, 0, 1))).toThrow(MacroWireError);
  });
});

describe("macro records", () => {
  it("matches the hand-assembled golden record", () => {
    expect(bytes(encodeMacroRecord(AB))).toEqual(AB_RECORD);
    expect(decodeMacroRecord(Uint8Array.from(AB_RECORD))).toEqual(AB);
  });
  it("truncates names to 30 UTF-16 units (OEM wcsnlen(name, 30))", () => {
    const r = encodeMacroRecord({ name: "x".repeat(40), events: [] });
    expect(r[0]).toBe(60);
    expect(r).toHaveLength(61);
    expect(decodeMacroRecord(r).name).toBe("x".repeat(30));
  });
  it("does not split a surrogate pair at the truncation point", () => {
    const r = encodeMacroRecord({ name: "y".repeat(29) + "😀", events: [] });
    expect(decodeMacroRecord(r).name).toBe("y".repeat(29));
  });
  it("rejects malformed records", () => {
    expect(() => decodeMacroRecord(Uint8Array.of(0x03, 0, 0, 0))).toThrow(MacroWireError);
    expect(() => decodeMacroRecord(Uint8Array.of(0x00, 0, 0))).toThrow(MacroWireError);
  });
});

describe("macro buffer", () => {
  it("prefixes a {u16 offset, u16 size} table with absolute offsets", () => {
    expect(bytes(encodeMacroBuffer([AB]))).toEqual([0x04, 0x00, 0x0d, 0x00, ...AB_RECORD]);
    const two = encodeMacroBuffer([AB, { name: "", events: [keyEvent(0x05, false), keyEvent(0x05, true)] }]);
    expect(bytes(two.subarray(0, 8))).toEqual([0x08, 0x00, 0x0d, 0x00, 0x15, 0x00, 0x09, 0x00]);
    expect(bytes(two.subarray(0x15))).toEqual([0x00, 0x00, 0x00, 0x00, 0x05, 0x80, 0x00, 0x00, 0x05]);
  });
  it("round-trips several macros", () => {
    const ms: WireMacro[] = [
      AB,
      { name: "Ctrl+C", events: [keyEvent(0xe0, false, 5), ...tap(0x06), keyEvent(0xe0, true)] },
      { name: "click", events: [
        { type: "mouse", release: false, code: MOUSE_BUTTON.left, delayMs: 15 },
        { type: "mouse", release: true, code: MOUSE_BUTTON.left, delayMs: 15 },
        { type: "wheel", release: false, code: -3, delayMs: 100 },
      ] },
    ];
    expect(decodeMacroBuffer(encodeMacroBuffer(ms))).toEqual(ms);
  });
  it("encodes nothing for zero macros (OEM skips SetMacro then)", () => {
    expect(encodeMacroBuffer([])).toHaveLength(0);
    expect(macroWriteFrames(new Uint8Array(0))).toEqual([]);
  });
  it("enforces count and size limits", () => {
    const tiny: WireMacro = { name: "", events: [] };
    expect(() => encodeMacroBuffer(Array(MACRO_MAX_COUNT + 1).fill(tiny))).toThrow(MacroWireError);
    expect(encodeMacroBuffer(Array(MACRO_MAX_COUNT).fill(tiny))).toHaveLength(MACRO_MAX_COUNT * 5);
    const big: WireMacro = { name: "", events: Array(1100).fill(keyEvent(4, false)) };
    expect(() => encodeMacroBuffer([big])).toThrow(MacroWireError);
    expect(() => encodeMacroBuffer([big], 8192)).not.toThrow();
  });
  it("treats blank (0x00 / 0xFF) buffers as empty and rejects garbage", () => {
    expect(decodeMacroBuffer(new Uint8Array(MACRO_BUFFER_SIZE))).toEqual([]);
    expect(decodeMacroBuffer(new Uint8Array(MACRO_BUFFER_SIZE).fill(0xff))).toEqual([]);
    expect(() => decodeMacroBuffer(Uint8Array.of(0x05, 0x00, 0x01, 0x00, 0x00))).toThrow(MacroWireError);
    expect(() => decodeMacroBuffer(Uint8Array.of(0x04, 0x00, 0x40, 0x00, 0x00))).toThrow(MacroWireError);
  });
});

describe("macro frames", () => {
  it("wraps the buffer into 520-byte cmd 0x05 frames with [sub,0,total,index,len]", () => {
    const [f] = macroWriteFrames(encodeMacroBuffer([AB]));
    expect(f).toHaveLength(REPORT_SIZE);
    expect(bytes(f.subarray(0, 8))).toEqual([0x06, CMD_WRITE_MACRO, 0x00, 0x00, 0x01, 0x00, 0x11, 0x00]);
    expect(bytes(f.subarray(8, 8 + 17))).toEqual([0x04, 0x00, 0x0d, 0x00, ...AB_RECORD]);
    expect(f.subarray(8 + 17).every(b => b === 0)).toBe(true);
  });
  it("splits at 512 bytes and numbers the chunks", () => {
    const buf = new Uint8Array(1000).map((_, i) => i & 0xff);
    const fs = macroWriteFrames(buf);
    expect(fs).toHaveLength(2);
    expect(bytes(fs[0].subarray(0, 8))).toEqual([0x06, 0x05, 0x00, 0x00, 0x02, 0x00, 0x00, 0x02]);
    expect(bytes(fs[1].subarray(0, 8))).toEqual([0x06, 0x05, 0x00, 0x00, 0x02, 0x01, 0xe8, 0x01]);
    expect(fs[1][8]).toBe(CHUNK_SIZE & 0xff);
  });
  it("builds cmd 0x85 read requests and reassembles replies (payload at offset 8)", () => {
    const reqs = macroReadRequestFrames();
    expect(reqs).toHaveLength(MACRO_BUFFER_SIZE / CHUNK_SIZE);
    expect(bytes(reqs[3].subarray(0, 8))).toEqual([0x06, CMD_READ_MACRO, 0x00, 0x00, 0x08, 0x03, 0x00, 0x02]);
    expect(reqs[3].subarray(8).every(b => b === 0)).toBe(true);
    const buf = encodeMacroBuffer([AB, { name: "q", events: tap(0x14) }]);
    const padded = new Uint8Array(MACRO_BUFFER_SIZE); padded.set(buf);
    const replies = macroWriteFrames(padded); // same payload position as a GET reply
    expect(decodeMacroBuffer(joinMacroReadReplies(replies))).toEqual(decodeMacroBuffer(buf));
  });
});

describe("macro key binding", () => {
  it("encodes the keymap slot as [0x03, mode, count, index]", () => {
    expect(bytes(encodeMacroSlot({ macroIndex: 2, mode: "count", count: 3 }))).toEqual([0x03, 0x01, 0x03, 0x02]);
    expect(bytes(encodeMacroSlot({ macroIndex: 0, mode: "untilReleased", count: 9 }))).toEqual([0x03, 0x02, 0x01, 0x00]);
    expect(bytes(encodeMacroSlot({ macroIndex: 7, mode: "untilAnyKey", count: 0 }))).toEqual([0x03, 0x04, 0x01, 0x07]);
    expect(() => encodeMacroSlot({ macroIndex: 0, mode: "count", count: 0 })).toThrow(MacroWireError);
    expect(() => encodeMacroSlot({ macroIndex: MACRO_MAX_COUNT, mode: "count", count: 1 })).toThrow(MacroWireError);
  });
  it("decodes only macro slots", () => {
    expect(decodeMacroSlot(Uint8Array.of(0x03, 0x01, 0x05, 0x01))).toEqual({ macroIndex: 1, mode: "count", count: 5 });
    expect(decodeMacroSlot(Uint8Array.of(0x00, 0x00, 0x00, 0x04))).toBeNull();
    expect(decodeMacroSlot(Uint8Array.of(0x03, 0x08, 0x01, 0x00))).toBeNull();
  });
  it("writes into the keybind blob geometry without breaking it", () => {
    const blob = emptyBlob(LAYER_BASE);
    setMacroSlot(blob, 9, { macroIndex: 4, mode: "count", count: 2 });
    expect(bytes(blob.subarray(44, 48))).toEqual([0x03, 0x01, 0x02, 0x04]);
    expect(getSlot(blob, 9)).toEqual({ page: 0x03, usage: 0x04 });
    expect(getMacroSlot(blob, 9)).toEqual({ macroIndex: 4, mode: "count", count: 2 });
    expect(getMacroSlot(blob, 10)).toBeNull();
    expect(() => validateBlob(blob)).not.toThrow();
    expect(() => setMacroSlot(blob, 127, { macroIndex: 0, mode: "count", count: 1 })).toThrow(MacroWireError);
  });
});
