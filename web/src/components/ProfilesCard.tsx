'use client';

import { useState } from 'react';
import {
    deleteProfile, listProfiles, profileFromBase64, profileToBase64,
    saveProfile, withLighting, type Profile,
} from '@/lib/profiles';
import { LAYER_BASE, LAYER_FN, type Layer } from '@/lib/keybind';
import { loadRemapBlobs } from '@/lib/remap-store';
import { wiredOnlyReason, type ConnectionKind } from '@/lib/connection';

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function ProfilesCard({ connection, onWriteKeybind, onReadLighting, onWriteLighting }: {
    connection: ConnectionKind;
    onWriteKeybind: (layer: Layer, blob: Uint8Array) => Promise<boolean>;
    onReadLighting: () => Promise<Uint8Array | null>;
    onWriteLighting: (lighting: number[]) => Promise<boolean>;
}) {
    const [profiles, setProfiles] = useState<Profile[]>(listProfiles);
    const [name, setName] = useState('');
    const [status, setStatus] = useState('');
    const applyReason = wiredOnlyReason(connection);

    const refresh = () => setProfiles(listProfiles());

    async function capture() {
        if (!name.trim()) { setStatus('Name the profile first'); return; }
        const remap = loadRemapBlobs();
        let profile: Profile = {
            id: `p${Date.now()}`, name: name.trim(), createdAt: Date.now(),
            layers: { base: remap[LAYER_BASE], fn: remap[LAYER_FN] }, colors: {},
            effect: { num: 3, speed: null, brightness: null, colorful: true, color: null },
            sleepMinutes: 0, debounceMs: 3, raw: '',
        };
        let lightingNote = ' (keybinds only — connect over USB to include lighting)';
        if (connection === 'wired') {
            const region = await onReadLighting();
            if (region) { profile = withLighting(profile, region); lightingNote = ' (keybinds + lighting)'; }
            else lightingNote = ' (keybinds only — the lighting read failed)';
        }
        try {
            saveProfile(profile);
        } catch (e) {
            setStatus(`Save failed: ${errorText(e)}`);
            return;
        }
        refresh();
        setName('');
        setStatus(`Saved${lightingNote}`);
    }

    async function apply(p: Profile) {
        if (!(await onWriteKeybind(LAYER_BASE, p.layers.base))) { setStatus(`"${p.name}": Default layer was not written — nothing else applied.`); return; }
        if (!(await onWriteKeybind(LAYER_FN, p.layers.fn))) { setStatus(`"${p.name}": FN1 layer was not written (Default layer was).`); return; }
        if (!p.lighting) { setStatus(`Applied "${p.name}" (keybinds only — profile has no lighting snapshot)`); return; }
        if (!(await onWriteLighting(p.lighting))) { setStatus(`"${p.name}": keybinds applied, lighting was not.`); return; }
        setStatus(`Applied "${p.name}" (keybinds + lighting)`);
    }

    function remove(id: string) {
        try { deleteProfile(id); } catch (e) { setStatus(`Delete failed: ${errorText(e)}`); }
        refresh();
    }

    async function doExport(p: Profile) {
        try { await navigator.clipboard.writeText(profileToBase64(p)); setStatus(`Exported "${p.name}" to clipboard`); }
        catch { setStatus('Clipboard unavailable'); }
    }

    function doImport(raw: string) {
        try { saveProfile(profileFromBase64(raw)); refresh(); setStatus('Imported'); }
        catch (e) { setStatus(`Import failed: ${errorText(e)}`); }
    }

    return (
        <div className="bg-zinc-900/60 border border-zinc-800 rounded-xl p-5 backdrop-blur-sm space-y-3 sm:col-span-2">
            <h3 className="text-sm font-medium text-zinc-300">Keybind Profiles</h3>
            <p className="text-xs text-zinc-600">Captures the current Default/FN1 remaps from the Remap tab.</p>
            <div className="flex gap-2">
                <input
                    value={name} onChange={(e) => setName(e.target.value)} placeholder="Profile name"
                    className="flex-1 bg-zinc-800 border border-zinc-700 rounded-lg px-3 py-2 text-sm text-zinc-300 focus:outline-none focus:border-violet-500"
                />
                <button onClick={capture} className="px-4 py-2 rounded-lg text-sm font-medium bg-violet-600 text-white hover:bg-violet-500">Save current</button>
            </div>
            <div className="space-y-2">
                {profiles.length === 0 && <p className="text-xs text-zinc-600">No profiles yet.</p>}
                {profiles.map((p) => (
                    <div key={p.id} className="flex items-center justify-between border border-zinc-800 rounded-lg px-3 py-2">
                        <span className="text-sm text-zinc-300">{p.name}</span>
                        <span className="flex gap-2">
                            <button
                                onClick={() => apply(p)}
                                disabled={applyReason !== null}
                                title={applyReason ?? undefined}
                                className="text-xs px-2 py-1 rounded bg-violet-600/20 border border-violet-500/40 text-violet-300 disabled:opacity-40 disabled:cursor-not-allowed"
                            >Apply</button>
                            <button onClick={() => doExport(p)} className="text-xs px-2 py-1 rounded border border-zinc-700 text-zinc-400">Export</button>
                            <button onClick={() => remove(p.id)} className="text-xs px-2 py-1 rounded border border-red-500/40 text-red-400">Delete</button>
                        </span>
                    </div>
                ))}
            </div>
            <div className="flex gap-2 items-center">
                <input id="profile-import" type="file" accept=".txt,.json,text/plain,application/json" className="hidden"
                    onChange={(e) => {
                        const input = e.target;
                        const f = input.files?.[0];
                        if (!f) return;
                        f.text().then(doImport).catch(() => setStatus('Read failed'));
                        input.value = ''; // so picking the same file again still fires onChange
                    }} />
                <label htmlFor="profile-import" className="text-xs px-3 py-1.5 rounded border border-zinc-700 text-zinc-400 cursor-pointer hover:border-zinc-500">Import…</label>
            </div>
            {profiles.length > 0 && applyReason && <p className="text-xs text-zinc-500">Apply: {applyReason}</p>}
            <p className="text-xs text-zinc-500">{status}</p>
        </div>
    );
}
