import { hex, WIRELESS_PID } from "./protocol";
import type { LogFn } from "./webhid";

// Wired (feature report 0x06) transport primitives. None of these take the
// device lock (see hid-lock.ts): callers wrap each whole exchange in
// runExclusive so SET-then-GET pairs and read-modify-writes never interleave.

export const FEATURE_REPORT_ID = 0x06;
export const CMD_WRITE_REGION = 0x04;
export const CMD_READ_REGION = 0x84;
export const CMD_WRITE_COLORS = 0x0a;
export const CMD_READ_COLORS = 0x8a;
export const CFG_ADDR = [0x00, 0x00, 0x01, 0x00];
export const CFG_LEN = 0x0080;
export const COLOR_LEN = 0x0200;
export const REPORT_SIZE = 520;
export const HEADER_SIZE = 8;
/** docs/PROTOCOL.md: config-region offsets 126–127 hold the trailer `5A A5`. */
export const CFG_TRAILER_OFFSET = 126;

export function buildFrame(cmd: number, addr: number[], len: number): Uint8Array {
  const f = new Uint8Array(REPORT_SIZE);
  f[0] = FEATURE_REPORT_ID;
  f[1] = cmd;
  for (let i = 0; i < 4; i++) f[2 + i] = addr[i] ?? 0;
  f[6] = len & 0xff;
  f[7] = (len >> 8) & 0xff;
  return f;
}

export function extractData(report: Uint8Array, len: number, offset = HEADER_SIZE): Uint8Array {
  return report.slice(offset, offset + len);
}

/** True when a 128-byte config region ends in the documented `5A A5` trailer. */
export function hasConfigTrailer(region: Uint8Array): boolean {
  return region.length === CFG_LEN
    && region[CFG_TRAILER_OFFSET] === 0x5a
    && region[CFG_TRAILER_OFFSET + 1] === 0xa5;
}

export async function sendFeature(device: HIDDevice, frame: Uint8Array, log: LogFn) {
  await device.sendFeatureReport(FEATURE_REPORT_ID, frame.slice(1));
  log(`TX-FEATURE 0x06: ${hex(frame)}`);
}

export async function readRegion(
  device: HIDDevice, cmd: number, addr: number[], len: number, log: LogFn, timeoutMs = 800,
): Promise<Uint8Array | null> {
  await sendFeature(device, buildFrame(cmd, addr, len), log);
  try {
    const view = await withTimeout(device.receiveFeatureReport(FEATURE_REPORT_ID), timeoutMs);
    const full = new Uint8Array(REPORT_SIZE);
    // Respect the view's window: a DataView may sit at an offset into a larger buffer.
    full.set(new Uint8Array(view.buffer, view.byteOffset, Math.min(view.byteLength, REPORT_SIZE)));
    log(`RX-FEATURE: ${hex(full)}`);
    return full;
  } catch {
    log("RX-FEATURE: (no reply)");
    return null;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), ms); });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

async function retry<T>(fn: () => Promise<T | null>, retries: number, log: LogFn, label: string): Promise<T | null> {
  for (let i = 0; i < retries; i++) {
    const r = await fn();
    if (r !== null) return r;
    if (i < retries - 1) { log(`  Retrying ${label} (${i + 2}/${retries})...`); await new Promise(r2 => setTimeout(r2, 150)); }
  }
  return null;
}

async function readConfigOnce(device: HIDDevice, log: LogFn): Promise<Uint8Array | null> {
  const report = await readRegion(device, CMD_READ_REGION, CFG_ADDR, CFG_LEN, log, 800);
  if (report === null) return null;
  const data = extractData(report, CFG_LEN);
  log(`Config region: ${hex(data)}`);
  return data;
}

/** Read the 128-byte config region as-is (for dumps and probes). */
export async function readConfigRegion(device: HIDDevice, log: LogFn, retries = 3): Promise<Uint8Array | null> {
  return retry(() => readConfigOnce(device, log), retries, log, "config read");
}

/**
 * Read the config region for a read-modify-write. A reply without the
 * documented `5A A5` trailer is treated as a bad read (retried, then
 * refused): writing such a buffer back would overwrite the whole region with
 * whatever the GET happened to return.
 */
export async function readConfigRegionStrict(device: HIDDevice, log: LogFn, retries = 3): Promise<Uint8Array> {
  const data = await retry(async () => {
    const d = await readConfigOnce(device, log);
    if (d !== null && !hasConfigTrailer(d)) {
      log("  Config read is missing the 5A A5 trailer — treating it as a bad read.");
      return null;
    }
    return d;
  }, retries, log, "config read");
  if (data === null) {
    throw new Error("could not read a valid config region (no reply, or no 5A A5 trailer), so nothing was written. "
      + "If this keeps happening, hold Fn+Esc for ~5 s to factory-reset the keyboard.");
  }
  return data;
}

export async function writeConfigRegion(device: HIDDevice, data: Uint8Array, log: LogFn) {
  if (data.length !== CFG_LEN) throw new Error(`Config region must be ${CFG_LEN} bytes (got ${data.length}).`);
  const frame = buildFrame(CMD_WRITE_REGION, CFG_ADDR, CFG_LEN);
  frame.set(data, HEADER_SIZE);
  await sendFeature(device, frame, log);
}

export async function readColorTable(device: HIDDevice, log: LogFn): Promise<Uint8Array | null> {
  const report = await readRegion(device, CMD_READ_COLORS, CFG_ADDR, COLOR_LEN, log, 800);
  if (report === null) return null;
  const data = extractData(report, COLOR_LEN);
  log(`Color table: ${hex(data)}`);
  return data;
}

export async function writeColorTable(device: HIDDevice, data: Uint8Array, log: LogFn) {
  if (data.length !== COLOR_LEN) throw new Error(`Color table must be ${COLOR_LEN} bytes (got ${data.length}).`);
  const frame = buildFrame(CMD_WRITE_COLORS, CFG_ADDR, COLOR_LEN);
  frame.set(data, HEADER_SIZE);
  await sendFeature(device, frame, log);
}

export function isFeatureTransport(pid: number): boolean {
  return pid !== WIRELESS_PID;
}
