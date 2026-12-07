// Drives the select-hid-device state machine with a fake Session and a mocked
// dialog, covering hot-plug and the native chooser without hardware.
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { HidDeviceLike } from '../src/hid-select';

interface OpenBox {
  options: { buttons?: string[]; cancelId?: number; message: string; signal?: AbortSignal };
  answer: (response: number) => void;
  aborted: boolean;
}
const boxes: OpenBox[] = [];

void mock.module('electron', () => ({
  dialog: {
    showMessageBox: (a: unknown, b?: unknown) => {
      const options = (b ?? a) as OpenBox['options'];
      return new Promise<{ response: number }>((resolve) => {
        const box: OpenBox = { options, aborted: false, answer: (response) => resolve({ response }) };
        options.signal?.addEventListener('abort', () => {
          box.aborted = true;
          resolve({ response: options.cancelId ?? 0 });
        });
        boxes.push(box);
      });
    },
  },
}));

const { installHidHandlers } = await import('../src/hid-chooser');
const { sameOriginAs } = await import('../src/config');

type CheckHandler = (wc: unknown, permission: string, origin: string, details: { securityOrigin?: string }) => boolean;
type DeviceHandler = (d: { deviceType: string; origin: string; device: unknown }) => boolean;

class FakeSession extends EventEmitter {
  check!: CheckHandler;
  request!: (wc: unknown, permission: string, cb: (ok: boolean) => void, details: { requestingUrl: string }) => void;
  device!: DeviceHandler;
  setPermissionCheckHandler(h: CheckHandler) { this.check = h; }
  setPermissionRequestHandler(h: FakeSession['request']) { this.request = h; }
  setDevicePermissionHandler(h: DeviceHandler) { this.device = h; }

  select(deviceList: HidDeviceLike[], origin = 'app://aula') {
    const calls: unknown[][] = [];
    this.emit('select-hid-device', { preventDefault() {} }, { deviceList, frame: { origin } }, (...args: unknown[]) => calls.push(args));
    return calls;
  }
}

const wired = (id = '/sys/usb/1-2'): HidDeviceLike => ({
  deviceId: id, name: 'AULA F75', vendorId: 0x258a, productId: 0x010c, guid: `${id}#1`,
  collections: [{ usagePage: 0xff02, featureReports: [{ reportId: 0x06 }] }],
});
const dongle = (id = '/sys/usb/1-3'): HidDeviceLike => ({
  deviceId: id, name: 'Receiver', vendorId: 0x3554, productId: 0xfa09, guid: `${id}#0`,
  collections: [{ usagePage: 0xff00, outputReports: [{ reportId: 0x13 }] }],
});

const tick = () => new Promise((r) => setTimeout(r, 5));

let ses: FakeSession;
let logs: string[];
let wiring: ReturnType<typeof installHidHandlers>;

function setup(waitPromptTimeoutMs?: number) {
  boxes.length = 0;
  ses = new FakeSession();
  logs = [];
  wiring = installHidHandlers(ses as unknown as Electron.Session, {
    isAppOrigin: sameOriginAs('app://aula/'),
    getWindow: () => null,
    log: (m) => logs.push(m),
    waitPromptTimeoutMs,
  });
}

beforeEach(() => setup());

describe('permission handlers', () => {
  test('hid and clipboard write only for the app origin; nothing else', () => {
    expect(ses.check(null, 'hid', 'app://aula', {})).toBe(true);
    expect(ses.check(null, 'hid', 'app://aula', { securityOrigin: 'https://evil.example' })).toBe(false);
    expect(ses.check(null, 'hid', 'https://evil.example', {})).toBe(false);
    expect(ses.check(null, 'clipboard-sanitized-write', 'app://aula', {})).toBe(true);
    for (const p of ['usb', 'serial', 'media', 'geolocation', 'notifications', 'clipboard-read']) {
      expect(ses.check(null, p, 'app://aula', {})).toBe(false);
    }
    const answers: boolean[] = [];
    ses.request(null, 'media', (ok) => answers.push(ok), { requestingUrl: 'app://aula/' });
    ses.request(null, 'clipboard-sanitized-write', (ok) => answers.push(ok), { requestingUrl: 'app://aula/' });
    expect(answers).toEqual([false, true]);
  });

  test('device permission: the two F75 IDs, hid only, app origin only', () => {
    const ok = (device: unknown, deviceType = 'hid', origin = 'app://aula') => ses.device({ deviceType, origin, device });
    expect(ok(wired())).toBe(true);
    expect(ok(dongle())).toBe(true);
    expect(ok({ vendorId: 0x046d, productId: 0xc077 })).toBe(false);
    expect(ok(wired(), 'usb')).toBe(false);
    expect(ok(wired(), 'hid', 'https://evil.example')).toBe(false);
  });
});

