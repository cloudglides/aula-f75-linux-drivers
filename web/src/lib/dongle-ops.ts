/**
 * Lighting/settings operations over the 2.4G dongle's output-report 0x13
 * protocol (F87 heritage, docs/PROTOCOL.md "Dongle"). NOT verified on the
 * F75 dongle — the UI only offers Animations over the dongle, so these are
 * reachable from library callers only. Callers (webhid.ts) hold the device
 * lock for the whole operation.
 *
 * Config frame 0 byte 8 is the debounce byte (docs/PROTOCOL.md), so the
 * effect / per-key / sleep writes keep whatever value was read there.
 */
import {
    CMD_PERKEY, SUBCMD_PERKEY, SELF_DEFINE_EFFECT, EFFECTS,
    buildFrame, effectTableLoc, encodeSpeedByte, decodeSpeedByte,
} from './protocol';
import {
    readConfigFrames, isCompleteConfig, configWriteFrames, paletteFrames, saveFrame,
    sendBurst, transact, sleep,
} from './output-report';
import type { EffectOptions, LogFn } from './webhid';

type Rgb = [number, number, number];

export async function setEffectDongle(device: HIDDevice, effectNum: number, opts: EffectOptions, log: LogFn) {
    const eff = EFFECTS[effectNum];
    const isOff = effectNum === 0;
    const colorRgb = isOff ? null : (opts.colorRgb ?? null);
    const colorful = isOff ? false : (opts.colorful ?? false);
    const speed = isOff ? null : (opts.speed ?? null);
    const brightness = isOff ? 0 : (opts.brightness ?? null);
    const [tgtSeq, tgtOff] = effectTableLoc(effectNum);

    let desc = `── Setting #${effectNum}: ${isOff ? 'OFF' : eff.name}`;
    if (colorRgb) desc += `  color=(${colorRgb.join(',')})`;
    if (colorful) desc += '  [colorful]';
    if (brightness !== null) desc += `  bright=${brightness}`;
    if (speed !== null) desc += `  speed=${speed}`;
    log(desc + ' ──');

    log('Phase 1: Reading config...');
    const config = await readConfigFrames(device, log);
    const gotConfig = isCompleteConfig(config);
    if (gotConfig) log(`  Current: #${config[0][15]} (${EFFECTS[config[0][15]]?.name || '?'})`);
    else log('  Using template');

    log('Phase 2: Writing config...');
    const writeFrames = configWriteFrames(gotConfig ? config : null, (seq, f) => {
        if (seq === 0) { f[14] = 0x00; f[15] = effectNum; f[17] = (colorRgb || colorful) ? 0x01 : 0x03; }
        if (!isOff && seq === tgtSeq) {
            if (brightness !== null) f[tgtOff] = brightness;
            const cur = decodeSpeedByte(f[tgtOff + 1]);
            f[tgtOff + 1] = encodeSpeedByte(speed !== null ? speed : cur.speed, colorful ? true : (!colorRgb && cur.colorful));
        }
    });
    await sendBurst(device, writeFrames, 'Config', log);

    log('Phase 3: Writing palette...');
    await sendBurst(device, paletteFrames(colorRgb), 'Palette', log);

    log('Phase 4: Saving...');
    await transact(device, saveFrame(), log);
    log(`✓ ${eff.name} active!\n`);
}

export async function applyPerKeyDongle(device: HIDDevice, keyColors: Record<number, Rgb>, log: LogFn) {
    log('── Applying per-key colors ──');

    log('Phase 1: Reading config...');
    const config = await readConfigFrames(device, log);
    const gotConfig = isCompleteConfig(config);

    log('Phase 2: Writing config (self-define mode)...');
    const writeFrames = configWriteFrames(gotConfig ? config : null, (seq, f) => {
        if (seq === 0) { f[14] = 0x00; f[15] = SELF_DEFINE_EFFECT; f[17] = 0x01; }
    });
    await sendBurst(device, writeFrames, 'Config', log);

    log('Phase 3: Writing per-key color map...');
    const R = new Uint8Array(126), G = new Uint8Array(126), B = new Uint8Array(126);
    for (const [idx, rgb] of Object.entries(keyColors)) {
        const i = parseInt(idx);
        if (i >= 0 && i < 126) { R[i] = rgb[0]; G[i] = rgb[1]; B[i] = rgb[2]; }
    }
    const perkeyFrames: Uint8Array[] = [];
    let seq = 0;
    for (const plane of [R, G, B]) {
        for (let s = 0; s < 9; s++) {
            const payload = new Uint8Array(15);
            payload[0] = 0x0e;
            for (let j = 0; j < 14; j++) payload[1 + j] = plane[s * 14 + j];
            perkeyFrames.push(buildFrame(CMD_PERKEY, SUBCMD_PERKEY, seq++, payload));
        }
    }
    const trailer = new Uint8Array(15);
    trailer[0] = 0x06; trailer[3] = 0x5a; trailer[4] = 0xa5;
    perkeyFrames.push(buildFrame(CMD_PERKEY, SUBCMD_PERKEY, seq, trailer));
    await sendBurst(device, perkeyFrames, 'PerKey', log);

    log('Phase 4: Saving...');
    await transact(device, saveFrame(), log);
    log(`✓ Per-key colors applied! (${Object.keys(keyColors).length} keys)\n`);
}

