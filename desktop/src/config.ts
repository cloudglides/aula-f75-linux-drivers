// Shared constants. No Electron imports here so unit tests can load it.

/** Production origin. Keep it stable: localStorage (profiles, macros) is keyed by it. */
export const APP_SCHEME = 'app';
export const APP_HOST = 'aula';
export const APP_START_URL = `${APP_SCHEME}://${APP_HOST}/`;

/** `bun dev` in web/. Only loopback, only in --dev mode. */
export const DEV_START_URL = 'http://localhost:3000/';

export type DeviceKind = 'wired' | 'dongle';

export interface AllowedDevice {
  vendorId: number;
  productId: number;
  kind: DeviceKind;
  label: string;
}

/** The only HID devices the app may see or open (README: "How it works"). */
export const ALLOWED_DEVICES: readonly AllowedDevice[] = [
  { vendorId: 0x258a, productId: 0x010c, kind: 'wired', label: 'AULA F75 (wired)' },
  { vendorId: 0x3554, productId: 0xfa09, kind: 'dongle', label: 'AULA F75 2.4G dongle' },
];

/** Wired config traffic: 520-byte feature reports on the vendor interface. */
export const WIRED_FEATURE_REPORT_ID = 0x06;
/** Dongle per-key stream: 20-byte output reports. */
export const DONGLE_OUTPUT_REPORT_ID = 0x13;

const hex4 = (n: number) => n.toString(16).padStart(4, '0').toUpperCase();
export const vidPid = (d: { vendorId: number; productId: number }) =>
  `${hex4(d.vendorId)}:${hex4(d.productId)}`;

/**
 * Returns a predicate that accepts URLs/origins belonging to `startUrl`'s
 * origin. Compares scheme + host by hand because WHATWG `URL.origin` is the
 * opaque "null" for custom schemes like app://.
 */
export function sameOriginAs(startUrl: string): (url: string | undefined | null) => boolean {
  const base = new URL(startUrl);
  return (url) => {
    if (!url) return false;
    try {
      const u = new URL(url);
      return u.protocol === base.protocol && u.host === base.host;
    } catch {
      return false;
    }
  };
}