describe('select-hid-device', () => {
  test('single wired board: granted without a dialog', async () => {
    const calls = ses.select([wired()]);
    await tick();
    expect(calls).toEqual([['/sys/usb/1-2']]);
    expect(boxes).toHaveLength(0);
  });

  test('foreign frame: cancelled', async () => {
    const calls = ses.select([wired()], 'https://evil.example');
    await tick();
    expect(calls).toEqual([[]]);
  });

  test('non-F75 devices are never offered or granted', async () => {
    const calls = ses.select([{ deviceId: 'x', vendorId: 1, productId: 2, collections: [] }]);
    await tick();
    expect(boxes).toHaveLength(1); // "No AULA F75 detected"
    boxes[0].answer(0);
    await tick();
    expect(calls).toEqual([[]]);
  });

  test('nothing connected, then the board is plugged in: prompt closes, board granted', async () => {
    const calls = ses.select([]);
    await tick();
    expect(boxes).toHaveLength(1);
    expect(boxes[0].options.message).toContain('No AULA F75');
    ses.emit('hid-device-added', {}, { device: wired() });
    await tick();
    expect(boxes[0].aborted).toBe(true);
    expect(calls).toEqual([['/sys/usb/1-2']]);
  });

  test('nothing connected, user cancels', async () => {
    const calls = ses.select([]);
    await tick();
    boxes[0].answer(0);
    await tick();
    expect(calls).toEqual([[]]);
  });

  test('wait prompt times out when configured (smoke test)', async () => {
    setup(20);
    const calls = ses.select([]);
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toEqual([[]]);
  });

  test('board + dongle: chooser, user picks the dongle', async () => {
    const calls = ses.select([dongle(), wired()]);
    await tick();
    expect(boxes).toHaveLength(1);
    expect(boxes[0].options.buttons).toEqual(['AULA F75 (wired)', 'AULA F75 2.4G dongle', 'Cancel']);
    boxes[0].answer(1);
    await tick();
    expect(calls).toEqual([['/sys/usb/1-3']]);
  });

  test('chooser open, dongle unplugged: chooser closes, board granted', async () => {
    const calls = ses.select([dongle(), wired()]);
    await tick();
    ses.emit('hid-device-removed', {}, { device: dongle() });
    await tick();
    expect(boxes[0].aborted).toBe(true);
    expect(calls).toEqual([['/sys/usb/1-2']]);
  });

  test('chooser open, second board plugged in: chooser re-asked with all options', async () => {
    const calls = ses.select([dongle(), wired()]);
    await tick();
    ses.emit('hid-device-added', {}, { device: wired('/sys/usb/1-4') });
    await tick();
    expect(boxes).toHaveLength(2);
    expect(boxes[0].aborted).toBe(true);
    expect(boxes[1].options.buttons).toHaveLength(4);
    boxes[1].answer(3); // Cancel
    await tick();
    expect(calls).toEqual([[]]);
  });

  test('a new request supersedes an open one; callbacks fire exactly once', async () => {
    const first = ses.select([]);
    await tick();
    const second = ses.select([wired()]);
    await tick();
    expect(first).toEqual([[]]);
    expect(second).toEqual([['/sys/usb/1-2']]);
    boxes[0].answer(0); // late answer from the old prompt is ignored
    await tick();
    expect(first).toHaveLength(1);
  });

  test('window closing cancels an open request', async () => {
    const calls = ses.select([]);
    await tick();
    wiring.cancelPending('window closed');
    await tick();
    expect(calls).toEqual([[]]);
    expect(wiring.selectCount).toBe(1);
  });
});
