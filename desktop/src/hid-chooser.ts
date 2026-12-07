// Session-level WebHID wiring: permission handlers plus the device chooser
// that answers navigator.hid.requestDevice().

import { dialog, type BrowserWindow, type MessageBoxOptions, type Session } from 'electron';
import { vidPid } from './config';
import { isAllowedDevice, selectDevice, type HidDeviceLike } from './hid-select';

export interface HidWiringOptions {
  /** True for URLs/origins of the app itself (app://aula, or the dev server). */
  isAppOrigin: (origin: string | undefined | null) => boolean;
  getWindow: () => BrowserWindow | null;
  log: (msg: string) => void;
  /**
   * How long the "plug in your keyboard" prompt waits before giving up.
   * Undefined waits until the user cancels, like Chromium's chooser. The
   * smoke test sets a short value because nobody is there to click.
   */
  waitPromptTimeoutMs?: number;
}

export interface HidWiring {
  /** Cancel an open request (window closing, new request). */
  cancelPending: (why: string) => void;
  /** Number of select-hid-device events seen; used by the smoke test. */
  readonly selectCount: number;
}

interface Pending {
  devices: HidDeviceLike[];
  callback: (deviceId?: string | null) => void;
  settled: boolean;
  /** Bumped on every re-evaluation so a superseded dialog's answer is ignored. */
  generation: number;
  abort?: AbortController;
  timer?: NodeJS.Timeout;
}

const summarize = (list: readonly HidDeviceLike[]) =>
  list.length === 0 ? 'none' : list.map((d) => `${vidPid(d)} "${d.name ?? ''}" id=${d.deviceId}`).join(', ');

export function installHidHandlers(ses: Session, opts: HidWiringOptions): HidWiring {
  const { log, isAppOrigin } = opts;
  let pending: Pending | null = null;
  let selectCount = 0;

  // Only the app may use WebHID; nothing else (serial, usb, camera, ...) is
  // granted. Clipboard write is allowed for the app because Profiles → Export
  // copies to the clipboard.
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
    const origin = details.securityOrigin ?? requestingOrigin;
    if (permission === 'hid' || permission === 'clipboard-sanitized-write') return isAppOrigin(origin);
    return false;
  });
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const ok = permission === 'clipboard-sanitized-write' && isAppOrigin(details.requestingUrl);
    if (!ok) log(`denied permission request: ${permission} from ${details.requestingUrl}`);
    callback(ok);
  });

  // With a handler installed, Electron consults it instead of its own grant
  // store, so this is the whole policy: the app origin, the two F75 IDs.
  ses.setDevicePermissionHandler((details) => {
    if (details.deviceType !== 'hid' || !isAppOrigin(details.origin)) return false;
    const d = details.device as Electron.HIDDevice;
    return isAllowedDevice(d);
  });

  const settle = (p: Pending, deviceId: string | null, why: string) => {
    if (p.settled) return;
    p.settled = true;
    p.generation++;
    clearTimeout(p.timer);
    p.abort?.abort();
    if (pending === p) pending = null;
    log(deviceId ? `select-hid-device: granted ${deviceId} (${why})` : `select-hid-device: cancelled (${why})`);
    if (deviceId) p.callback(deviceId);
    else p.callback();
  };

  const showBox = (options: MessageBoxOptions) => {
    const win = opts.getWindow();
    return win && !win.isDestroyed() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
  };

  const evaluate = async (p: Pending): Promise<void> => {
    if (p.settled) return;
    const gen = ++p.generation;
    clearTimeout(p.timer);
    p.abort?.abort();
    p.abort = undefined;

    const sel = selectDevice(p.devices);
    if (sel.action === 'pick') {
      settle(p, sel.deviceId, sel.reason);
      return;
    }

    const ac = new AbortController();
    p.abort = ac;

    if (sel.action === 'wait') {
      log('select-hid-device: no AULA F75 connected; waiting for hot-plug');
      if (opts.waitPromptTimeoutMs !== undefined) {
        p.timer = setTimeout(() => ac.abort(), opts.waitPromptTimeoutMs);
      }
      await showBox({
        type: 'info',
        title: 'Connect keyboard',
        message: 'No AULA F75 detected',
        detail:
          'Plug the keyboard in by cable with the side switch on Wired, or plug in the 2.4G dongle. ' +
          'This continues on its own once the device appears.\n\n' +
          'Plugged in but never detected? The udev rule is probably missing: see Help → Linux device access.',
        buttons: ['Cancel'],
        cancelId: 0,
        signal: ac.signal,
      });
      if (p.generation === gen) settle(p, null, 'no device; prompt closed');
      return;
    }

    const buttons = [...sel.options.map((o) => o.label), 'Cancel'];
    log(`select-hid-device: ambiguous, asking: ${sel.options.map((o) => o.label).join(' | ')}`);
    const { response } = await showBox({
      type: 'question',
      title: 'Choose device',
      message: 'More than one AULA device is connected. Which one should the app use?',
      detail: sel.options.map((o) => `• ${o.label}\n   ${o.detail}`).join('\n'),
      buttons,
      defaultId: 0,
      cancelId: buttons.length - 1,
      noLink: true,
      signal: ac.signal,
    });
    if (p.generation !== gen) return; // list changed while open; a new prompt replaced this one
    const choice = sel.options[response];
    if (choice && p.devices.some((d) => d.deviceId === choice.deviceId)) settle(p, choice.deviceId, 'user choice');
    else settle(p, null, 'user cancelled');
  };

  const run = (p: Pending) => {
    evaluate(p).catch((err: unknown) => {
      log(`select-hid-device: chooser failed: ${String(err)}`);
      settle(p, null, 'error');
    });
  };

  ses.on('select-hid-device', (event, details, callback) => {
    event.preventDefault();
    selectCount++;
    const origin = details.frame?.origin;
    if (!isAppOrigin(origin)) {
      log(`select-hid-device: refused request from ${origin ?? 'a destroyed frame'}`);
      callback();
      return;
    }
    if (pending) settle(pending, null, 'superseded by a new request');
    log(`select-hid-device: offered ${summarize(details.deviceList)}`);
    // Chromium already applied the page's filters; we only ever consider the
    // two F75 IDs on top of that.
    const p: Pending = {
      devices: details.deviceList.filter(isAllowedDevice),
      callback,
      settled: false,
      generation: 0,
    };
    pending = p;
    run(p);
  });

  // These fire only while a select-hid-device callback is outstanding.
  ses.on('hid-device-added', (_event, details) => {
    const p = pending;
    if (!p || p.settled || !isAllowedDevice(details.device)) return;
    log(`hid-device-added: ${summarize([details.device])}`);
    p.devices.push(details.device);
    run(p);
  });

  ses.on('hid-device-removed', (_event, details) => {
    const p = pending;
    if (!p || p.settled) return;
    const gone = details.device;
    const before = p.devices.length;
    p.devices = p.devices.filter((d) => (gone.guid && d.guid ? d.guid !== gone.guid : d.deviceId !== gone.deviceId));
    if (p.devices.length === before) return;
    log(`hid-device-removed: ${summarize([gone])}`);
    run(p);
  });

  return {
    cancelPending: (why) => {
      if (pending) settle(pending, null, why);
    },
    get selectCount() {
      return selectCount;
    },
  };
}
