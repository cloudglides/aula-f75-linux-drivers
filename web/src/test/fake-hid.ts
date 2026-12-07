// Test doubles for HIDDevice, in the same spirit as the per-file fakes in
// src/lib/*.test.ts. Never touches real hardware.
import { WIRED_PID, WIRED_VID, WIRELESS_PID, WIRELESS_VID } from "../lib/protocol";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const hex2 = (n: number) => n.toString(16).padStart(2, "0");

function bytesOf(data: BufferSource): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return new Uint8Array(data as ArrayBuffer);
}

/** A 128-byte config region with the documented 5A A5 trailer. */
export function validRegion(fill = 0): Uint8Array {
  const r = new Uint8Array(128).fill(fill);
  r[126] = 0x5a;
  r[127] = 0xa5;
  return r;
}

/**
 * Wired F75 model (feature report 0x06), following docs/PROTOCOL.md:
 * - cmd 0x04 writes the 128-byte config region, 0x0a the 512-byte color table;
 * - a GET answers the SET that was ISSUED last (SET-then-GET). If any other
 *   SET was issued in between, the GET returns noise (zeros).
 *
 * `events` records the wire order: "SET:84", "GET", "SET:08", "SET:id3c", ...
 */
export class FakeWiredDevice extends EventTarget {
  productId = WIRED_PID;
  vendorId = WIRED_VID;
  productName = "Fake F75";
  opened = true;
  collections = [{ usagePage: 0xff00, outputReports: [], featureReports: [{ reportId: 0x06 }] }];
  region = validRegion();
  colors = new Uint8Array(512);
  events: string[] = [];
  /** Every config region written with cmd 0x04, in order. */
  regionWrites: Uint8Array[] = [];
  sendDelayMs = 0;
  receiveDelayMs = 0;
  /** Return true to make that SET reject (after it is recorded). */
  failSet: ((cmd: number, reportId: number) => boolean) | null = null;
  private lastSet: number | null = null;

  async sendFeatureReport(reportId: number, data: BufferSource) {
    if (!this.opened) throw new Error("device closed");
    const body = bytesOf(data);
    if (reportId !== 0x06) {
      this.events.push(`SET:id${hex2(reportId)}`);
      this.lastSet = -reportId;
      if (this.failSet?.(-1, reportId)) throw new Error(`injected failure on report 0x${hex2(reportId)}`);
      return;
    }
    const frame = new Uint8Array(520);
    frame[0] = 0x06;
    frame.set(body.subarray(0, 519), 1);
    const cmd = frame[1];
    this.events.push(`SET:${hex2(cmd)}`);
    this.lastSet = cmd;
    if (this.failSet?.(cmd, reportId)) throw new Error(`injected failure on cmd 0x${hex2(cmd)}`);
    if (this.sendDelayMs) await sleep(this.sendDelayMs);
    if (cmd === 0x04) {
      this.region = frame.slice(8, 8 + 128);
      this.regionWrites.push(this.region.slice());
    } else if (cmd === 0x0a) {
      this.colors = frame.slice(8, 8 + 512);
    }
  }

  async receiveFeatureReport(reportId: number): Promise<DataView> {
    if (!this.opened) throw new Error("device closed");
    this.events.push("GET");
    const answering = this.lastSet;
    const f = new Uint8Array(520);
    f[0] = reportId;
    if (answering === 0x84) f.set(this.region, 8);
    else if (answering === 0x8a) f.set(this.colors, 8);
    if (this.receiveDelayMs) await sleep(this.receiveDelayMs);
    return new DataView(f.buffer);
  }

  async close() { this.opened = false; }
  async open() { this.opened = true; }

  /** Config cmds (0x84/0x04/0x8a/0x0a) only, in wire order. */
  configCmds(): string[] {
    return this.events.filter((e) => /^SET:(84|04|8a|0a)$/.test(e));
  }
}

/**
 * 2.4G dongle model (output report 0x13): answers a config read (cmd 0x44)
 * with ten config frames whose byte 8 (debounce) is `debounceByte`, and
 * echoes every other frame back as an input report.
 */
export class FakeDongleDevice extends EventTarget {
  productId = WIRELESS_PID;
  vendorId = WIRELESS_VID;
  productName = "Fake dongle";
  opened = true;
  collections = [{ usagePage: 0xff00, outputReports: [{ reportId: 0x13 }], featureReports: [] }];
  sent: Uint8Array[] = [];
  debounceByte = 0x03;
  /** Deliver echoes synchronously inside sendReport (before it resolves). */
  echoSynchronously = false;

  async sendReport(reportId: number, data: BufferSource) {
    const frame = new Uint8Array(20);
    frame[0] = reportId;
    frame.set(bytesOf(data).subarray(0, 19), 1);
    this.sent.push(frame);
    const reply = () => {
      if (frame[1] === 0x44) {
        for (let seq = 0; seq < 10; seq++) {
          const r = new Uint8Array(19);
          r[0] = 0x44; r[1] = 0x0a; r[2] = seq;
          if (seq === 0) r[7] = this.debounceByte; // frame byte 8
          this.input(reportId, r);
        }
      } else {
        this.input(reportId, frame.slice(1));
      }
    };
    if (this.echoSynchronously) reply();
    else setTimeout(reply, 1);
  }

  input(reportId: number, data: Uint8Array) {
    const ev = new Event("inputreport") as Event & { reportId: number; data: DataView };
    ev.reportId = reportId;
    ev.data = new DataView(data.slice().buffer);
    this.dispatchEvent(ev);
  }
}

/** Minimal localStorage stand-in. */
export class MemoryStorage {
  m = new Map<string, string>();
  get length() { return this.m.size; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  getItem(k: string) { return this.m.get(k) ?? null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}

type GlobalWithStorage = { localStorage?: Storage };

/** Install a fresh in-memory localStorage; returns a function that restores the previous one. */
export function installStorage(): () => void {
  const g = globalThis as unknown as GlobalWithStorage;
  const had = Object.prototype.hasOwnProperty.call(g, "localStorage");
  const prev = g.localStorage;
  Object.defineProperty(g, "localStorage", { value: new MemoryStorage() as unknown as Storage, configurable: true, writable: true });
  return () => {
    if (had) Object.defineProperty(g, "localStorage", { value: prev, configurable: true, writable: true });
    else delete g.localStorage;
  };
}

export const asHid = <T>(d: T) => d as unknown as HIDDevice;
