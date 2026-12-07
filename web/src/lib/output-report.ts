/**
 * Output-report 0x13 transport (2.4G dongle, F87-heritage protocol):
 * 20-byte frames out, echoes back as input reports. See docs/PROTOCOL.md
 * "Dongle". Nothing here takes the device lock; callers in webhid.ts hold it
 * around each whole exchange.
 */
import {
    REPORT_ID, CMD_READ, CMD_WRITE, CMD_COLOR, CMD_SAVE,
    SUBCMD_CONFIG, SUBCMD_PALETTE, SUBCMD_CONFIRM,
    CFG_TEMPLATE, PAL_TEMPLATE, PAL_ZEROS, PAL_LAST,
    buildFrame, checksum, hex,
} from './protocol';
import type { LogFn } from './webhid';

export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** Input report as `[reportId, ...data]`, honouring the DataView's window. */
function reportBytes(reportId: number, data: DataView): Uint8Array {
    const full = new Uint8Array(data.byteLength + 1);
    full[0] = reportId;
    full.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), 1);
    return full;
}

export async function sendReport(device: HIDDevice, data: Uint8Array, log: LogFn) {
    const reportId = data[0];
    const body = data.slice(1);
    try {
        await device.sendReport(reportId, body);
    } catch (err: unknown) {
        const pages = device.collections
            .map(c => `0x${(c.usagePage ?? 0).toString(16).padStart(2, '0')} out=[${(c.outputReports ?? []).map(r => `0x${(r.reportId ?? 0).toString(16)}`).join(',')}]`)
            .join(' | ');
        throw new Error(`${err instanceof Error ? err.message : String(err)} (report 0x${reportId.toString(16).padStart(2, '0')}; collections: ${pages})`);
    }
    log(`TX: ${hex(data)}`);
}

export async function readReport(device: HIDDevice, timeoutMs = 200): Promise<Uint8Array | null> {
    return new Promise((resolve) => {
        let done = false;
        const handler = (e: HIDInputReportEvent) => finish(reportBytes(e.reportId, e.data));
        const timer = setTimeout(() => finish(null), timeoutMs);
        device.addEventListener('inputreport', handler);
        function finish(value: Uint8Array | null) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            device.removeEventListener('inputreport', handler);
            resolve(value);
        }
    });
}

/**
 * Send one frame and wait up to 200 ms for its echo. The listener is attached
 * BEFORE sending: an echo that arrives while sendReport is settling (or in
 * the 3 ms gap after it) would otherwise be missed.
 */
export async function transact(device: HIDDevice, frame: Uint8Array, log: LogFn): Promise<Uint8Array | null> {
    const box: { echo: Uint8Array | null; wake: (() => void) | null } = { echo: null, wake: null };
    const handler = (e: HIDInputReportEvent) => {
        if (box.echo !== null) return;
        box.echo = reportBytes(e.reportId, e.data);
        box.wake?.();
    };
    device.addEventListener('inputreport', handler);
    try {
        await sendReport(device, frame, log);
        await sleep(3);
        if (box.echo === null) {
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 200);
                box.wake = () => { clearTimeout(timer); resolve(); };
            });
        }
    } finally {
        device.removeEventListener('inputreport', handler);
    }
    const echo = box.echo;
    if (echo) log(`RX: ${hex(echo)}`);
    else log('RX: (no reply)');
    return echo;
}

export async function sendBurst(device: HIDDevice, frames: Uint8Array[], label: string, log: LogFn): Promise<Uint8Array[]> {
    const echoes: Uint8Array[] = [];
    for (const frame of frames) {
        const echo = await transact(device, frame, log);
        if (echo) echoes.push(echo);
    }
    log(`${label}: ${echoes.length}/${frames.length} OK`);
    return echoes;
}

export type ConfigFrames = (Uint8Array | null)[];

