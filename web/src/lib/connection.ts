/**
 * Connection-level helpers for the React layer: what kind of link is open,
 * what each kind can do, device-chooser filters, and a wrapper that runs one
 * device operation with gating and error reporting. Pure enough to test
 * without React.
 */
import { WIRED_VID, WIRED_PID, WIRELESS_VID, WIRELESS_PID } from './protocol';
import { isFeatureTransport } from './f75';
import { stopPreviewKeepalive } from './direct-mode';
import { resetDeviceQueue } from './hid-lock';
import type { LogFn } from './webhid';

export type ConnectionKind = 'none' | 'wired' | 'dongle';

export function connectionKind(device: HIDDevice | null): ConnectionKind {
    if (!device?.opened) return 'none';
    return isFeatureTransport(device.productId) ? 'wired' : 'dongle';
}

export const DONGLE_LIMIT = 'Not available over the 2.4G dongle yet — the dongle only supports Animations. Use the USB cable.';

/** Why a cable-only control can't run right now, or null when it can. */
export function wiredOnlyReason(kind: ConnectionKind): string | null {
    if (kind === 'none') return 'Connect the keyboard (USB cable) to use this.';
    if (kind === 'dongle') return DONGLE_LIMIT;
    return null;
}

/** Why a control that works on any link can't run right now, or null. */
export function anyLinkReason(kind: ConnectionKind): string | null {
    return kind === 'none' ? 'Connect the keyboard (USB cable or 2.4G dongle) to use this.' : null;
}

export function requestFilters(vendorFilter: boolean): HIDDeviceFilter[] {
    if (!vendorFilter) {
        return [
            { vendorId: WIRED_VID, productId: WIRED_PID },
            { vendorId: WIRELESS_VID, productId: WIRELESS_PID },
        ];
    }
    const filters: HIDDeviceFilter[] = [];
    for (let page = 0xff00; page <= 0xff04; page++) {
        filters.push({ vendorId: WIRED_VID, productId: WIRED_PID, usagePage: page });
        filters.push({ vendorId: WIRELESS_VID, productId: WIRELESS_PID, usagePage: page });
    }
    return filters;
}

const reportIds = (items: HIDReportInfo[] | undefined) => (items ?? []).map(r => `0x${(r.reportId ?? 0).toString(16)}`).join(',');

export function describeCollections(dev: HIDDevice): string[] {
    return dev.collections.map(c =>
        `Collection page 0x${(c.usagePage ?? 0).toString(16).padStart(2, '0')}: out=[${reportIds(c.outputReports)}] feat=[${reportIds(c.featureReports)}]`);
}

export interface InterfaceWarning { log: string; status: string }

/**
 * Did the user pick the right interface in the chooser? The wired board needs
 * the collection with feature report 0x06; the dongle uses output reports, so
 * it is only checked for a vendor-defined usage page.
 */
export function interfaceWarning(dev: HIDDevice): InterfaceWarning | null {
    if (isFeatureTransport(dev.productId)) {
        const hasFeature06 = dev.collections.some(c => (c.featureReports ?? []).some(r => (r.reportId ?? 0) === 0x06));
        if (!hasFeature06) {
            return {
                log: 'no collection exposes feature report 0x06 — pick the vendor interface (the second device entry), not the plain keyboard one.',
                status: '⚠ Wrong interface — reconnect and pick the vendor collection',
            };
        }
    }
    const hasVendor = dev.collections.some(c => (c.usagePage ?? 0) >= 0xff00);
    if (!hasVendor) {
        return { log: 'no vendor-defined collection on this interface.', status: '⚠ Wrong interface — no vendor collection' };
    }
    return null;
}

/** Stop everything still aimed at a device that is going away. */
export function releaseDevice(dev: HIDDevice): void {
    stopPreviewKeepalive(dev);
    resetDeviceQueue(dev);
}

export function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

export type OpNeed = 'any' | 'wired';
export type DeviceOpResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface DeviceOp<T> {
    device: HIDDevice | null;
    need: OpNeed;
    /** Short user-facing name, e.g. "Apply effect". */
    label: string;
    log: LogFn;
    run: (device: HIDDevice) => Promise<T>;
    /** False once the app has moved on from this device (unplugged, reconnected). */
    isCurrent?: (device: HIDDevice) => boolean;
}

/**
 * Run one device operation: refuse it when there is no device or the link
 * can't do it, and turn any failure into a user-facing message instead of a
 * rejected promise.
 */
export async function runDeviceOp<T>(op: DeviceOp<T>): Promise<DeviceOpResult<T>> {
    const { device, log, label } = op;
    if (!device?.opened) {
        log('Not connected!');
        return { ok: false, error: `${label}: not connected — connect the keyboard first.` };
    }
    if (op.need === 'wired' && !isFeatureTransport(device.productId)) {
        log(`${label}: ${DONGLE_LIMIT}`);
        return { ok: false, error: `${label}: ${DONGLE_LIMIT}` };
    }
    try {
        return { ok: true, value: await op.run(device) };
    } catch (err: unknown) {
        const msg = errorMessage(err);
        log(`ERROR: ${msg}`);
        const gone = !device.opened || (op.isCurrent ? !op.isCurrent(device) : false);
        return {
            ok: false,
            error: gone ? `${label} was interrupted — the keyboard disconnected (${msg}).` : `${label} failed: ${msg}`,
        };
    }
}
