// Pure device-selection logic for `select-hid-device`. No Electron imports.
//
// What Electron hands us (verified against electron v45.4.1
// shell/browser/hid/hid_chooser_controller.cc and Chromium
// services/device/hid/hid_service_linux.cc):
// - On Linux every HID interface of one USB device shares a `deviceId` (the
//   USB device's sysfs path). `deviceList` carries one entry per deviceId: the
//   first interface that matched the page's filters.
// - Answering with a deviceId grants every filter-matching interface of that
//   physical device.
// So there is no per-interface answer to give. What we decide is which
// physical device to grant: the one whose vendor collection is visible. If
// entries for the same board ever arrive under different ids (empty physical
// id, other platforms), the same rule picks the vendor interface.

import {
  ALLOWED_DEVICES,
  DONGLE_OUTPUT_REPORT_ID,
  WIRED_FEATURE_REPORT_ID,
  vidPid,
  type DeviceKind,
} from './config';

export interface HidReportLike {
  reportId?: number;
}

export interface HidCollectionLike {
  usagePage?: number;
  usage?: number;
  children?: readonly HidCollectionLike[];
  inputReports?: readonly HidReportLike[];
  outputReports?: readonly HidReportLike[];
  featureReports?: readonly HidReportLike[];
}

/** Structural subset of Electron.HIDDevice (its typings leave reports empty). */
export interface HidDeviceLike {
  deviceId: string;
  name?: string;
  vendorId: number;
  productId: number;
  serialNumber?: string;
  guid?: string;
  collections?: readonly HidCollectionLike[];
}

export interface ChooserOption {
  deviceId: string;
  kind: DeviceKind;
  label: string;
  detail: string;
}

export type Selection =
  | { action: 'pick'; deviceId: string; reason: string }
  | { action: 'choose'; options: ChooserOption[] }
  | { action: 'wait' };

export function deviceKind(d: { vendorId: number; productId: number }): DeviceKind | null {
  const hit = ALLOWED_DEVICES.find((a) => a.vendorId === d.vendorId && a.productId === d.productId);
  return hit ? hit.kind : null;
}

export function isAllowedDevice(d: { vendorId: number; productId: number }): boolean {
  return deviceKind(d) !== null;
}

function* walk(cols: readonly HidCollectionLike[] | undefined): Generator<HidCollectionLike> {
  for (const c of cols ?? []) {
    yield c;
    yield* walk(c.children);
  }
}

function hasReport(
  d: HidDeviceLike,
  key: 'featureReports' | 'outputReports',
  reportId: number,
): boolean {
  for (const c of walk(d.collections)) {
    if ((c[key] ?? []).some((r) => r.reportId === reportId)) return true;
  }
  return false;
}

export const hasFeatureReport = (d: HidDeviceLike, id: number) => hasReport(d, 'featureReports', id);
export const hasOutputReport = (d: HidDeviceLike, id: number) => hasReport(d, 'outputReports', id);

/** The interface the web app actually talks to for this device kind. */
export function isVendorInterface(d: HidDeviceLike): boolean {
  switch (deviceKind(d)) {
    case 'wired':
      return hasFeatureReport(d, WIRED_FEATURE_REPORT_ID);
    case 'dongle':
      return hasOutputReport(d, DONGLE_OUTPUT_REPORT_ID);
    default:
      return false;
  }
}

function describe(d: HidDeviceLike): string {
  const kind = deviceKind(d);
  const iface = isVendorInterface(d)
    ? kind === 'wired'
      ? 'vendor interface (feature report 0x06)'
      : 'vendor interface (output report 0x13)'
    : 'vendor collection not visible in this entry';
  return `${vidPid(d)} ${d.name || 'HID device'}: ${iface}`;
}

interface PhysicalDevice {
  deviceId: string;
  kind: DeviceKind;
  entries: HidDeviceLike[];
  vendor: HidDeviceLike | undefined;
}

function groupByPhysicalDevice(list: readonly HidDeviceLike[]): PhysicalDevice[] {
  const groups = new Map<string, PhysicalDevice>();
  for (const d of list) {
    const kind = deviceKind(d);
    if (!kind) continue;
    let g = groups.get(d.deviceId);
    if (!g) {
      g = { deviceId: d.deviceId, kind, entries: [], vendor: undefined };
      groups.set(d.deviceId, g);
    }
    g.entries.push(d);
    if (!g.vendor && isVendorInterface(d)) g.vendor = d;
  }
  return [...groups.values()];
}

function toOptions(groups: PhysicalDevice[]): ChooserOption[] {
  const sorted = [...groups].sort(
    (a, b) =>
      Number(!!b.vendor) - Number(!!a.vendor) ||
      Number(b.kind === 'wired') - Number(a.kind === 'wired'),
  );
  const base = (g: PhysicalDevice) =>
    ALLOWED_DEVICES.find((a) => a.kind === g.kind)?.label ?? g.kind;
  const counts = new Map<string, number>();
  for (const g of sorted) counts.set(base(g), (counts.get(base(g)) ?? 0) + 1);
  const seen = new Map<string, number>();
  return sorted.map((g) => {
    const b = base(g);
    const rep = g.vendor ?? g.entries[0];
    let label = b;
    if ((counts.get(b) ?? 0) > 1) {
      const n = (seen.get(b) ?? 0) + 1;
      seen.set(b, n);
      label = rep.serialNumber ? `${b}, serial ${rep.serialNumber}` : `${b} #${n}`;
    }
    return { deviceId: g.deviceId, kind: g.kind, label, detail: describe(rep) };
  });
}

/**
 * Decide how to answer `select-hid-device`:
 * - nothing allowed connected: wait for a hot-plug (or the user cancels)
 * - exactly one physical device, or exactly one exposing the vendor
 *   collection: pick it without asking
 * - otherwise (two boards, or board + dongle): ask
 */
export function selectDevice(list: readonly HidDeviceLike[]): Selection {
  const groups = groupByPhysicalDevice(list);
  if (groups.length === 0) return { action: 'wait' };

  if (groups.length === 1) {
    const g = groups[0];
    return { action: 'pick', deviceId: g.deviceId, reason: describe(g.vendor ?? g.entries[0]) };
  }

  const withVendor = groups.filter((g) => g.vendor);
  if (withVendor.length === 1) {
    const g = withVendor[0];
    return {
      action: 'pick',
      deviceId: g.deviceId,
      reason: `${describe(g.vendor ?? g.entries[0])} (only entry exposing it among ${groups.length})`,
    };
  }

  return { action: 'choose', options: toOptions(withVendor.length > 1 ? withVendor : groups) };
}
