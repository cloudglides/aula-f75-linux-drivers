import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  effectOffsetsFor, encodeBrightness, decodeBrightness, diffOffsets, classifySelect, diffSamples, selectCandidatesFromDiff,
  DEFAULT_EFFECT_SELECT_OFFSET, controlOffset, effectSelectOffset, calibratedOffsets, calibrate,
  snapshotConfig, restoreSnapshot, writeLightingRegion, type F75Layout,
} from "./f75-layout";
import { FakeWiredDevice, asHid, installStorage, validRegion } from "../test/fake-hid";

describe("DEFAULT_EFFECT_SELECT_OFFSET", () => {
  it("is the knob-probe confirmed current-effect slot (tracked 2→3→4→5 across knob cycles)", () => {
    expect(DEFAULT_EFFECT_SELECT_OFFSET).toBe(10);
  });
});

describe("diffSamples", () => {
  it("maps each offset that differs from the first sample to all its observed values", () => {
    const a = new Uint8Array([0, 5, 9]);
    const b = new Uint8Array([0, 6, 9]);
    const c = new Uint8Array([0, 7, 3]);
    const d = diffSamples([a, b, c]);
    expect([...d.keys()].sort()).toEqual([1, 2]);
    expect(d.get(1)).toEqual([5, 6, 7]);
    expect(d.get(2)).toEqual([9, 9, 3]);
  });
  it("returns an empty map for a single sample", () => {
    expect(diffSamples([new Uint8Array([1])]).size).toBe(0);
  });
});

describe("selectCandidatesFromDiff", () => {
  it("keeps offsets whose values stay within effect ids 0-18 and actually vary", () => {
    const d = new Map<number, number[]>([
      [12, [2, 3, 4]],
      [30, [9, 77, 9]],
      [40, [5, 5, 5]],
    ]);
    expect(selectCandidatesFromDiff(d)).toEqual([12]);
  });
});

describe("effectOffsetsFor", () => {
  it("places Ripple (id 7) at offsets 78-79 from the default table base", () => {
    expect(effectOffsetsFor(7)).toEqual({ bright: 78, speedColor: 79 });
  });
  it("is monotonic in id", () => {
    expect(effectOffsetsFor(3).bright).toBeLessThan(effectOffsetsFor(7).bright);
  });
});

describe("brightness encoding", () => {
  it("maps levels 0-4 to bytes 1,3,5,7,9 and back", () => {
    for (let lvl = 0; lvl <= 4; lvl++) expect(decodeBrightness(encodeBrightness(lvl))).toBe(lvl);
    expect(encodeBrightness(4)).toBe(9);
    expect(encodeBrightness(0)).toBe(1);
  });
});

describe("diffOffsets", () => {
  it("returns offsets that changed across probe readings", () => {
    const a = new Uint8Array(8); const b = new Uint8Array(8);
    a[3] = 1; b[3] = 2; b[5] = 9;
    expect(diffOffsets(new Map([[1, a], [2, b]]))).toEqual([3, 5]);
  });
});

describe("classifySelect", () => {
  it("finds the effect-select offset (varied, range-limited to 0-18, echoing a written id)", () => {
    const probes = new Map<number, Uint8Array>();
    for (const id of [1, 9, 18, 255]) {
      const r = new Uint8Array(16);
      r[15] = id; // select offset echoes in-range values and clamps 255 → 18
      if (id === 255) r[15] = 18;
      r[4] = id;   // plain storage offset echoes every value verbatim
      probes.set(id, r);
    }
    expect(classifySelect(probes)).toBe(15);
  });
  it("returns null when no offset is range-limited", () => {
    const probes = new Map<number, Uint8Array>();
    for (const id of [1, 9, 18, 255]) {
      const r = new Uint8Array(16); r[15] = id; probes.set(id, r);
    }
    expect(classifySelect(probes)).toBeNull();
  });
});

const log = vi.fn();
const layout = (o: Partial<F75Layout>): F75Layout =>
  ({ effectSelectOffset: 10, effects: {}, debounceOffset: null, sleepOffset: null, paletteColorOffset: null, ...o });

describe("stored layout offsets are validated (regression: any stored number was trusted)", () => {
  it("controlOffset accepts only integer control bytes 0..63", () => {
    expect(controlOffset(0)).toBe(0);
    expect(controlOffset(63)).toBe(63);
    for (const bad of [64, 73, 80, 127, 200, -1, 1.5, null, undefined, "10"]) expect(controlOffset(bad)).toBeNull();
  });
  it("effectSelectOffset falls back to the verified offset 10 for a bad stored value", () => {
    expect(effectSelectOffset(null)).toBe(10);
    expect(effectSelectOffset(layout({ effectSelectOffset: 12 }))).toBe(12);
    expect(effectSelectOffset(layout({ effectSelectOffset: 70 }))).toBe(10);
    expect(effectSelectOffset(layout({ effectSelectOffset: null }))).toBe(10);
  });
  it("calibratedOffsets is null without calibration and rejects table / select collisions", () => {
    expect(calibratedOffsets(null)).toEqual({ debounce: null, sleep: null });
    expect(calibratedOffsets(layout({ debounceOffset: 18, sleepOffset: 19 }))).toEqual({ debounce: 18, sleep: 19 });
    expect(calibratedOffsets(layout({ debounceOffset: 73, sleepOffset: 80 }))).toEqual({ debounce: null, sleep: null });
    expect(calibratedOffsets(layout({ debounceOffset: 10 })).debounce).toBeNull();
  });
});

describe("device-side layout helpers", () => {
  let restore: () => void;
  beforeEach(() => { restore = installStorage(); });
  afterEach(() => restore());

  it("calibrate writes the original region back when a probe write fails mid-way", async () => {
    const d = new FakeWiredDevice();
    d.region[10] = 5;
    const baseline = d.region.slice();
    let writes = 0;
    d.failSet = (cmd) => cmd === 0x04 && ++writes === 2; // the second fill-pattern write fails
    await expect(calibrate(asHid(d), log)).rejects.toThrow(/injected failure/);
    expect(Array.from(d.region)).toEqual(Array.from(baseline));
  });

  it("restoreSnapshot refuses a snapshot that is not a valid 128-byte region", async () => {
    localStorage.setItem("aula.f75.snapshot", JSON.stringify({ region: [1, 2, 3], colors: null, ts: 1 }));
    const d = new FakeWiredDevice();
    expect(await restoreSnapshot(asHid(d), log)).toBe(false);
    expect(d.regionWrites).toHaveLength(0);
  });

  it("snapshot then restore round-trips the region", async () => {
    const d = new FakeWiredDevice();
    d.region[20] = 0x99;
    expect(await snapshotConfig(asHid(d), log)).toBe(true);
    d.region = validRegion(1);
    expect(await restoreSnapshot(asHid(d), log)).toBe(true);
    expect(d.region[20]).toBe(0x99);
  });

  it("writeLightingRegion refuses malformed profile lighting (short, out of range, no trailer)", async () => {
    const d = new FakeWiredDevice();
    const noTrailer = new Array(128).fill(0);
    const outOfRange = Array.from(validRegion()); outOfRange[3] = 300;
    for (const bad of [[1, 2, 3], noTrailer, outOfRange, "x", undefined]) {
      await expect(writeLightingRegion(asHid(d), bad, log)).rejects.toThrow(/not a valid/);
    }
    expect(d.regionWrites).toHaveLength(0);
    await writeLightingRegion(asHid(d), Array.from(validRegion(7)), log);
    expect(d.region[0]).toBe(7);
  });
});