/** Read the 10 config frames (seq 0–9). Entries are null when not received. */
export async function readConfigFrames(device: HIDDevice, log: LogFn, retries = 3): Promise<ConfigFrames> {
    // Buffer ALL incoming reports before sending the read request so no
    // fragments are dropped while JS is awaiting between readReport calls.
    const buffer: Uint8Array[] = [];
    const bufferHandler = (e: HIDInputReportEvent) => { buffer.push(reportBytes(e.reportId, e.data)); };
    device.addEventListener('inputreport', bufferHandler);

    try {
        for (let attempt = 0; attempt < retries; attempt++) {
            if (attempt > 0) {
                log(`  Retrying config read (attempt ${attempt + 1}/${retries})...`);
                await sleep(150);
                buffer.length = 0;
            }

            const readFrame = buildFrame(CMD_READ, SUBCMD_CONFIRM, 0, new Uint8Array(15));
            await sendReport(device, readFrame, log);

            const config: ConfigFrames = new Array(10).fill(null);
            const deadline = Date.now() + 1500;

            while (Date.now() < deadline) {
                while (buffer.length > 0) {
                    const r = buffer.shift()!;
                    if (r.length >= 20 && r[0] === REPORT_ID && r[1] === CMD_READ && r[2] === SUBCMD_CONFIG) {
                        const seq = r[3];
                        if (seq >= 0 && seq < 10) {
                            config[seq] = r;
                            log(`  cfg[${seq}]=${hex(r)}`);
                        }
                    }
                }
                if (config.every(c => c !== null)) break;
                await sleep(20);
            }

            if (config.every(c => c !== null)) return config;
        }
    } finally {
        device.removeEventListener('inputreport', bufferHandler);
    }

    return new Array(10).fill(null);
}

export function isCompleteConfig(config: ConfigFrames): config is Uint8Array[] {
    return config.every(c => c !== null);
}

/**
 * The 10 config write frames: the frames read from the device (cmd switched
 * to write) or, when nothing was read, the factory template. `edit` patches
 * each frame using FRAME offsets (payload offset + 4); the checksum is
 * recomputed afterwards.
 */
export function configWriteFrames(config: Uint8Array[] | null, edit: (seq: number, frame: Uint8Array) => void): Uint8Array[] {
    const frames: Uint8Array[] = [];
    for (let seq = 0; seq < 10; seq++) {
        let f: Uint8Array;
        if (config) {
            f = new Uint8Array(config[seq]);
            f[1] = CMD_WRITE;
        } else {
            f = buildFrame(CMD_WRITE, SUBCMD_CONFIG, seq, CFG_TEMPLATE[seq]);
        }
        edit(seq, f);
        f[19] = checksum(f);
        frames.push(f);
    }
    return frames;
}

/** The 37 palette frames; `colorRgb` (if any) goes into entry 1. */
export function paletteFrames(colorRgb: [number, number, number] | null): Uint8Array[] {
    const frames: Uint8Array[] = [];
    for (let i = 0; i < 37; i++) {
        let payload: Uint8Array;
        if (i < PAL_TEMPLATE.length) payload = new Uint8Array(PAL_TEMPLATE[i]);
        else if (i === 36) payload = new Uint8Array(PAL_LAST);
        else payload = new Uint8Array(PAL_ZEROS);
        if (i === 1 && colorRgb) { payload[8] = colorRgb[0]; payload[9] = colorRgb[1]; payload[10] = colorRgb[2]; payload[12] = 0xff; }
        frames.push(buildFrame(CMD_COLOR, SUBCMD_PALETTE, i, payload));
    }
    return frames;
}

/** Save frame (cmd 0x0A, payload `04 07 …`) — always sent last or nothing persists. */
export function saveFrame(): Uint8Array {
    const payload = new Uint8Array(15);
    payload[0] = 0x04; payload[1] = 0x07;
    return buildFrame(CMD_SAVE, SUBCMD_CONFIRM, 0, payload);
}
