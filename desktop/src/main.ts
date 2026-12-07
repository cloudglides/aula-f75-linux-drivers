// Electron main process for the AULA F75 Controller desktop shell.
//
//   electron .               production UI from renderer/ over app://aula
//   electron . --dev         http://localhost:3000 (run `bun dev` in web/)
//   electron . --smoke-test  headless-friendly self-check, exits 0/1
//                            (--smoke-screenshot=<file.png> also saves a capture)

import { app, BrowserWindow, dialog, protocol, session } from 'electron';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppRequestHandler } from './app-protocol';
import { APP_HOST, APP_SCHEME, APP_START_URL, DEV_START_URL, sameOriginAs } from './config';
import { devCsp } from './csp';
import { installHidHandlers, type HidWiring } from './hid-chooser';
import { installMenu } from './menu';
import { runSmokeTest } from './smoke';

const log = (msg: string) => console.log(`[aula-desktop] ${msg}`);

if (process.getuid?.() === 0) {
  console.error(
    '[aula-desktop] Refusing to run as root. Install udev/99-aula-f75.rules once instead ' +
      '(see desktop/README.md) and start the app as your normal user.',
  );
  process.exit(1);
}

const args = new Set(process.argv.slice(1));
const DEV = args.has('--dev');
const SMOKE = args.has('--smoke-test');
const SMOKE_SCREENSHOT = process.argv.find((a) => a.startsWith('--smoke-screenshot='))?.split('=').slice(1).join('=');
const START_URL = DEV ? DEV_START_URL : APP_START_URL;
const isAppUrl = sameOriginAs(START_URL);
const isDevServer = sameOriginAs(DEV_START_URL);

// Must run before 'ready'. standard: real origin and relative URLs (Next's
// /_next/... paths); secure: secure context, which WebHID requires.
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

// Keep smoke runs out of the real profile (localStorage holds user profiles).
// One fixed throwaway dir, wiped per run: Chromium keeps writing to it while
// shutting down, so deleting it at exit is unreliable.
if (SMOKE) {
  const smokeProfile = path.join(os.tmpdir(), 'aula-desktop-smoke-profile');
  rmSync(smokeProfile, { recursive: true, force: true });
  mkdirSync(smokeProfile, { recursive: true });
  app.setPath('userData', smokeProfile);
}

let mainWindow: BrowserWindow | null = null;
let hid: HidWiring | null = null;

// WebHID lets one page hold the keyboard; a second window would fight over it.
if (!SMOKE && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  // Every webContents, including any we did not create, stays on the app origin.
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-frame-navigate', (e) => {
      if (!isAppUrl(e.url)) {
        e.preventDefault();
        log(`blocked navigation to ${e.url}`);
      }
    });
    contents.on('will-redirect', (e) => {
      if (!isAppUrl(e.url)) {
        e.preventDefault();
        log(`blocked redirect to ${e.url}`);
      }
    });
    contents.setWindowOpenHandler(({ url }) => {
      log(`blocked window.open(${url})`);
      return { action: 'deny' };
    });
    contents.on('will-attach-webview', (e) => e.preventDefault());
  });

  app.on('window-all-closed', () => app.quit());

  app
    .whenReady()
    .then(start)
    .catch((err: unknown) => {
      console.error('[aula-desktop] startup failed:', err);
      app.exit(1);
    });
}

async function start(): Promise<void> {
  const ses = session.defaultSession;

  if (!DEV) {
    const root = path.join(app.getAppPath(), 'renderer');
    if (!existsSync(path.join(root, 'index.html'))) {
      dialog.showErrorBox('UI not built', `${root}/index.html is missing. Run "bun run build" in desktop/ first.`);
      app.exit(1);
      return;
    }
    protocol.handle(APP_SCHEME, createAppRequestHandler({ root, host: APP_HOST }));
  }

  // No remote content. app:// never passes through webRequest; this catches
  // every http(s)/ws(s) request and only lets the dev server through in --dev.
  ses.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (details, callback) => {
      const ok = DEV && isDevServer(details.url.replace(/^ws/, 'http'));
      if (!ok) log(`blocked request: ${details.url}`);
      callback({ cancel: !ok });
    },
  );

  if (DEV) {
    // Production CSP comes from the app:// handler; the dev server sends none.
    const csp = devCsp(new URL(DEV_START_URL).origin);
    ses.webRequest.onHeadersReceived({ urls: [`${DEV_START_URL}*`] }, (details, callback) => {
      callback({ responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [csp] } });
    });
  }

  // Downloads: only blobs the app itself made (Save trace).
  ses.on('will-download', (event, item) => {
    const url = item.getURL();
    if (!url.startsWith('blob:') || !isAppUrl(url.slice('blob:'.length))) {
      event.preventDefault();
      log(`blocked download: ${url}`);
    }
  });

  hid = installHidHandlers(ses, {
    isAppOrigin: isAppUrl,
    getWindow: () => mainWindow,
    log,
    waitPromptTimeoutMs: SMOKE ? 1500 : undefined,
  });

  installMenu(() => mainWindow, log);
  mainWindow = createWindow();

  if (SMOKE) {
    const ok = await runSmokeTest(mainWindow, hid, { appUrl: START_URL, dev: DEV, screenshotPath: SMOKE_SCREENSHOT }, log);
    app.exit(ok ? 0 : 1);
  }
}

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1100,
    height: 900,
    minWidth: 720,
    minHeight: 560,
    show: false,
    backgroundColor: '#0a0a0a',
    title: 'AULA F75 Controller (unofficial)',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    hid?.cancelPending('window closed');
    mainWindow = null;
  });
  win.loadURL(START_URL).catch((err: unknown) => {
    log(`failed to load ${START_URL}: ${String(err)}`);
    if (DEV) log('Is the dev server running? cd web && bun dev');
  });
  return win;
}
