import { describe, expect, it, vi } from "vitest";
import { transact, readReport, configWriteFrames, paletteFrames, saveFrame } from "./output-report";
import { setEffect, setSleepTimer, applyPerKey } from "./webhid";
import { CFG_TEMPLATE, buildFrame, checksum, CMD_WRITE, SUBCMD_CONFIG } from "./protocol";
import { FakeDongleDevice, asHid } from "../test/fake-hid";

const log = vi.fn();

describe("transact (regression: listener attached only after sending)", () => {
  it("catches an echo that arrives while sendReport is still settling", async () => {
    const d = new FakeDongleDevice();
    d.echoSynchronously = true;
    const frame = buildFrame(0x09, 0x25, 1, new Uint8Array(15));
    const echo = await transact(asHid(d), frame, log);
    expect(echo).not.toBeNull();
    expect(Array.from(echo!)).toEqual(Array.from(frame));
  });
});

describe("readReport", () => {
  it("reads the DataView's window, not its whole buffer", async () => {
    const d = new FakeDongleDevice();
    const p = readReport(asHid(d), 50);
    const backing = new Uint8Array([0xee, 0xee, 1, 2, 3]);
    const ev = new Event("inputreport") as Event & { reportId: number; data: DataView };
    ev.reportId = 0x13;
    ev.data = new DataView(backing.buffer, 2, 3);
    d.dispatchEvent(ev);
    expect(Array.from((await p)!)).toEqual([0x13, 1, 2, 3]);
  });
});

describe("frame builders (byte-identical to the previous inline code)", () => {
  it("template config frames equal buildFrame(CMD_WRITE, SUBCMD_CONFIG, seq, CFG_TEMPLATE[seq])", () => {
    const frames = configWriteFrames(null, () => {});
    frames.forEach((f, seq) => expect(Array.from(f)).toEqual(Array.from(buildFrame(CMD_WRITE, SUBCMD_CONFIG, seq, CFG_TEMPLATE[seq]))));
  });
  it("recomputes the checksum after edits", () => {
    const [f0] = configWriteFrames(null, (seq, f) => { if (seq === 0) f[15] = 7; });
    expect(f0[15]).toBe(7);
    expect(f0[19]).toBe(checksum(f0));
  });
  it("palette has 37 frames with the custom color in entry 1", () => {
    const pal = paletteFrames([1, 2, 3]);
    expect(pal).toHaveLength(37);
    expect([pal[1][12], pal[1][13], pal[1][14], pal[1][16]]).toEqual([1, 2, 3, 0xff]);
    expect(Array.from(saveFrame().slice(0, 6))).toEqual([0x13, 0x0a, 0x01, 0x00, 0x04, 0x07]);
  });
});

describe("dongle config writes keep the debounce byte (frame 0 byte 8, docs/PROTOCOL.md)", () => {
  const frame0Writes = (d: FakeDongleDevice) => d.sent.filter(f => f[1] === 0x04 && f[2] === 0x0a && f[3] === 0);

  it("setEffect no longer forces it to 0x01", async () => {
    const d = new FakeDongleDevice();
    d.debounceByte = 0x03;
    await setEffect(asHid(d), 3, { colorful: true, speed: 2, brightness: 4 }, log);
    const [f0] = frame0Writes(d);
    expect(f0[8]).toBe(0x03);
    expect(f0[15]).toBe(3);
    expect(f0[19]).toBe(checksum(f0));
  });

  it("setSleepTimer and per-key apply leave it alone too", async () => {
    const d = new FakeDongleDevice();
    d.debounceByte = 0x04;
    await setSleepTimer(asHid(d), 5, log);
    await applyPerKey(asHid(d), { 1: [255, 0, 0] }, log);
    const writes = frame0Writes(d);
    expect(writes).toHaveLength(2);
    for (const f of writes) expect(f[8]).toBe(0x04);
  });
});
