import { describe, expect, test } from 'bun:test';
import { isAllowedDevice, isVendorInterface, selectDevice, type HidDeviceLike } from '../src/hid-select';

// Shapes follow Electron's HIDDevice serialization (collections with
// featureReports/outputReports carrying reportId).
const wiredVendor = (deviceId = '/sys/devices/usb1/1-2'): HidDeviceLike => ({
  deviceId,
  name: 'AULA F75',
  vendorId: 0x258a,
  productId: 0x010c,
  guid: `${deviceId}-if1`,
  collections: [
    { usagePage: 0x0c, usage: 1, children: [], featureReports: [], outputReports: [] },
    { usagePage: 0xff02, usage: 2, children: [], featureReports: [{ reportId: 0x06 }], outputReports: [] },
  ],
});

const wiredKeyboard = (deviceId = '/sys/devices/usb1/1-2'): HidDeviceLike => ({
  deviceId,
  name: 'AULA F75',
  vendorId: 0x258a,
  productId: 0x010c,
  guid: `${deviceId}-if0`,
  collections: [{ usagePage: 0x01, usage: 6, children: [], featureReports: [], outputReports: [{ reportId: 0 }] }],
});

const dongle = (deviceId = '/sys/devices/usb1/1-3'): HidDeviceLike => ({
  deviceId,
  name: '2.4G Wireless Receiver',
  vendorId: 0x3554,
  productId: 0xfa09,
  collections: [
    {
      usagePage: 0x01,
      usage: 6,
      // nested on purpose: the report lives in a child collection
      children: [{ usagePage: 0xff00, usage: 1, outputReports: [{ reportId: 0x13 }] }],
    },
  ],
});

const stranger: HidDeviceLike = {
  deviceId: '/sys/devices/usb1/1-4',
  name: 'Some Mouse',
  vendorId: 0x046d,
  productId: 0xc077,
  collections: [{ usagePage: 0x01, usage: 2 }],
};

describe('allow list', () => {
  test('only the two F75 IDs', () => {
    expect(isAllowedDevice({ vendorId: 0x258a, productId: 0x010c })).toBe(true);
    expect(isAllowedDevice({ vendorId: 0x3554, productId: 0xfa09 })).toBe(true);
    expect(isAllowedDevice({ vendorId: 0x258a, productId: 0x0049 })).toBe(false);
    expect(isAllowedDevice(stranger)).toBe(false);
  });

  test('vendor interface detection, including nested collections', () => {
    expect(isVendorInterface(wiredVendor())).toBe(true);
    expect(isVendorInterface(wiredKeyboard())).toBe(false);
    expect(isVendorInterface(dongle())).toBe(true);
    expect(isVendorInterface(stranger)).toBe(false);
  });
});

describe('selectDevice', () => {
  test('nothing connected → wait', () => {
    expect(selectDevice([])).toEqual({ action: 'wait' });
    expect(selectDevice([stranger])).toEqual({ action: 'wait' });
  });

  test('single wired board → picked without asking', () => {
    const sel = selectDevice([wiredVendor()]);
    expect(sel).toMatchObject({ action: 'pick', deviceId: wiredVendor().deviceId });
  });

  test('Linux grouping: one physical id, keyboard interface listed → still picked', () => {
    // Electron lists the first filter-matching interface per physical device;
    // granting the id grants all of its matching interfaces.
    const sel = selectDevice([wiredKeyboard()]);
    expect(sel).toMatchObject({ action: 'pick', deviceId: wiredKeyboard().deviceId });
  });

  test('two "identical" entries for one board under different ids → vendor one picked', () => {
    const kb = wiredKeyboard('guid-if0');
    const vendor = wiredVendor('guid-if1');
    for (const list of [[kb, vendor], [vendor, kb]]) {
      expect(selectDevice(list)).toMatchObject({ action: 'pick', deviceId: 'guid-if1' });
    }
  });

  test('foreign devices are ignored', () => {
    expect(selectDevice([stranger, wiredVendor()])).toMatchObject({ action: 'pick' });
  });

  test('wired board + dongle → ask, wired first', () => {
    const sel = selectDevice([dongle(), wiredVendor()]);
    expect(sel.action).toBe('choose');
    if (sel.action !== 'choose') return;
    expect(sel.options.map((o) => o.kind)).toEqual(['wired', 'dongle']);
    expect(sel.options[0].detail).toContain('feature report 0x06');
  });

  test('two wired boards → ask, labels distinguishable', () => {
    const a = { ...wiredVendor('/sys/a'), serialNumber: 'AAA' };
    const b = { ...wiredVendor('/sys/b'), serialNumber: 'BBB' };
    const sel = selectDevice([a, b]);
    expect(sel.action).toBe('choose');
    if (sel.action !== 'choose') return;
    expect(new Set(sel.options.map((o) => o.label)).size).toBe(2);
    expect(sel.options.map((o) => o.label).join()).toContain('serial AAA');
  });

  test('two boards without serials get numbered labels', () => {
    const sel = selectDevice([wiredVendor('/sys/a'), wiredVendor('/sys/b')]);
    expect(sel.action === 'choose' && sel.options.map((o) => o.label)).toEqual([
      'AULA F75 (wired) #1',
      'AULA F75 (wired) #2',
    ]);
  });

  test('two boards, no vendor collection visible on either → ask among both', () => {
    const sel = selectDevice([wiredKeyboard('/sys/a'), wiredKeyboard('/sys/b')]);
    expect(sel.action === 'choose' && sel.options.length).toBe(2);
  });
});
