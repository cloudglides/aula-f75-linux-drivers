import { afterEach, describe, expect, it } from "vitest";
import {
  buildDirectFrame, DIRECT_NUM_LEDS, PREVIEW_INTERVAL_MS, PREVIEW_MAX_FAILURES,
  isPreviewKeepaliveRunning, startPreviewKeepalive, stopPreviewKeepalive, buildBlankFrame,
} from "./direct-mode";
import { FakeWiredDevice, asHid, sleep } from "../test/fake-hid";

afterEach(() => stopPreviewKeepalive());

describe("buildDirectFrame", () => {
  it("lays out the documented header and LED data (d[n] = buf[n-1])", () => {
    const f = buildDirectFrame(new Map([[0, [1, 2, 3]], [DIRECT_NUM_LEDS - 1, [4, 5, 6]]]));
    expect(f).toHaveLength(519);
    expect([f[0], f[3], f[5], f[6]]).toEqual([0x08, 0x01, 0x7a, 0x01]);
    expect(Array.from(f.slice(7, 10))).toEqual([1, 2, 3]);
    expect(Array.from(f.slice(7 + 121 * 3, 10 + 121 * 3))).toEqual([4, 5, 6]);
  });

  it("ignores LED indexes outside 0..121 instead of writing past the LED data", () => {
    const f = buildDirectFrame(new Map([[122, [9, 9, 9]], [169, [9, 9, 9]], [-1, [9, 9, 9]], [2.5, [9, 9, 9]]]));
    expect(Array.from(f)).toEqual(Array.from(buildBlankFrame()));
  });
});

describe("preview heartbeat", () => {
  it("stops by itself once the device is closed (manual disconnect)", async () => {
    const d = new FakeWiredDevice();
    startPreviewKeepalive(asHid(d), buildBlankFrame());
    await sleep(PREVIEW_INTERVAL_MS * 2 + 20);
    expect(d.events.filter(e => e === "SET:08").length).toBeGreaterThan(0);
    d.opened = false;
    await sleep(PREVIEW_INTERVAL_MS + 20);
    expect(isPreviewKeepaliveRunning()).toBe(false);
    const sent = d.events.length;
    await sleep(PREVIEW_INTERVAL_MS * 2);
    expect(d.events.length).toBe(sent);
  });

  it("gives up after repeated send failures instead of retrying forever", async () => {
    const d = new FakeWiredDevice();
    d.failSet = () => true;
    startPreviewKeepalive(asHid(d), buildBlankFrame());
    await sleep(PREVIEW_INTERVAL_MS * (PREVIEW_MAX_FAILURES + 3));
    expect(isPreviewKeepaliveRunning()).toBe(false);
  });

  it("stopPreviewKeepalive(device) only stops the heartbeat of that device", () => {
    const a = new FakeWiredDevice(), b = new FakeWiredDevice();
    startPreviewKeepalive(asHid(a), buildBlankFrame());
    stopPreviewKeepalive(asHid(b));
    expect(isPreviewKeepaliveRunning()).toBe(true);
    stopPreviewKeepalive(asHid(a));
    expect(isPreviewKeepaliveRunning()).toBe(false);
  });
});
