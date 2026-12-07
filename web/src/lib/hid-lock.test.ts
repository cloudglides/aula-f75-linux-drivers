import { describe, expect, it } from "vitest";
import { isDeviceBusy, resetDeviceQueue, runExclusive, tryRunExclusive } from "./hid-lock";
import { asHid, sleep } from "../test/fake-hid";

const dev = () => asHid({});

describe("runExclusive", () => {
  it("runs exchanges on one device strictly one after another, in call order", async () => {
    const d = dev();
    const order: string[] = [];
    const job = (name: string, ms: number) => runExclusive(d, async () => {
      order.push(`${name}:start`); await sleep(ms); order.push(`${name}:end`); return name;
    });
    const results = await Promise.all([job("a", 15), job("b", 1), job("c", 5)]);
    expect(results).toEqual(["a", "b", "c"]);
    expect(order).toEqual(["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
  });

  it("does not serialise different devices against each other", async () => {
    const a = dev(), b = dev();
    const order: string[] = [];
    await Promise.all([
      runExclusive(a, async () => { await sleep(15); order.push("a"); }),
      runExclusive(b, async () => { order.push("b"); }),
    ]);
    expect(order).toEqual(["b", "a"]);
  });

  it("a failed exchange rejects its caller but does not wedge the queue", async () => {
    const d = dev();
    const failed = runExclusive(d, async () => { throw new Error("boom"); });
    const next = runExclusive(d, async () => "ok");
    await expect(failed).rejects.toThrow("boom");
    await expect(next).resolves.toBe("ok");
    expect(isDeviceBusy(d)).toBe(false);
  });
});

describe("tryRunExclusive", () => {
  it("skips (returns null) while the device is busy and runs once idle", async () => {
    const d = dev();
    let ran = 0;
    const long = runExclusive(d, () => sleep(10));
    expect(isDeviceBusy(d)).toBe(true);
    expect(tryRunExclusive(d, async () => { ran++; })).toBeNull();
    await long;
    expect(isDeviceBusy(d)).toBe(false);
    await tryRunExclusive(d, async () => { ran++; });
    expect(ran).toBe(1);
  });
});

describe("resetDeviceQueue", () => {
  it("lets new exchanges start without waiting behind a hung one", async () => {
    const d = dev();
    void runExclusive(d, () => new Promise<void>(() => {})); // never settles
    resetDeviceQueue(d);
    await expect(runExclusive(d, async () => "fresh")).resolves.toBe("fresh");
  });
});
