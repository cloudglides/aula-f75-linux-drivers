'use client';
import { useState, useCallback } from 'react';
import { setEffect, applyPerKey, setSleepTimer, setDebounce, factoryReset, readConfig, writeKeybindBlob, type EffectOptions } from '@/lib/webhid';
import { type Layer } from '@/lib/keybind';
import { hasConfigTrailer, readConfigRegion, readColorTable } from '@/lib/f75';
import { runExclusive } from '@/lib/hid-lock';
import {
    calibrate, clearLayout, probeSelectViaKnob, snapshotConfig, restoreSnapshot, probeSelfDefineSlots,
    readLightingRegion, writeLightingRegion,
} from '@/lib/f75-layout';
import { buildTrace, collectEnv, downloadTrace } from '@/lib/trace';
import { connectionKind, runDeviceOp, type DeviceOpResult, type OpNeed } from '@/lib/connection';
import { useLog } from './useLog';
import { useHidConnection } from './useHidConnection';

type Rgb = [number, number, number];
const hexBytes = (b: Uint8Array) => Array.from(b).map(x => x.toString(16).padStart(2, '0')).join(' ');

/**
 * Everything the page needs: log, connection, and one callback per device
 * operation. Operations never throw: a failure is logged, shown through
 * `error`, and reported to the caller as `false` / `null`.
 */
export function useKeyboard() {
    const { logs, logsRef, log } = useLog();
    const { device, deviceRef, connected, status, connect } = useHidConnection(log);
    const [error, setError] = useState<string | null>(null);
    const connection = connectionKind(device);

    const run = useCallback(async <T,>(label: string, need: OpNeed, op: (dev: HIDDevice) => Promise<T>): Promise<DeviceOpResult<T>> => {
        setError(null);
        const res = await runDeviceOp({ device, need, label, log, run: op, isCurrent: (d) => deviceRef.current === d });
        if (!res.ok) setError(res.error);
        return res;
    }, [device, deviceRef, log]);

    const clearError = useCallback(() => setError(null), []);

    const doSetEffect = useCallback(async (effectNum: number, opts: EffectOptions) =>
        (await run('Apply effect', 'wired', (d) => setEffect(d, effectNum, opts, log))).ok, [run, log]);

    const doApplyPerKey = useCallback(async (keyColors: Record<number, Rgb>) =>
        (await run('Apply per-key colors', 'wired', (d) => applyPerKey(d, keyColors, log))).ok, [run, log]);

    const doSetSleep = useCallback(async (minutes: number) =>
        (await run('Set sleep timer', 'wired', (d) => setSleepTimer(d, minutes, log))).ok, [run, log]);

    const doSetDebounce = useCallback(async (level: number) =>
        (await run('Set debounce', 'wired', (d) => setDebounce(d, level, log))).ok, [run, log]);

    const doFactoryReset = useCallback(async () =>
        (await run('Factory reset', 'wired', (d) => factoryReset(d, log))).ok, [run, log]);

    /** Read the config region; resolves to a one-line summary, or null on failure. */
    const doReadConfig = useCallback(async () => {
        const res = await run('Read config', 'wired', async (d) => {
            const region = await readConfig(d, log, 3);
            if (!(region instanceof Uint8Array)) throw new Error('no reply to the config read');
            log(`Config read: 1 region (${region.length} bytes)`);
            return hasConfigTrailer(region)
                ? `Config region read (${region.length} bytes)`
                : `Config region read (${region.length} bytes, no 5A A5 trailer)`;
        });
        return res.ok ? res.value : null;
    }, [run, log]);

    const doWriteKeybind = useCallback(async (layer: Layer, blob: Uint8Array) =>
        (await run('Write keybind layer', 'wired', async (d) => {
            await writeKeybindBlob(d, layer, blob, log);
            log('Keybind layer sent');
        })).ok, [run, log]);

    const doDumpConfig = useCallback(async () =>
        (await run('Dump config', 'wired', async (d) => {
            const r = await runExclusive(d, () => readConfigRegion(d, log));
            if (!r) throw new Error('no reply to the config read');
            log(`Config region (128B): ${hexBytes(r)}`);
        })).ok, [run, log]);

    const doDumpColors = useCallback(async () =>
        (await run('Dump color table', 'wired', async (d) => {
            const t = await runExclusive(d, () => readColorTable(d, log));
            if (!t) throw new Error('no reply to the color table read');
            log(`Color table (512B): ${hexBytes(t)}`);
        })).ok, [run, log]);

    const doCalibrate = useCallback(async () =>
        (await run('Calibrate layout', 'wired', async (d) => {
            if (!(await calibrate(d, log))) throw new Error('calibration could not read the config region (see console)');
        })).ok, [run, log]);

    const doClearLayout = useCallback(() => {
        clearLayout();
        log("Calibrated layout map cleared.");
    }, [log]);

    const doProbeSelect = useCallback(async () =>
        (await run('Probe select', 'wired', async (d) => {
            if ((await probeSelectViaKnob(d, log)) === null) throw new Error('no unique effect-select offset found (see console)');
        })).ok, [run, log]);

    const doSnapshotDefaults = useCallback(async () =>
        (await run('Snapshot defaults', 'wired', async (d) => {
            if (!(await snapshotConfig(d, log))) throw new Error('could not read a valid config region (see console)');
        })).ok, [run, log]);

    const doRestoreDefaults = useCallback(async () =>
        (await run('Restore defaults', 'wired', async (d) => {
            if (!(await restoreSnapshot(d, log))) throw new Error('no valid snapshot saved yet (see console)');
        })).ok, [run, log]);

    const doPerKeyLab = useCallback(async () =>
        (await run('Per-key lab', 'wired', (d) => probeSelfDefineSlots(d, log))).ok, [run, log]);

    /** The current config region for a profile's lighting snapshot, or null. */
    const doReadLighting = useCallback(async () => {
        const res = await run('Read lighting', 'wired', (d) => readLightingRegion(d, log));
        return res.ok ? res.value : null;
    }, [run, log]);

    const doWriteLighting = useCallback(async (lighting: number[]) =>
        (await run('Restore profile lighting', 'wired', (d) => writeLightingRegion(d, lighting, log))).ok, [run, log]);

    const doSaveTrace = useCallback(() => {
        const content = buildTrace({
            status,
            connected,
            logs: logsRef.current,
            device: deviceRef.current,
            env: collectEnv(),
        });
        downloadTrace(content);
        log(`Trace saved (${logsRef.current.length} log entries) — attach it when reporting an issue.`);
    }, [status, connected, logsRef, deviceRef, log]);

    return {
        device, connected, connection, status, logs, log, error, clearError,
        connect, doSetEffect, doApplyPerKey, doSetSleep, doSetDebounce, doFactoryReset, doReadConfig, doWriteKeybind,
        doDumpConfig, doDumpColors, doCalibrate, doClearLayout, doProbeSelect, doSnapshotDefaults, doRestoreDefaults,
        doPerKeyLab, doReadLighting, doWriteLighting, doSaveTrace,
    };
}
