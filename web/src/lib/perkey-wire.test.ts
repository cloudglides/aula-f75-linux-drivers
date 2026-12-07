import { describe, expect, it } from "vitest";
import {
  G5_CMD, G5_FRAME_SIZE, LED_RECORD_LEN, REC_CUSTOM_FLAG, REC_EFFECT, REC_GROUP,
  HW_EFFECT_SELF_DEFINE, GAME_PLANE_LEN, RGB_TAB_MAGIC_OFFSET,
  encodeG5Write, encodeG5ReadRequests, buildPsdReadRequest, buildLedReadRequest,
  buildGameReadRequest, hasLedMagic, patchLedRecordForSelfDefine, patchLedRecordForEffect,
  buildLedWriteFrame, encodeGamePlanes, decodeGamePlanes, buildGameWriteFrame,
  withRgbTabMagic, planSelfDefineSave, toHidrawLabArgs,
} from "./perkey-wire";
import { buildFrame, CMD_READ_REGION, CMD_READ_COLORS, CFG_ADDR, CFG_LEN, COLOR_LEN } from "./f75";
import { buildDirectFrame } from "./direct-mode";

const head = (f: Uint8Array) => Array.from(f.subarray(0, 8));

function validRecord(): Uint8Array {
  const r = new Uint8Array(LED_RECORD_LEN);
  for (let i = 0; i < 0x7e; i++) r[i] = (i * 7) & 0xff;
  r[0x7e] = 0x5a; r[0x7f] = 0xa5;
  return r;
}

describe("G5 framing (engine 0x48b350 / readers)", () => {
  it("writes one 128-byte chunk with total=1, index=0, len LE", () => {
    const fr = encodeG5Write(G5_CMD.SET_LED, 0, new Uint8Array(128).fill(0xab));
    expect(fr).toHaveLength(1);
    expect(fr[0]).toHaveLength(G5_FRAME_SIZE);
    expect(head(fr[0]!)).toEqual([0x06, 0x04, 0x00, 0x00, 0x01, 0x00, 0x80, 0x00]);
    expect(fr[0]![8]).toBe(0xab);
    expect(fr[0]![8 + 127]).toBe(0xab);
    expect(fr[0]![8 + 128]).toBe(0x00);
  });

  it("splits > 512 bytes into numbered chunks", () => {
    const fr = encodeG5Write(G5_CMD.SET_MACRO, 0, new Uint8Array(600));
    expect(fr.map(head)).toEqual([
      [0x06, 0x05, 0x00, 0x00, 0x02, 0x00, 0x00, 0x02],
      [0x06, 0x05, 0x00, 0x00, 0x02, 0x01, 0x58, 0x00],
    ]);
  });

  it("refuses empty payloads like the OEM engine", () => {
    expect(() => encodeG5Write(0x04, 0, new Uint8Array(0))).toThrow();
    expect(() => encodeG5ReadRequests(0x84, 0, 0)).toThrow();
  });

  it("PSD probe is 06 82 01 00 01 00 06 00", () => {
    const f = buildPsdReadRequest();
    expect(head(f)).toEqual([0x06, 0x82, 0x01, 0x00, 0x01, 0x00, 0x06, 0x00]);
    expect(f.subarray(8).every(b => b === 0)).toBe(true);
  });

  it("GetLED equals the app's existing config read (its 'address' 00 00 01 00 is sub/0/total/index)", () => {
    expect(buildLedReadRequest()).toEqual(buildFrame(CMD_READ_REGION, CFG_ADDR, CFG_LEN));
  });

  it("GetLedRgbTab equals the app's existing 'colour table' read", () => {
    expect(encodeG5ReadRequests(G5_CMD.GET_LED_RGB_TAB, 0, 512)[0]).toEqual(buildFrame(CMD_READ_COLORS, CFG_ADDR, COLOR_LEN));
  });

  it("GetGame asks for 3*MatrixLen = 384 bytes", () => {
    expect(head(buildGameReadRequest())).toEqual([0x06, 0x86, 0x00, 0x00, 0x01, 0x00, 0x80, 0x01]);
    expect(buildGameReadRequest(2)[2]).toBe(2);
  });

  it("SetRealData header matches direct-mode.ts (06 08 00 00 01 00 7A 01)", () => {
    const oem = encodeG5Write(G5_CMD.SET_REAL_DATA, 0, new Uint8Array(0x17a))[0]!;
    expect(head(oem)).toEqual([0x06, 0x08, 0x00, 0x00, 0x01, 0x00, 0x7a, 0x01]);
    const app = buildDirectFrame(new Map()); // report id stripped
    expect(Array.from(app.subarray(0, 7))).toEqual(head(oem).slice(1));
  });
});

