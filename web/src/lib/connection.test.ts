import { describe, expect, it, vi } from "vitest";
import {
  connectionKind, wiredOnlyReason, anyLinkReason, interfaceWarning, requestFilters, runDeviceOp, releaseDevice,
} from "./connection";
import { isPreviewKeepaliveRunning, startPreviewKeepalive, buildBlankFrame } from "./direct-mode";
import { isDeviceBusy, runExclusive } from "./hid-lock";
import { FakeDongleDevice, FakeWiredDevice, asHid } from "../test/fake-hid";

const log = vi.fn();

describe("connectionKind / reasons", () => {
  it("classifies none / wired / dongle", () => {
    expect(connectionKind(null)).toBe("none");
    const closed = new FakeWiredDevice(); closed.opened = false;
    expect(connectionKind(asHid(closed))).toBe("none");
    expect(connectionKind(asHid(new FakeWiredDevice()))).toBe("wired");
    expect(connectionKind(asHid(new FakeDongleDevice()))).toBe("dongle");
  });
  it("cable-only controls are off for the dongle; animations work on any link", () => {
    expect(wiredOnlyReason("wired")).toBeNull();
    expect(wiredOnlyReason("dongle")).toMatch(/only supports Animations/);
    expect(wiredOnlyReason("none")).toMatch(/Connect/);
    expect(anyLinkReason("dongle")).toBeNull();
    expect(anyLinkReason("none")).toMatch(/Connect/);
  });
});

describe("runDeviceOp", () => {
  it("refuses a cable-only operation over the dongle without running it", async () => {
    const run = vi.fn(async () => 1);
    const res = await runDeviceOp({ device: asHid(new FakeDongleDevice()), need: "wired", label: "Apply effect", log, run });
    expect(run).not.toHaveBeenCalled();
    expect(res).toEqual({ ok: false, error: expect.stringMatching(/Apply effect: .*dongle/) });
  });
  it("reports not-connected instead of running", async () => {
    const run = vi.fn(async () => 1);
    const res = await runDeviceOp({ device: null, need: "any", label: "X", log, run });
    expect(run).not.toHaveBeenCalled();
    expect(res.ok).toBe(false);
  });
  it("turns a thrown error into a message (no rejected promise)", async () => {
    const res = await runDeviceOp({ device: asHid(new FakeWiredDevice()), need: "wired", label: "Set debounce", log,
      run: async () => { throw new Error("offset unknown"); } });
    expect(res).toEqual({ ok: false, error: "Set debounce failed: offset unknown" });
  });
  it("says 'interrupted' when the device went away mid-operation", async () => {
    const d = new FakeWiredDevice();
    const res = await runDeviceOp({ device: asHid(d), need: "wired", label: "Apply effect", log,
      run: async () => { d.opened = false; throw new Error("device closed"); } });
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toMatch(/interrupted — the keyboard disconnected/);
  });
  it("passes the value through on success", async () => {
    const res = await runDeviceOp({ device: asHid(new FakeWiredDevice()), need: "wired", label: "X", log, run: async () => 42 });
    expect(res).toEqual({ ok: true, value: 42 });
  });
});

describe("interfaceWarning", () => {
  it("wants feature report 0x06 on the wired board", () => {
    const d = new FakeWiredDevice();
    expect(interfaceWarning(asHid(d))).toBeNull();
    d.collections = [{ usagePage: 0x01, outputReports: [], featureReports: [] }];
    expect(interfaceWarning(asHid(d))?.log).toMatch(/feature report 0x06/);
  });
  it("does not demand feature report 0x06 from the dongle (it uses output reports)", () => {
    expect(interfaceWarning(asHid(new FakeDongleDevice()))).toBeNull();
    const plain = new FakeDongleDevice();
    plain.collections = [{ usagePage: 0x01, outputReports: [], featureReports: [] }];
    expect(interfaceWarning(asHid(plain))?.status).toMatch(/no vendor collection/);
  });
});

describe("requestFilters", () => {
  it("keeps the previous chooser filters", () => {
    expect(requestFilters(false)).toHaveLength(2);
    const v = requestFilters(true);
    expect(v).toHaveLength(10);
    expect(v.every(f => (f.usagePage ?? 0) >= 0xff00 && (f.usagePage ?? 0) <= 0xff04)).toBe(true);
  });
});

describe("releaseDevice (regression: heartbeat survived a manual disconnect)", () => {
  it("stops the device's heartbeat and frees its queue", async () => {
    const d = asHid(new FakeWiredDevice());
    startPreviewKeepalive(d, buildBlankFrame());
    void runExclusive(d, () => new Promise<void>(() => {}));
    releaseDevice(d);
    expect(isPreviewKeepaliveRunning()).toBe(false);
    expect(isDeviceBusy(d)).toBe(false);
  });
});