async function readConfigWithOneRetry(device: HIDDevice, log: LogFn, pauseMs: number) {
    let config = await readConfigFrames(device, log);
    if (!isCompleteConfig(config)) {
        log('  Could not read config, retrying...');
        await sleep(pauseMs);
        config = await readConfigFrames(device, log);
    }
    return config;
}

export async function setSleepDongle(device: HIDDevice, minutes: number, label: string, log: LogFn) {
    const sleepByte = minutes * 2;

    log('Phase 1: Reading config...');
    const config = await readConfigWithOneRetry(device, log, 150);
    if (!isCompleteConfig(config)) {
        log('ERROR: Could not read config after retries');
        throw new Error('could not read the config frames, so nothing was written');
    }

    const curVal = config[1][15];
    log(`  Current: ${curVal / 2} min (0x${curVal.toString(16).padStart(2, '0')})`);

    log('Phase 2: Writing config...');
    const writeFrames = configWriteFrames(config, (s, f) => {
        if (s === 1) f[15] = sleepByte;
    });
    await sendBurst(device, writeFrames, 'Config', log);

    log('Phase 3: Saving...');
    await transact(device, saveFrame(), log);
    log(`✓ Sleep timer set to ${label}!\n`);
}

export async function setDebounceDongle(device: HIDDevice, level: number, log: LogFn) {
    const debounceByte = level - 1;
    log(`── Setting debounce: ${level}ms ──`);

    log('Phase 1: Reading config...');
    const config = await readConfigWithOneRetry(device, log, 100);
    const gotConfig = isCompleteConfig(config);

    if (gotConfig) {
        const curVal = config[0][8];
        const curLevel = curVal <= 4 ? curVal + 1 : '?';
        log(`  Current: ${curLevel}ms (0x${curVal.toString(16).padStart(2, '0')})`);
    } else {
        log('  Warning: Could not read config, using template...');
    }

    log('Phase 2: Writing config...');
    const writeFrames = configWriteFrames(gotConfig ? config : null, (s, f) => {
        if (s === 0) f[8] = debounceByte;
    });
    await sendBurst(device, writeFrames, 'Config', log);

    log('Phase 3: Saving...');
    await transact(device, saveFrame(), log);

    // Phase 4: Verify (optional)
    await sleep(50);
    const verifyConfig = await readConfigFrames(device, log);
    if (isCompleteConfig(verifyConfig)) {
        const vVal = verifyConfig[0][8];
        const vLevel = vVal <= 4 ? vVal + 1 : '?';
        if (vVal === debounceByte) {
            log(`✓ Debounce set to ${level}ms (verified)\n`);
        } else {
            log(`⚠ Debounce set to ${level}ms (verify shows ${vLevel}ms)\n`);
        }
    } else {
        log(`✓ Debounce set to ${level}ms!\n`);
    }
}

export async function factoryResetDongle(device: HIDDevice, log: LogFn) {
    log('── Factory resetting keyboard lighting ──');

    log('Phase 1: Writing factory default config...');
    await sendBurst(device, configWriteFrames(null, () => {}), 'Config', log);

    log('Phase 2: Writing factory default palette...');
    await sendBurst(device, paletteFrames(null), 'Palette', log);

    log('Phase 3: Saving...');
    await transact(device, saveFrame(), log);
    log('✓ Factory reset complete!\n');
}
