'use client';
import { useState, useCallback, useRef, useEffect } from 'react';
import type { LogFn } from '@/lib/webhid';
import { describeCollections, errorMessage, interfaceWarning, releaseDevice, requestFilters } from '@/lib/connection';

function deviceLabel(dev: HIDDevice) {
    const vid = dev.vendorId.toString(16).padStart(4, '0');
    const pid = dev.productId.toString(16).padStart(4, '0');
    return { model: dev.productName || 'AULA F75', ids: `${vid}:${pid}` };
}

/**
 * The open HID device and its lifecycle: chooser, open/close, unplug and
 * access-lost events. Whenever a device goes away its heartbeat and queue
 * are released so nothing keeps talking to it.
 */
export function useHidConnection(log: LogFn) {
    const [device, setDevice] = useState<HIDDevice | null>(null);
    const [status, setStatus] = useState('Not connected');
    const deviceRef = useRef<HIDDevice | null>(null);

    useEffect(() => {
        deviceRef.current = device;
    }, [device]);

    const connect = useCallback(async (vendorFilter: boolean) => {
        if (device?.opened) {
            releaseDevice(device);
            try {
                await device.close();
            } catch (err: unknown) {
                log(`Warning: closing the device failed (${errorMessage(err)})`);
            }
            setDevice(null);
            setStatus('Disconnected');
            log('Disconnected');
            return;
        }

        try {
            const filters = requestFilters(vendorFilter);
            log(vendorFilter ? 'Requesting device (vendor pages)...' : 'Requesting device (any)...');

            const hid = (navigator as Navigator & { hid?: HID }).hid;
            if (!hid) {
                const reason = isSecureContext
                    ? 'WebHID API is not available in this browser. Please use a Chromium-based browser.'
                    : 'WebHID requires a secure context (HTTPS or localhost).';
                log(`Error: ${reason}`);
                setStatus(`Error: ${reason}`);
                return;
            }

            const [dev] = await hid.requestDevice({ filters });
            if (!dev) { log('No device selected'); return; }

            const { model, ids } = deviceLabel(dev);
            log(`Selected: ${model} (${ids})`);
            for (const line of describeCollections(dev)) log(line);
            const warning = interfaceWarning(dev);
            if (warning) {
                log(`WARNING: ${warning.log}`);
                setStatus(warning.status);
            }

            try {
                await dev.open();
            } catch (err: unknown) {
                log(`Error: Failed to open ${model} (${ids}): ${errorMessage(err)}`);
                log('Hint: on Linux this means the browser cannot access the keyboard\'s /dev/hidraw node.');
                log('  Install the udev rule, reload it, then replug the keyboard:');
                log('    sudo cp udev/99-aula-f75.rules /etc/udev/rules.d/');
                log('    sudo udevadm control --reload-rules && sudo udevadm trigger');
                log('  Also close any other tab/app that has the keyboard open (only one page can hold it).');
                setStatus(`Error: failed to open ${model}`);
                return;
            }

            setDevice(dev);
            log(`Connected: ${model} (${ids})`);
            setStatus(warning ? warning.status : `Connected: ${model} (${ids})`);
        } catch (err: unknown) {
            if (err instanceof DOMException && (err.name === 'NotFoundError' || err.name === 'AbortError')) {
                log('Connect cancelled — no device selected');
                return;
            }
            const msg = errorMessage(err);
            log(`Error: ${msg}`);
            setStatus(`Error: ${msg}`);
        }
    }, [device, log]);

    useEffect(() => {
        const hid = (navigator as Navigator & { hid?: HID }).hid;
        if (!hid) return;

        const onDisconnect = (ev: HIDConnectionEvent) => {
            const dev = deviceRef.current;
            if (!dev || ev.device !== dev) return;

            releaseDevice(dev);
            log(`Disconnected: ${ev.device.productName || 'HID device'} unplugged`);
            void (async () => {
                try {
                    if (ev.device.opened) await ev.device.close();
                } catch {
                    /* already torn down */
                }
            })();
            setDevice(null);
            setStatus('Not connected');
        };

        hid.addEventListener('disconnect', onDisconnect);
        return () => hid.removeEventListener('disconnect', onDisconnect);
    }, [log]);

    useEffect(() => {
        if (!device) return;
        const onAccessLost = () => {
            releaseDevice(device);
            log('Access lost — the device was handed off to another page (close it and reconnect here)');
            setDevice(null);
            setStatus('Device handed off to another page');
        };
        device.addEventListener('accesslost', onAccessLost as EventListener);
        return () => device.removeEventListener('accesslost', onAccessLost as EventListener);
    }, [device, log]);

    return { device, deviceRef, connected: device !== null, status, connect };
}
