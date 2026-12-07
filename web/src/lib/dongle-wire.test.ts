import { describe, expect, it } from "vitest";
import {
  DONGLE_CMD, DONGLE_FRAME_SIZE, WIRED_TO_DONGLE_CMD,
  dongleChecksum, dongleNeedsAck, encodeDongleWrite, encodeDongleRequest,
  buildDongleStatusQuery, buildDonglePsdQuery, buildDongleLedRead, buildDongleGameRead,
  buildDongleLedWrite, buildDongleGameWrite, buildDongleRgbTabWrite,
  parseDongleReply, parseDongleQueryReply, assembleDongleRead, parseDongleEvent, toHex,
} from "./dongle-wire";
import {
  buildFrame, CFG_TEMPLATE, PAL_TEMPLATE, PAL_ZEROS, PAL_LAST,
  CMD_READ, CMD_WRITE, CMD_COLOR, SUBCMD_CONFIG, SUBCMD_PALETTE, SUBCMD_CONFIRM,
} from "./protocol";
import { buildWirelessFrames } from "./wireless-mode";
import { encodeGamePlanes } from "./perkey-wire";

/** Rebuild a payload from F87-style template rows: row[0] = (nibble<<4)|len. */
function payloadFromRows(rows: number[][]): Uint8Array {
  const bytes: number[] = [];
  for (const r of rows) bytes.push(...r.slice(1, 1 + (r[0]! & 0x0f)));
  return Uint8Array.from(bytes);
}

function frame(bytes: number[]): Uint8Array {
  const f = new Uint8Array(DONGLE_FRAME_SIZE);
  f.set(bytes);
  f[19] = dongleChecksum(f);
  return f;
}

describe("CDev3632 framing (AccessData 0x486260)", () => {
  it("checksum is the byte sum of 0..18", () => {
    const f = new Uint8Array(20);
    f[0] = 0x13; f[1] = 0x07; f[2] = 0x01; f[19] = 0xee;
    expect(dongleChecksum(f)).toBe(0x1b);
  });

  it("packetises 14 bytes per frame with (nibble<<4)|len", () => {
    const fr = encodeDongleWrite(DONGLE_CMD.SET_MATRIX, 1, Uint8Array.from({ length: 30 }, (_, i) => i + 1));
    expect(fr).toHaveLength(3);
    expect(fr.map(f => [f[0], f[1], f[2], f[3], f[4]])).toEqual([
      [0x13, 0x01, 3, 0, 0x1e], [0x13, 0x01, 3, 1, 0x1e], [0x13, 0x01, 3, 2, 0x12],
    ]);
    expect(fr[2]![5]).toBe(29);
    expect(fr[2]![6]).toBe(30);
    expect(fr.every(f => f[19] === dongleChecksum(f))).toBe(true);
    expect(() => encodeDongleWrite(1, 0, new Uint8Array(0))).toThrow();
  });

  it("LED record → 10 frames; identical to the app's CFG_TEMPLATE config write", () => {
    const rec = payloadFromRows(CFG_TEMPLATE);
    expect(rec).toHaveLength(128);
    expect([rec[0x7e], rec[0x7f]]).toEqual([0x5a, 0xa5]);
    expect([rec[11], rec[0x38], rec[0x39]]).toEqual([0x20, 0xff, 0xff]); // StartGp, OEM ff ff
    const oem = buildDongleLedWrite(rec);
    const app = CFG_TEMPLATE.map((row, seq) => buildFrame(CMD_WRITE, SUBCMD_CONFIG, seq, row));
    expect(oem).toEqual(app);
  });

  it("RgbTab → 37 frames; identical to the app's palette write; magic at 0x1FA", () => {
    const rows = Array.from({ length: 37 }, (_, i) =>
      i < PAL_TEMPLATE.length ? PAL_TEMPLATE[i]! : i === 36 ? PAL_LAST : PAL_ZEROS);
    const tab = payloadFromRows(rows);
    expect(tab).toHaveLength(512);
    expect([tab[0x1fa], tab[0x1fb]]).toEqual([0x5a, 0xa5]);
    const oem = buildDongleRgbTabWrite(tab);
    expect(oem).toEqual(rows.map((r, i) => buildFrame(CMD_COLOR, SUBCMD_PALETTE, i, r)));
  });

  it("Game planes (384 B) → 28 frames, last carries 6 bytes", () => {
    const fr = buildDongleGameWrite(encodeGamePlanes({ 0: [255, 0, 0] }));
    expect(fr).toHaveLength(28);
    expect(fr[0]!.subarray(0, 6)).toEqual(Uint8Array.from([0x13, 0x02, 28, 0, 0x0e, 255]));
    expect(fr[27]![4]).toBe(0x06);
    expect(buildDongleGameWrite(new Uint8Array(384), 1)[0]![4]).toBe(0x1e);
  });

  it("0x88 real-data packing equals wireless-mode.ts (nibble 1, no ack)", () => {
    const frames = buildWirelessFrames(new Map([[0, [255, 0, 0]], [5, [0, 255, 0]], [9, [0, 0, 255]]]), 1);
    const data = Uint8Array.from(frames.flatMap(f => Array.from(f.subarray(5, 5 + (f[4]! & 0x0f)))));
    expect(encodeDongleWrite(DONGLE_CMD.REAL_DATA, 1, data)).toEqual(frames);
    expect(dongleNeedsAck(DONGLE_CMD.REAL_DATA)).toBe(false);
  });
});

