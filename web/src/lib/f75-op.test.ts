import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setSleepTimer, setDebounce, applyPerKey, setEffect, factoryReset, readConfig } from "./webhid";
import { isFeatureTransport } from "./f75";
import { WIRED_PID, SELF_DEFINE_EFFECT } from "./protocol";
import { effectOffsetsFor, saveLayout, type F75Layout } from "./f75-layout";
import { startPreviewKeepalive, stopPreviewKeepalive, buildBlankFrame } from "./direct-mode";
import { FakeWiredDevice, asHid, installStorage, sleep, validRegion } from "../test/fake-hid";

const log = vi.fn();
let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(); });
afterEach(() => { stopPreviewKeepalive(); restoreStorage(); });

function calibrated(debounceOffset: number | null, sleepOffset: number | null): F75Layout {
  return { effectSelectOffset: 10, effects: {}, debounceOffset, sleepOffset, paletteColorOffset: null };
}

describe("feature branch dispatch", () => {
  it("uses only feature-report writes for wired settings ops (no output 0x13 / save)", async () => {
    expect(isFeatureTransport(WIRED_PID)).toBe(true);
    saveLayout(calibrated(18, 19));
    const d = new FakeWiredDevice();
    await setSleepTimer(asHid(d), 3, log);
    await setDebounce(asHid(d), 2, log);
    expect(d.configCmds().every(e => e === "SET:04" || e === "SET:84")).toBe(true);
    expect(d.configCmds()).toContain("SET:04");
  });

  it("refuses to write an empty per-key map (would black the board out)", async () => {
    const d = new FakeWiredDevice();
    await applyPerKey(asHid(d), {}, log);
    expect(d.events).toHaveLength(0);
  });

  it("per-key apply enters the self-define slot (22) before uploading colors", async () => {
    const d = new FakeWiredDevice();
    d.region[10] = 3;
    await applyPerKey(asHid(d), { 5: [255, 0, 0] }, log);
    expect(d.region[10]).toBe(SELF_DEFINE_EFFECT + 1);
    expect(d.configCmds().indexOf("SET:04")).toBeLessThan(d.configCmds().indexOf("SET:0a"));
  });
});

