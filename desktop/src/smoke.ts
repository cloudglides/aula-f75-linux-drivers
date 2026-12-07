// `--smoke-test`: load the UI, check it rendered cleanly, exercise the WebHID
// wiring up to the chooser, probe the security guards, then exit 0/1.
// Never opens a device: with no F75 attached the chooser has nothing to grant,
// and Chromium only reads sysfs while enumerating.

import type { BrowserWindow } from 'electron';
import { writeFile } from 'node:fs/promises';
import type { HidWiring } from './hid-chooser';

type Phase = 'load' | 'hid' | 'probe';

interface ConsoleEntry {
  phase: Phase;
  level: string;
  message: string;
  source: string;
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(pred: () => boolean, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return true;
    await delay(100);
  }
  return pred();
}

const PAGE_STATE = `(() => {
  const buttons = [...document.querySelectorAll('button')].map(b => b.textContent.trim());
  const urls = [...document.querySelectorAll('[src],[href]')].map(e => e.getAttribute('src') || e.getAttribute('href'));
  return {
    href: location.href,
    secureContext: isSecureContext,
    webHid: typeof navigator.hid?.requestDevice === 'function',
    title: document.title,
    hasConnectButton: buttons.includes('Connect keyboard'),
    tabs: buttons.filter(b => ['Effects','Per-Key','Animations','Remap','Macros','Settings'].includes(b)),
    bodyBackground: getComputedStyle(document.body).backgroundColor,
    stylesheets: document.styleSheets.length,
    remoteUrlsInDom: urls.filter(u => /^(https?:)?\\/\\//i.test(u)),
    nodeInPage: typeof require !== 'undefined' || typeof process !== 'undefined' || typeof module !== 'undefined',
  };
})()`;

export interface SmokeOptions {
  appUrl: string;
  /** --dev: the dev CSP allows eval (React Refresh), so that probe is skipped. */
  dev: boolean;
  /** Optional PNG of the rendered window, taken after load. */
  screenshotPath?: string;
}

export async function runSmokeTest(
  win: BrowserWindow,
  hid: HidWiring,
  { appUrl, dev, screenshotPath }: SmokeOptions,
  log: (m: string) => void,
): Promise<boolean> {
  const wc = win.webContents;
  const entries: ConsoleEntry[] = [];
  const failures: string[] = [];
  let phase: Phase = 'load';

  wc.on('console-message', (e) => {
    entries.push({ phase, level: e.level, message: e.message, source: e.sourceId });
  });
  wc.on('did-fail-load', (_e, code, desc, url) => failures.push(`did-fail-load ${code} ${desc} ${url}`));
  wc.on('render-process-gone', (_e, d) => failures.push(`renderer gone: ${d.reason}`));

  const check = (ok: boolean, what: string) => {
    log(`smoke: ${ok ? 'PASS' : 'FAIL'} ${what}`);
    if (!ok) failures.push(what);
  };

  if (wc.isLoading()) await new Promise<void>((r) => wc.once('did-finish-load', () => r()));
  await delay(2500); // hydration + effects

  const state = (await wc.executeJavaScript(PAGE_STATE)) as Record<string, unknown>;
  log(`smoke: page state ${JSON.stringify(state)}`);
  check(state.href === appUrl, `loaded ${appUrl}`);
  check(state.secureContext === true, 'secure context');
  check(state.webHid === true, 'navigator.hid available');
  check(state.hasConnectButton === true, 'UI rendered (Connect keyboard button)');
  check(Array.isArray(state.tabs) && state.tabs.length === 6, 'all six tabs rendered');
  check(state.bodyBackground === 'rgb(10, 10, 10)', 'stylesheet applied under CSP');
  check(Array.isArray(state.remoteUrlsInDom) && state.remoteUrlsInDom.length === 0, 'no remote URLs in DOM');
  check(state.nodeInPage === false, 'no Node globals in page');
  if (screenshotPath) {
    await writeFile(screenshotPath, (await wc.capturePage()).toPNG());
    log(`smoke: screenshot written to ${screenshotPath}`);
  }

  // WebHID: requestDevice needs a user gesture; executeJavaScript can supply one.
  phase = 'hid';
  const before = hid.selectCount;
  await wc.executeJavaScript(
    `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Connect keyboard').click()`,
    true,
  );
  const fired = await waitFor(() => hid.selectCount > before, 5000);
  check(fired, 'select-hid-device fired (hid permission check passed)');
  // Electron resolves requestDevice() with [] on cancel ("No device selected");
  // Chromium rejects with NotFoundError ("Connect cancelled"). Either is clean.
  const cancelled = await waitFor(
    () => entries.some((e) => /No device selected|Connect cancelled/.test(e.message)),
    10000,
  );
  check(cancelled, 'with no device attached the request ends cleanly in the page');

  // Security probes: errors in this phase are expected (CSP reports).
  phase = 'probe';
  const probe = (await wc.executeJavaScript(
    `(async () => {
      const opened = window.open('https://example.com/');
      let fetchBlocked = false;
      try { await fetch('https://example.com/', { mode: 'no-cors' }); } catch { fetchBlocked = true; }
      let evalBlocked = false;
      try { new Function('return 1')(); } catch { evalBlocked = true; }
      return { windowOpenBlocked: opened === null, fetchBlocked, evalBlocked };
    })()`,
    true,
  )) as Record<string, boolean>;
  log(`smoke: probes ${JSON.stringify(probe)}`);
  check(probe.windowOpenBlocked, 'window.open to a remote URL denied');
  check(probe.fetchBlocked, 'remote fetch blocked');
  if (!dev) check(probe.evalBlocked, 'eval blocked by CSP');

  for (const target of ['https://example.com/', 'file:///etc/passwd']) {
    await wc.executeJavaScript(`location.href = ${JSON.stringify(target)}; 0`, true).catch(() => undefined);
    await delay(800);
    check(wc.getURL() === appUrl, `navigation to ${target} blocked`);
  }

  // View → Toggle Developer Tools must still work with the navigation guards
  // attached to every webContents.
  wc.openDevTools({ mode: 'detach' });
  const devtoolsUp = await waitFor(() => {
    const dt = wc.devToolsWebContents;
    return !!dt && !dt.isLoading() && dt.getURL().startsWith('devtools://');
  }, 8000);
  check(devtoolsUp, 'DevTools open');
  wc.closeDevTools();

  const unexpected = entries.filter((e) => e.phase !== 'probe' && (e.level === 'error' || e.level === 'warning'));
  for (const e of entries) log(`smoke: console[${e.phase}/${e.level}] ${e.message} (${e.source})`);
  check(unexpected.length === 0, `no console errors/warnings while loading and connecting (${unexpected.length})`);

  log(failures.length === 0 ? 'smoke: ALL PASSED' : `smoke: ${failures.length} FAILED: ${failures.join('; ')}`);
  return failures.length === 0;
}
