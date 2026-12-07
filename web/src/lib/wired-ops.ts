/**
 * Lighting/settings operations over the wired transport (feature report
 * 0x06, 128-byte config region — docs/PROTOCOL.md "Config region (wired)").
 * Callers (webhid.ts) hold the device lock for the whole operation.
 */
import { EFFECTS, SELF_DEFINE_EFFECT, encodeSpeedByte, decodeSpeedByte } from './protocol';
import { readConfigRegionStrict, writeConfigRegion, readColorTable, writeColorTable, COLOR_LEN } from './f75';
import { effectOffsetsFor, encodeBrightness, effectSelectOffset, calibratedOffsets } from './f75-layout';
import {
    enableDirectMode, disableDirectMode, sendDirectFrame, buildDirectFrame,
    startPreviewKeepalive, stopPreviewKeepalive,
} from './direct-mode';
import type { EffectOptions, LogFn } from './webhid';

type Rgb = [number, number, number];

/**
 * New speed|color byte for an effect slot: `(speed << 4) | colorful`
 * (docs/PROTOCOL.md). Colorful sets the flag; a custom color clears it; with
 * neither, the current flag is kept. Without a speed (and not colorful) the
 * byte is left untouched.
 */
export function wiredSpeedColorByte(current: number, opts: EffectOptions): number {
    const cur = decodeSpeedByte(current);
    if (opts.colorful) return encodeSpeedByte(opts.speed ?? cur.speed, true);
    if (opts.speed === null || opts.speed === undefined) return current;
    return encodeSpeedByte(opts.speed, !opts.colorRgb && cur.colorful);
}

export async function setEffectWired(device: HIDDevice, effectNum: number, opts: EffectOptions, log: LogFn) {
    const eff = EFFECTS[effectNum];
    stopPreviewKeepalive();
    await disableDirectMode(device, log);

    const sel = effectSelectOffset();
    const offs = effectOffsetsFor(effectNum);
    const region = await readConfigRegionStrict(device, log);

    let desc = `── Setting #${effectNum}: ${effectNum === 0 ? 'OFF' : eff.name}`;
    if (opts.brightness !== null && opts.brightness !== undefined) desc += `  bright=${opts.brightness}`;
    if (opts.speed !== null && opts.speed !== undefined) desc += `  speed=${opts.speed}`;
    if (opts.colorful) desc += '  [colorful]';
    log(desc + ' ──');

    region[sel] = effectNum;
    if (opts.brightness !== null && opts.brightness !== undefined) region[offs.bright] = encodeBrightness(opts.brightness);
    region[offs.speedColor] = wiredSpeedColorByte(region[offs.speedColor], opts);
    await writeConfigRegion(device, region, log);
    log(`✓ ${eff.name} active!\n`);
}

function buildColorTable(keyColors: Record<number, Rgb>): Uint8Array {
    const table = new Uint8Array(COLOR_LEN);
    for (const [idx, rgb] of Object.entries(keyColors)) {
        const i = parseInt(idx);
        if (i >= 0 && i < 128) { table[i * 4] = rgb[0]; table[i * 4 + 1] = rgb[1]; table[i * 4 + 2] = rgb[2]; }
    }
    return table;
}

export async function applyPerKeyWired(device: HIDDevice, keyColors: Record<number, Rgb>, log: LogFn) {
    const count = Object.keys(keyColors).length;
    if (count === 0) { log('No keys painted yet — click keys in the Per-Key tab first (nothing was sent).'); return; }
    log(`── Applying per-key colors to ${count} key(s) ──`);

    const table = buildColorTable(keyColors);

    // Raw-hidraw experiments (2026-08-24) proved the color table only
    // retains while the board sits in its self-define slot — enter it
    // BEFORE uploading. Hardware ids run one ahead of EFFECTS, so the
    // display slot should be 22.
    const original = await readConfigRegionStrict(device, log);
    const region = new Uint8Array(original);
    region[effectSelectOffset()] = SELF_DEFINE_EFFECT + 1;
    await writeConfigRegion(device, region, log);

    try {
        await writeColorTable(device, table, log);
    } catch (err) {
        // Don't leave the board parked in the self-define slot (which can
        // show nothing) because the upload failed: put the old region back.
        log('Color table upload failed — restoring the previous config region...');
        try {
            await writeConfigRegion(device, original, log);
            log('Previous config region restored.');
        } catch {
            log('WARN: could not restore the previous config region — pick an effect on the Effects tab (or hold Fn+Esc ~5 s) to recover.');
        }
        throw err;
    }

    const rb = await readColorTable(device, log);
    if (rb) {
        const stuck = Object.keys(keyColors).filter(k => {
            const i = parseInt(k);
            return rb[i * 4] === table[i * 4] && rb[i * 4 + 1] === table[i * 4 + 1] && rb[i * 4 + 2] === table[i * 4 + 2];
        }).length;
        log(stuck === count
            ? `Color table verified on device (${stuck}/${count} keys).`
            : `Note: only ${stuck}/${count} key colors persisted — slot entry may have failed.`);
    }

    await enableDirectMode(device, log);
    const map = new Map<number, Rgb>(
        Object.entries(keyColors).map(([k, v]) => [parseInt(k), v]));
    const frame = buildDirectFrame(map);
    await sendDirectFrame(device, frame);
    startPreviewKeepalive(device, frame);
    log(`✓ Displaying live (heartbeat on). On disconnect the board falls back to self-define slot ${SELF_DEFINE_EFFECT + 1} — if colors survive, native per-key works.\n`);
}

/**
 * Sleep timer over the cable. The offset is not known from hardware (the
 * old default, 80, is effect 8's brightness byte), so this refuses unless a
 * calibrated layout supplies a control-byte offset.
 */
export async function setSleepWired(device: HIDDevice, minutes: number, label: string, log: LogFn) {
    const off = calibratedOffsets().sleep;
    if (off === null) {
        throw new Error("the wired sleep-timer offset isn't known (no calibrated layout map), so nothing was sent");
    }
    const region = await readConfigRegionStrict(device, log);
    region[off] = Math.min(0xff, Math.round(minutes * 2));
    await writeConfigRegion(device, region, log);
    log(`✓ Sleep timer set to ${label} (region offset 0x${off.toString(16)})\n`);
}

/**
 * Debounce over the cable. Same story as sleep: the old default offset (73)
 * is effect 4's speed/color byte, so this refuses unless calibrated.
 */
export async function setDebounceWired(device: HIDDevice, level: number, log: LogFn) {
    const off = calibratedOffsets().debounce;
    if (off === null) {
        throw new Error("the wired debounce offset isn't known (no calibrated layout map), so nothing was sent");
    }
    const region = await readConfigRegionStrict(device, log);
    region[off] = level - 1;
    await writeConfigRegion(device, region, log);
    log(`✓ Debounce set to ${level}ms\n`);
}

/**
 * Reset the per-effect table (brightness 9, speed|color 0x47; effect 0 → 0)
 * as a read-modify-write, so the control bytes 0–63 and the 5A A5 trailer
 * are kept instead of being zeroed.
 */
export async function factoryResetWired(device: HIDDevice, log: LogFn) {
    log('── Factory resetting lighting config ──');
    const region = await readConfigRegionStrict(device, log);
    for (let id = 0; id < 19; id++) {
        const offs = effectOffsetsFor(id);
        region[offs.bright] = 9;
        region[offs.speedColor] = (id === 0 ? 0 : 0x47);
    }
    await writeConfigRegion(device, region, log);
    log('✓ Effect table reset to factory brightness/speed (other config bytes kept).\n');
}
