// Application menu, including the udev help. The app never installs the rule
// itself and never asks for root: it shows the commands and, if asked, saves a
// copy of the rule file where the user chooses.

import { app, clipboard, dialog, Menu, type BrowserWindow, type MenuItemConstructorOptions } from 'electron';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const RULE_NAME = '99-aula-f75.rules';

/** Packaged: shipped via electron-builder extraResources. Unpackaged: the repo's udev/. */
export function udevRulePath(): string | null {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'udev', RULE_NAME)]
    : [path.join(app.getAppPath(), '..', 'udev', RULE_NAME)];
  return candidates.find((p) => existsSync(p)) ?? null;
}

const installCommands = (rulePath: string) =>
  [
    `sudo cp '${rulePath.replaceAll("'", "'\\''")}' /etc/udev/rules.d/`,
    'sudo udevadm control --reload-rules && sudo udevadm trigger',
  ].join('\n');

async function showUdevHelp(win: BrowserWindow | null, log: (m: string) => void): Promise<void> {
  const shipped = udevRulePath();
  const target = shipped ?? `<path to>/${RULE_NAME}`;
  const options = {
    type: 'info' as const,
    title: 'Linux device access',
    message: 'Allow your user to open the keyboard without root',
    detail:
      'Linux only lets root open the keyboard\'s /dev/hidraw node until a udev rule grants access. ' +
      'This app never installs the rule itself and never runs as root. Run these once in a terminal, ' +
      'then unplug and replug the keyboard:\n\n' +
      installCommands(target) +
      (shipped ? `\n\nRule file: ${shipped}` : '\n\nThe rule file is udev/99-aula-f75.rules in the project repository.') +
      '\n\nIt grants read/write on the F75 and dongle hidraw nodes (MODE="0666"); the file header shows a tighter GROUP="input" variant.',
    buttons: shipped ? ['Copy commands', 'Save rule file…', 'Close'] : ['Close'],
    cancelId: shipped ? 2 : 0,
    defaultId: shipped ? 2 : 0,
    noLink: true,
  };
  const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  if (!shipped) return;

  if (response === 0) {
    await clipboard.writeText(installCommands(shipped));
    return;
  }
  if (response === 1) {
    const saveOpts = { defaultPath: path.join(app.getPath('home'), RULE_NAME), title: 'Save udev rule' };
    const res = win ? await dialog.showSaveDialog(win, saveOpts) : await dialog.showSaveDialog(saveOpts);
    if (res.canceled || !res.filePath) return;
    await writeFile(res.filePath, await readFile(shipped));
    log(`saved udev rule copy to ${res.filePath}`);
    await clipboard.writeText(installCommands(res.filePath));
    const done = {
      type: 'info' as const,
      title: 'Saved',
      message: 'Rule saved. Install commands copied to the clipboard.',
      detail: installCommands(res.filePath),
    };
    if (win) await dialog.showMessageBox(win, done);
    else await dialog.showMessageBox(done);
  }
}

async function showAbout(win: BrowserWindow | null): Promise<void> {
  const options = {
    type: 'info' as const,
    title: `About ${app.getName()}`,
    message: `${app.getName()} ${app.getVersion()}`,
    detail:
      `Electron ${process.versions.electron} · Chromium ${process.versions.chrome}\n\n` +
      'Configures the AULA F75 over WebHID. Everything runs locally; the app makes no network requests.',
  };
  if (win) await dialog.showMessageBox(win, options);
  else await dialog.showMessageBox(options);
}

export function installMenu(getWindow: () => BrowserWindow | null, log: (m: string) => void): void {
  const fail = (what: string) => (err: unknown) => log(`${what} failed: ${String(err)}`);
  const template: MenuItemConstructorOptions[] = [
    { label: 'File', submenu: [{ role: 'quit' }] },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Linux device access (udev rule)…',
          click: () => void showUdevHelp(getWindow(), log).catch(fail('udev help')),
        },
        { type: 'separator' },
        { label: 'About', click: () => void showAbout(getWindow()).catch(fail('about')) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