describe("wired debounce / sleep offsets (regression: defaults pointed into the effect table)", () => {
  it("does not touch the keyboard when no calibrated offset exists", async () => {
    const d = new FakeWiredDevice();
    await expect(setDebounce(asHid(d), 2, log)).rejects.toThrow(/debounce offset isn't known/);
    await expect(setSleepTimer(asHid(d), 5, log)).rejects.toThrow(/sleep-timer offset isn't known/);
    expect(d.events).toHaveLength(0);
  });

  it("never treats an effect-table offset from a stored layout as the debounce/sleep byte", async () => {
    // 73 = effect 4's speed/color byte, 80 = effect 8's brightness byte (the old fallbacks).
    saveLayout(calibrated(73, 80));
    const d = new FakeWiredDevice();
    await expect(setDebounce(asHid(d), 2, log)).rejects.toThrow();
    await expect(setSleepTimer(asHid(d), 5, log)).rejects.toThrow();
    expect(d.regionWrites).toHaveLength(0);
  });

  it("writes only the calibrated control byte and leaves the effect table + trailer alone", async () => {
    saveLayout(calibrated(18, 19));
    const d = new FakeWiredDevice();
    for (let i = 64; i < 126; i++) d.region[i] = i;
    const before = d.region.slice();
    await setDebounce(asHid(d), 2, log);
    await setSleepTimer(asHid(d), 5, log);
    expect(d.region[18]).toBe(1);
    expect(d.region[19]).toBe(10);
    for (let i = 0; i < 128; i++) if (i !== 18 && i !== 19) expect(d.region[i]).toBe(before[i]);
  });
});

describe("read-modify-write safety", () => {
  it("refuses to write back a config read without the 5A A5 trailer", async () => {
    const d = new FakeWiredDevice();
    d.region = new Uint8Array(128); // no trailer: a noise / bad read
    await expect(setEffect(asHid(d), 3, { brightness: 4 }, log)).rejects.toThrow(/5A A5/);
    expect(d.regionWrites).toHaveLength(0);
  });

  it("factory reset keeps the control bytes and trailer instead of zeroing them", async () => {
    const d = new FakeWiredDevice();
    for (let i = 0; i < 64; i++) d.region[i] = 0x30 + (i % 16);
    const control = d.region.slice(0, 64);
    await factoryReset(asHid(d), log);
    expect(Array.from(d.region.slice(0, 64))).toEqual(Array.from(control));
    expect(d.region[126]).toBe(0x5a);
    expect(d.region[127]).toBe(0xa5);
    expect(d.region[effectOffsetsFor(7).bright]).toBe(9);
    expect(d.region[effectOffsetsFor(7).speedColor]).toBe(0x47);
    expect(d.region[effectOffsetsFor(0).speedColor]).toBe(0);
  });

  it("restores the previous region when the color-table upload fails (board not left in slot 22)", async () => {
    const d = new FakeWiredDevice();
    d.region[10] = 3;
    d.failSet = (cmd) => cmd === 0x0a;
    await expect(applyPerKey(asHid(d), { 5: [255, 0, 0] }, log)).rejects.toThrow(/injected failure/);
    expect(d.regionWrites.map(r => r[10])).toEqual([SELF_DEFINE_EFFECT + 1, 3]);
    expect(d.region[10]).toBe(3);
  });
});

describe("setEffect speed|color byte (wired)", () => {
  const slot = effectOffsetsFor(4).speedColor;

  it("a custom color clears the colorful nibble (was inverted: custom color set it)", async () => {
    const d = new FakeWiredDevice();
    d.region[slot] = 0x47;
    await setEffect(asHid(d), 4, { colorRgb: [255, 0, 0], colorful: false, speed: 2, brightness: 4 }, log);
    expect(d.region[slot]).toBe(0x20);
    expect(d.region[10]).toBe(4);
  });

  it("colorful sets the nibble", async () => {
    const d = new FakeWiredDevice();
    d.region[slot] = 0x20;
    await setEffect(asHid(d), 4, { colorRgb: null, colorful: true, speed: 3, brightness: 4 }, log);
    expect(d.region[slot]).toBe(0x37);
  });

  it("without a speed and not colorful, leaves the byte untouched", async () => {
    const d = new FakeWiredDevice();
    d.region[effectOffsetsFor(1).speedColor] = 0x44;
    await setEffect(asHid(d), 1, { colorRgb: [0, 0, 255], colorful: false, speed: null, brightness: 2 }, log);
    expect(d.region[effectOffsetsFor(1).speedColor]).toBe(0x44);
  });

  it("rejects the self-define slot and unknown ids without touching the device", async () => {
    const d = new FakeWiredDevice();
    await expect(setEffect(asHid(d), SELF_DEFINE_EFFECT, {}, log)).rejects.toThrow(/Per-Key/);
    await expect(setEffect(asHid(d), 99, {}, log)).rejects.toThrow(/Unknown effect/);
    expect(d.events).toHaveLength(0);
  });
});

describe("one serialised queue per device", () => {
  it("concurrent read-modify-writes do not lose each other's change", async () => {
    saveLayout(calibrated(18, 19));
    const d = new FakeWiredDevice();
    d.receiveDelayMs = 5;
    await Promise.all([
      setEffect(asHid(d), 3, { colorful: true, speed: 2, brightness: 4 }, log),
      setDebounce(asHid(d), 5, log),
      setSleepTimer(asHid(d), 10, log),
    ]);
    expect(d.region[10]).toBe(3);   // effect select
    expect(d.region[18]).toBe(4);   // debounce
    expect(d.region[19]).toBe(20);  // sleep
  });

  it("the direct-mode heartbeat never lands between a read's SET and its GET", async () => {
    const d = new FakeWiredDevice();
    d.sendDelayMs = 30; // a SET still in flight when the next heartbeat tick fires
    startPreviewKeepalive(asHid(d), buildBlankFrame());
    await sleep(120);
    expect(d.events).toContain("SET:08");
    for (let i = 0; i < 5; i++) {
      const r = await readConfig(asHid(d), log, 1);
      expect(r).toEqual(validRegion());
    }
    for (let i = 0; i < d.events.length; i++) {
      if (d.events[i] === "SET:84") expect(d.events[i + 1]).toBe("GET");
    }
  });
});