describe("requests", () => {
  it("status/PSD/GetLED/GetGame requests", () => {
    expect(toHex(buildDongleStatusQuery())).toBe("13 07 01 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 1b");
    expect(buildDonglePsdQuery()[1]).toBe(0x05);
    expect(buildDonglePsdQuery()[19]).toBe(0x19);
    expect(buildDongleLedRead()[19]).toBe(0x58);
    expect(Array.from(buildDongleGameRead(2).subarray(0, 5))).toEqual([0x13, 0x42, 0x01, 0x00, 0x20]);
  });

  it("GetLED request equals the app's readConfig request", () => {
    expect(buildDongleLedRead()).toEqual(buildFrame(CMD_READ, SUBCMD_CONFIRM, 0, new Uint8Array(15)));
    expect(encodeDongleRequest(DONGLE_CMD.GET_LED)).toEqual(buildDongleLedRead());
  });

  it("ack policy mirrors AccessData", () => {
    expect(dongleNeedsAck(DONGLE_CMD.SET_LED)).toBe(true);
    expect(dongleNeedsAck(DONGLE_CMD.SET_GAME)).toBe(true);
    expect(dongleNeedsAck(DONGLE_CMD.RESET_DEVICE)).toBe(false);
    expect(dongleNeedsAck(DONGLE_CMD.LIGHTBAR_MUSIC)).toBe(false);
  });

  it("maps wired commands to dongle commands", () => {
    expect(WIRED_TO_DONGLE_CMD[0x06]).toBe(DONGLE_CMD.SET_GAME);
    expect(WIRED_TO_DONGLE_CMD[0x0a]).toBe(DONGLE_CMD.SET_LED_RGB_TAB);
    expect(WIRED_TO_DONGLE_CMD[0x84]).toBe(DONGLE_CMD.GET_LED);
    expect(WIRED_TO_DONGLE_CMD[0x03]).toBe(DONGLE_CMD.SET_MATRIX);
  });
});

describe("replies and events", () => {
  it("classifies acks in the OEM order", () => {
    expect(parseDongleReply(frame([0xff]), 0x04).kind).toBe("fail");
    expect(parseDongleReply(frame([0x13, 0x09, 0x81]), 0x04).kind).toBe("nak");
    expect(parseDongleReply(frame([0x13, 0x09, 0x01]), 0x04).kind).toBe("other");
    const ok = parseDongleReply(frame([0x13, 0x44, 0x0a, 0x09, 0x02, 0x5a, 0xa5, 0x77]), 0x44);
    expect(ok).toEqual({ kind: "ok", cmd: 0x44, total: 10, index: 9, data: Uint8Array.from([0x5a, 0xa5]) });
  });

  it("query path treats bit 7 of [1] as a device CRC error", () => {
    expect(parseDongleQueryReply(frame([0x13, 0x87, 0x01]), 0x07).kind).toBe("nak");
    expect(parseDongleQueryReply(frame([0x13, 0x05, 0x01]), 0x07).kind).toBe("other");
    const ok = parseDongleQueryReply(frame([0x13, 0x07, 0x01, 0x00, 0x01, 0x01]), 0x07);
    expect(ok.kind === "ok" && Array.from(ok.data)).toEqual([1]);
  });

  it("reassembles a multi-frame read regardless of arrival order and noise", () => {
    const rec = Uint8Array.from({ length: 128 }, (_, i) => i);
    const replies = encodeDongleWrite(DONGLE_CMD.GET_LED, 0, rec);
    const noisy = [replies[3]!, frame([0x13, 0x0a, 0, 0, 0, 2, 1]), ...replies.filter((_, i) => i !== 3)];
    expect(assembleDongleRead(noisy, DONGLE_CMD.GET_LED)).toEqual(rec);
    expect(assembleDongleRead(replies.slice(1), DONGLE_CMD.GET_LED)).toBeNull();
    expect(assembleDongleRead([], DONGLE_CMD.GET_LED)).toBeNull();
  });

  it("parses the unsolicited online event", () => {
    expect(parseDongleEvent(frame([0x13, 0x0a, 0, 0, 0, 0x02, 0x01]))).toEqual({ type: 2, value: 1 });
    expect(parseDongleEvent(frame([0x13, 0x04]))).toBeNull();
  });
});
