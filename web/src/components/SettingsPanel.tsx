'use client';
import { useState } from 'react';
import { DeviceInfoCard } from './DeviceInfoCard';
import { ProfilesCard } from './ProfilesCard';
import type { Layer } from '@/lib/keybind';
import { calibratedOffsets } from '@/lib/f75-layout';
import { wiredOnlyReason, type ConnectionKind } from '@/lib/connection';

interface SettingsPanelProps {
    device: HIDDevice | null;
    connection: ConnectionKind;
    onSetSleep: (minutes: number) => Promise<boolean>;
    onSetDebounce: (level: number) => Promise<boolean>;
    onFactoryReset: () => Promise<boolean>;
    onReadConfig: () => Promise<string | null>;
    onWriteKeybind: (layer: Layer, blob: Uint8Array) => Promise<boolean>;
    onReadLighting: () => Promise<Uint8Array | null>;
    onWriteLighting: (lighting: number[]) => Promise<boolean>;
}

// The wired config offsets for these two settings were never mapped on
// hardware (the old fallbacks pointed into the per-effect table), so they
// are only writable once a calibrated layout supplies them.
const UNMAPPED = (what: string) =>
    `Unavailable over USB: the config-region offset for the ${what} hasn't been mapped on this keyboard yet (a calibrated layout map would enable it).`;

export function SettingsPanel({
    device, connection, onSetSleep, onSetDebounce, onFactoryReset, onReadConfig, onWriteKeybind, onReadLighting, onWriteLighting,
}: SettingsPanelProps) {
    const [sleepMinutes, setSleepMinutes] = useState(0);
    const [debounceLevel, setDebounceLevel] = useState(3);
    const [applyingSleep, setApplyingSleep] = useState(false);
    const [applyingDebounce, setApplyingDebounce] = useState(false);
    const [resetting, setResetting] = useState(false);
    // Read once per mount: the panel remounts whenever the tab is reopened,
    // e.g. after calibrating on the Macros tab.
    const [offsets] = useState(() => calibratedOffsets());

    const linkReason = wiredOnlyReason(connection);
    const sleepReason = linkReason ?? (offsets.sleep === null ? UNMAPPED('sleep timer') : null);
    const debounceReason = linkReason ?? (offsets.debounce === null ? UNMAPPED('debounce time') : null);

    const handleSleep = async () => {
        setApplyingSleep(true);
        try { await onSetSleep(sleepMinutes); }
        finally { setApplyingSleep(false); }
    };

    const handleDebounce = async () => {
        setApplyingDebounce(true);
        try { await onSetDebounce(debounceLevel); }
        finally { setApplyingDebounce(false); }
    };

    const handleReset = async () => {
        if (!confirm('Reset every effect\'s brightness and speed to the factory values? This cannot be undone.')) return;
        setResetting(true);
        try { await onFactoryReset(); }
        finally { setResetting(false); }
    };

    return (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {/* Sleep Timer */}
            <div className="bg-zinc-900/60 border border-zinc-800 rounded-xl p-5 backdrop-blur-sm space-y-3">
                <h3 className="text-sm font-medium text-zinc-300">Sleep Timer</h3>
                <p className="text-xs text-zinc-600">Auto-off after inactivity</p>
                <div className="space-y-2">
                    <div className="flex items-center justify-between text-sm text-zinc-300">
                        <span>{sleepMinutes === 0 ? 'Off' : `${sleepMinutes} min`}</span>
                        <span className="text-xs text-zinc-500">0-60</span>
                    </div>
                    <input
                        type="range"
                        min={0}
                        max={60}
                        step={1}
                        value={sleepMinutes}
                        onChange={e => setSleepMinutes(parseInt(e.target.value))}
                        className="w-full h-2 bg-zinc-700 rounded-lg appearance-none cursor-pointer accent-violet-500 focus:outline-none focus:accent-violet-400"
                    />
                </div>
                <button
                    onClick={handleSleep}
                    disabled={applyingSleep || sleepReason !== null}
                    title={sleepReason ?? undefined}
                    className="w-full py-2 rounded-lg text-sm font-medium transition-all duration-200 bg-violet-600 text-white hover:bg-violet-500 shadow-md shadow-violet-600/20 disabled:opacity-40 disabled:cursor-default"
                >
                    {applyingSleep ? 'Setting...' : 'Set Sleep Timer'}
                </button>
                {sleepReason && <p className="text-xs text-zinc-500">{sleepReason}</p>}
            </div>

            {/* Debounce Setting */}
            <div className="bg-zinc-900/60 border border-zinc-800 rounded-xl p-5 backdrop-blur-sm space-y-3">
                <h3 className="text-sm font-medium text-zinc-300">Debounce Time</h3>
                <p className="text-xs text-zinc-600">Key response time (lower = faster)</p>
                <select
                    value={debounceLevel}
                    onChange={e => setDebounceLevel(parseInt(e.target.value))}
                    className="w-full bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-zinc-300 focus:outline-none focus:border-violet-500"
                >
                    <option value={1}>1 ms (fastest)</option>
                    <option value={2}>2 ms</option>
                    <option value={3}>3 ms (default)</option>
                    <option value={4}>4 ms</option>
                    <option value={5}>5 ms (most stable)</option>
                </select>
                <button
                    onClick={handleDebounce}
                    disabled={applyingDebounce || debounceReason !== null}
                    title={debounceReason ?? undefined}
                    className="w-full py-2 rounded-lg text-sm font-medium transition-all duration-200 bg-violet-600 text-white hover:bg-violet-500 shadow-md shadow-violet-600/20 disabled:opacity-40 disabled:cursor-default"
                >
                    {applyingDebounce ? 'Setting...' : 'Set Debounce'}
                </button>
                {debounceReason && <p className="text-xs text-zinc-500">{debounceReason}</p>}
            </div>

            {/* Factory Reset */}
            <div className="bg-zinc-900/60 border border-zinc-800 rounded-xl p-5 backdrop-blur-sm space-y-3 sm:col-span-2">
                <h3 className="text-sm font-medium text-zinc-300">Factory Reset</h3>
                <p className="text-xs text-zinc-600">Restore every effect&apos;s default brightness and speed (the keyboard&apos;s own full reset is Fn+Esc held ~5 s)</p>
                <button
                    onClick={handleReset}
                    disabled={resetting || linkReason !== null}
                    title={linkReason ?? undefined}
                    className="w-full py-2 rounded-lg text-sm font-medium transition-all duration-200 bg-red-600/20 border border-red-500/40 text-red-400 hover:bg-red-600/30 hover:border-red-500/60 disabled:opacity-40 disabled:cursor-default"
                >
                    {resetting ? 'Resetting...' : 'Factory Reset'}
                </button>
                {linkReason && <p className="text-xs text-zinc-500">{linkReason}</p>}
            </div>

            <DeviceInfoCard key={deviceKey(device)} device={device} connection={connection} onReadConfig={onReadConfig} />
            <ProfilesCard
                connection={connection}
                onWriteKeybind={onWriteKeybind}
                onReadLighting={onReadLighting}
                onWriteLighting={onWriteLighting}
            />
        </div>
    );
}

/** Remount per-device cards when the device changes so no reading outlives it. */
function deviceKey(device: HIDDevice | null): string {
    return device ? `${device.vendorId}:${device.productId}:${device.productName}` : 'none';
}
