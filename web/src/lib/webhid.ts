/**
 * Public WebHID operations for the AULA F75.
 *
 * Each operation dispatches on the transport — wired feature report 0x06
 * (wired-ops.ts) or the dongle's output report 0x13 (dongle-ops.ts) — and
 * runs under the per-device lock (hid-lock.ts), so two operations, or an
 * operation and the direct-mode heartbeat, never interleave on the wire.
 */
import { SELF_DEFINE_EFFECT, EFFECTS } from './protocol';
import { FEATURE_REPORT_ID, LAYER_BASE, LAYER_OFFSET, validateBlob, type Layer } from './keybind';
import { isFeatureTransport, readConfigRegion } from './f75';
import { runExclusive } from './hid-lock';
import { transact, sendBurst, readConfigFrames } from './output-report';
import { setEffectWired, applyPerKeyWired, setSleepWired, setDebounceWired, factoryResetWired } from './wired-ops';
import { setEffectDongle, applyPerKeyDongle, setSleepDongle, setDebounceDongle, factoryResetDongle } from './dongle-ops';

export type LogFn = (msg: string) => void;

export interface EffectOptions {
    colorRgb?: [number, number, number] | null;
    colorful?: boolean;
    speed?: number | null;
    brightness?: number | null;
}

export { sendReport, readReport } from './output-report';

/** Send one output-report frame and wait for its echo (locked). */
export async function txRx(device: HIDDevice, frame: Uint8Array, log: LogFn): Promise<Uint8Array | null> {
    return runExclusive(device, () => transact(device, frame, log));
}

/** Send a burst of output-report frames, one echo each (locked as one exchange). */
export async function txBulk(device: HIDDevice, frames: Uint8Array[], label: string, log: LogFn): Promise<Uint8Array[]> {
    return runExclusive(device, () => sendBurst(device, frames, label, log));
}

/** Wired: the 128-byte config region (or null). Dongle: the 10 config frames. */
export async function readConfig(device: HIDDevice, log: LogFn, retries = 3): Promise<Uint8Array | (Uint8Array | null)[] | null> {
    return runExclusive<Uint8Array | (Uint8Array | null)[] | null>(device, () => isFeatureTransport(device.productId)
        ? readConfigRegion(device, log, retries) // Uint8Array | null (128 bytes)
        : readConfigFrames(device, log, retries));
}

export async function writeKeybindBlob(device: HIDDevice, layer: Layer, blob: Uint8Array, log: LogFn) {
    validateBlob(blob);
    if (blob[LAYER_OFFSET] !== layer) {
        throw new Error(`Layer byte mismatch: blob=${blob[LAYER_OFFSET]}, requested=${layer}`);
    }
    await runExclusive(device, async () => {
        log(`TX-FEATURE 0x${FEATURE_REPORT_ID.toString(16)} layer=${layer === LAYER_BASE ? 'base' : 'fn'} (520 bytes)`);
        // WebHID sendFeatureReport takes (reportId, data-without-its-byte-0).
        await device.sendFeatureReport(FEATURE_REPORT_ID, blob.slice(1));
    });
}

export async function setEffect(device: HIDDevice, effectNum: number, opts: EffectOptions, log: LogFn) {
    if (effectNum === SELF_DEFINE_EFFECT) throw new Error('Self-define is per-key mode. Use the Per-Key tab.');
    if (!EFFECTS[effectNum]) throw new Error(`Unknown effect ${effectNum}`);
    await runExclusive(device, () => isFeatureTransport(device.productId)
        ? setEffectWired(device, effectNum, opts, log)
        : setEffectDongle(device, effectNum, opts, log));
}

export async function applyPerKey(device: HIDDevice, keyColors: Record<number, [number, number, number]>, log: LogFn) {
    await runExclusive(device, () => isFeatureTransport(device.productId)
        ? applyPerKeyWired(device, keyColors, log)
        : applyPerKeyDongle(device, keyColors, log));
}

export async function setSleepTimer(device: HIDDevice, minutes: number, log: LogFn) {
    const label = minutes ? `${minutes} min` : 'Off';
    log(`── Setting sleep timer: ${label} ──`);
    await runExclusive(device, () => isFeatureTransport(device.productId)
        ? setSleepWired(device, minutes, label, log)
        : setSleepDongle(device, minutes, label, log));
}

export async function setDebounce(device: HIDDevice, level: number, log: LogFn) {
    await runExclusive(device, () => isFeatureTransport(device.productId)
        ? setDebounceWired(device, level, log)
        : setDebounceDongle(device, level, log));
}

export async function factoryReset(device: HIDDevice, log: LogFn) {
    await runExclusive(device, () => isFeatureTransport(device.productId)
        ? factoryResetWired(device, log)
        : factoryResetDongle(device, log));
}