describe("LED record (0x48d680)", () => {
  it("checks the 5A A5 magic at 0x7E", () => {
    expect(hasLedMagic(validRecord())).toBe(true);
    const bad = validRecord(); bad[0x7f] = 0;
    expect(hasLedMagic(bad)).toBe(false);
  });

  it("self-define sets [9]=1, [10]=21, [11]=0x20+group and keeps the rest", () => {
    const rec = validRecord();
    const out = patchLedRecordForSelfDefine(rec);
    expect(out[REC_CUSTOM_FLAG]).toBe(1);
    expect(out[REC_EFFECT]).toBe(HW_EFFECT_SELF_DEFINE);
    expect(out[REC_GROUP]).toBe(0x20);
    for (let i = 0; i < LED_RECORD_LEN; i++) {
      if (i === 9 || i === 10 || i === 11) continue;
      expect(out[i]).toBe(rec[i]);
    }
    expect(rec[9]).toBe(63); // input untouched
    expect(patchLedRecordForSelfDefine(rec, 1)[REC_GROUP]).toBe(0x21);
  });

  it("normal effect clears the custom flag", () => {
    const out = patchLedRecordForEffect(patchLedRecordForSelfDefine(validRecord()), 7);
    expect([out[9], out[10], out[11]]).toEqual([0, 7, 0x20]);
    expect(patchLedRecordForEffect(validRecord(), 21)[9]).toBe(1);
  });

  it("refuses a record without the magic", () => {
    expect(() => patchLedRecordForSelfDefine(new Uint8Array(128))).toThrow(/5A A5/);
  });

  it("SetLED frame is 06 04 00 00 01 00 80 00 + record", () => {
    const rec = patchLedRecordForSelfDefine(validRecord());
    const f = buildLedWriteFrame(rec);
    expect(head(f)).toEqual([0x06, 0x04, 0x00, 0x00, 0x01, 0x00, 0x80, 0x00]);
    expect(f.subarray(8, 136)).toEqual(rec);
    expect(() => buildLedWriteFrame(new Uint8Array(64))).toThrow();
  });
});

describe("Game planes (ApplySetting flag 0x10)", () => {
  it("places R/G/B in 126-byte planes by LED index, 384 bytes total", () => {
    const p = encodeGamePlanes({ 0: [255, 0, 0], 3: [0, 200, 0], 101: [1, 2, 3] });
    expect(p).toHaveLength(384);
    expect(p[0]).toBe(255);
    expect(p[GAME_PLANE_LEN + 3]).toBe(200);
    expect([p[101], p[GAME_PLANE_LEN + 101], p[2 * GAME_PLANE_LEN + 101]]).toEqual([1, 2, 3]);
    expect(Array.from(p.subarray(378))).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it("honours a different GameRGBIndex (INI default 2,1,0 = BGR planes)", () => {
    const p = encodeGamePlanes(new Map([[5, [10, 20, 30] as const]]), 128, [2, 1, 0]);
    expect([p[5], p[GAME_PLANE_LEN + 5], p[2 * GAME_PLANE_LEN + 5]]).toEqual([30, 20, 10]);
  });

  it("rejects indexes that would spill into the next plane", () => {
    expect(() => encodeGamePlanes({ 126: [1, 1, 1] })).toThrow(RangeError);
    expect(() => encodeGamePlanes({ [-1]: [1, 1, 1] })).toThrow(RangeError);
  });

  it("round-trips through decodeGamePlanes", () => {
    const p = encodeGamePlanes({ 7: [9, 8, 7], 125: [4, 5, 6] });
    const d = decodeGamePlanes(p);
    expect(d[7]).toEqual([9, 8, 7]);
    expect(d[125]).toEqual([4, 5, 6]);
    expect(d[0]).toEqual([0, 0, 0]);
  });

  it("SetGame frame is 06 06 <profile> 00 01 00 80 01 + planes", () => {
    const planes = encodeGamePlanes({ 0: [255, 0, 0] });
    const f = buildGameWriteFrame(planes);
    expect(head(f)).toEqual([0x06, 0x06, 0x00, 0x00, 0x01, 0x00, 0x80, 0x01]);
    expect(f[8]).toBe(255);
    expect(buildGameWriteFrame(planes, 3)[2]).toBe(3);
  });
});

describe("RgbTab / plan / helpers", () => {
  it("stamps 5A A5 at 0x1FA", () => {
    const t = withRgbTabMagic(new Uint8Array(512));
    expect([t[RGB_TAB_MAGIC_OFFSET], t[RGB_TAB_MAGIC_OFFSET + 1]]).toEqual([0x5a, 0xa5]);
    expect(t[0x1fe]).toBe(0);
    expect(() => withRgbTabMagic(new Uint8Array(10))).toThrow();
  });

  it("plans SetLED before SetGame, as ApplySetting does", () => {
    const plan = planSelfDefineSave(validRecord(), { 0: [255, 0, 0] });
    expect(plan.map(s => s.frame[1])).toEqual([G5_CMD.SET_LED, G5_CMD.SET_GAME]);
    expect(plan[0]!.frame[8 + REC_CUSTOM_FLAG]).toBe(1);
    expect(plan.every(s => s.delayBeforeMs >= 20)).toBe(true);
  });

  it("formats hidraw_lab featset args with trailing zeros trimmed", () => {
    expect(toHidrawLabArgs(buildPsdReadRequest())).toBe("06 82 01 00 01 00 06 00");
    const g = toHidrawLabArgs(buildGameWriteFrame(encodeGamePlanes({ 1: [0x11, 0, 0] })));
    expect(g).toBe("06 06 00 00 01 00 80 01 00 11");
  });
});
