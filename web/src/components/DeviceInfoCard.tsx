'use client';

import { useState } from 'react';
import { connectionLabel } from '@/lib/deviceinfo';
import { wiredOnlyReason, type ConnectionKind } from '@/lib/connection';

export function DeviceInfoCard({ device, connection, onReadConfig }: {
    device: HIDDevice | null;
    connection: ConnectionKind;
    onReadConfig: () => Promise<string | null>;
}) {
    const [result, setResult] = useState<string | null>(null);
    const [reading, setReading] = useState(false);
    const unavailable = wiredOnlyReason(connection);

    const read = async () => {
        setReading(true);
        try { setResult((await onReadConfig()) ?? 'Config read failed — see the error above'); }
        finally { setReading(false); }
    };

    return (
        <div className="bg-zinc-900/60 border border-zinc-800 rounded-xl p-5 backdrop-blur-sm space-y-3 sm:col-span-2">
            <h3 className="text-sm font-medium text-zinc-300">Device Info</h3>
            <dl className="space-y-1 text-sm">
                <div className="flex justify-between"><dt className="text-zinc-500">Model</dt><dd className="text-zinc-300">{device?.productName || 'AULA F75'}</dd></div>
                <div className="flex justify-between"><dt className="text-zinc-500">Connection</dt><dd className="text-zinc-300">{device ? connectionLabel(device.productId) : 'Not connected'}</dd></div>
                <div className="flex justify-between"><dt className="text-zinc-500">VID:PID</dt><dd className="text-zinc-300 font-mono">{device ? `${device.vendorId.toString(16).padStart(4, '0')}:${device.productId.toString(16).padStart(4, '0')}` : '—'}</dd></div>
            </dl>
            <button
                onClick={read}
                disabled={reading || unavailable !== null}
                title={unavailable ?? undefined}
                className="w-full py-2 rounded-lg text-sm font-medium transition-all duration-200 bg-violet-600/20 border border-violet-500/40 text-violet-300 hover:bg-violet-600/30 disabled:opacity-40 disabled:cursor-default"
            >
                {reading ? 'Reading…' : result ?? 'Read config'}
            </button>
            {unavailable && connection !== 'none' && <p className="text-xs text-zinc-500">{unavailable}</p>}
        </div>
    );
}
