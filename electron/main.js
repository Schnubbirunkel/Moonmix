// The desktop app: Moonmix in its own window. The program itself is the same as `npm start`.
import { app, BrowserWindow, Menu, dialog, nativeTheme, shell, systemPreferences } from 'electron';
import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { App } from '../src/app.js';
import { Store } from '../src/config.js';
import { Updater, installMac, installWindows } from '../src/update.js';

const MAC = process.platform === 'darwin', WIN = process.platform === 'win32', demo = process.argv.includes('--demo');
const store = new Store(demo ? mkdtempSync(join(tmpdir(), 'moonmix-demo-')) : undefined);
// Window data goes beside our own files, not between them.
app.setPath('userData', join(store.dir, 'window'));
const german = () => (store.settings.language || app.getLocale()).startsWith('de');
const say = (de, en) => (german() ? de : en);
let moonmix, win, closing = false;

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => void moonmix?.close());
  process.on('unhandledRejection', (e) => console.error(e?.message ?? e)); // A lost DAW connection must not end the app.
  void app.whenReady().then(start).catch((e) => { dialog.showErrorBox('Moonmix', e.stack ?? String(e)); app.exit(1); });
}

/** Apps started from the Finder do not know the PATH of the terminal, so `claude` and `agy` would be missing. */
function terminalPath() {
  if (process.platform === 'win32') return Promise.resolve();
  return new Promise((resolve) => {
    const child = execFile(process.env.SHELL || '/bin/zsh', ['-ilc', 'printf "<<%s>>" "$PATH"'], { timeout: 5000, env: { ...process.env, DISABLE_AUTO_UPDATE: 'true' } }, (_, out) => {
      const found = /<<(.*)>>/s.exec(out ?? '')?.[1]?.split(delimiter) ?? [];
      const all = [...found, ...(process.env.PATH ?? '').split(delimiter), join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin'];
      process.env.PATH = [...new Set(all.filter(Boolean))].join(delimiter);
      resolve();
    });
    child.stdin?.end();
  });
}

async function install(file, version) {
  if (WIN) return installWindows(file);
  try { await installMac(file, version); } catch (e) {
    if (e.message === 'update_manual') void shell.openPath(file); // Then the user drags it over by hand, as on the first day.
    throw e;
  }
}

async function start() {
  const daws = {};
  if (demo) daws.luna = await (await import('../src/demo.js')).demoDaw();
  await terminalPath();
  moonmix = new App({ store, daws, demo, port: demo ? 4761 : 4760 });
  try { await moonmix.listen(); } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    dialog.showErrorBox('Moonmix', say('Moonmix läuft schon, vermutlich noch die alte Version im Browser. Schließ ihr Terminalfenster und starte die App neu.', 'Moonmix is already running, probably the old browser version. Close its terminal window and start the app again.'));
    return app.exit(1);
  }
  const feed = process.env.MOONMIX_UPDATE_FEED; // Used by the tests.
  if ((MAC || WIN) && app.isPackaged && (!demo || feed)) {
    moonmix.useUpdater(new Updater({ version: app.getVersion(), dir: join(store.dir, 'update'), feed, install, quit: () => { closing = true; app.quit(); } }));
    moonmix.updater.start();
  }
  menu();
  nativeTheme.themeSource = 'dark';
  // On the Mac the system blurs what lies behind the window. Elsewhere the page paints its own backdrop.
  const glass = MAC ? { titleBarStyle: 'hidden', titleBarOverlay: { height: 56 }, trafficLightPosition: { x: 20, y: 21 }, vibrancy: 'under-window', visualEffectState: 'active', backgroundColor: '#00000000' }
    : { backgroundColor: '#111821', ...(WIN && { titleBarStyle: 'hidden', titleBarOverlay: { color: '#00000000', symbolColor: '#eef0f4', height: 56 } }) };
  const home = `http://127.0.0.1:${moonmix.port}/`;
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 420, minHeight: 560, title: 'Moonmix', show: false, autoHideMenuBar: true, ...glass,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // Only our own page lives in this window. Links open in the normal browser.
  const outside = (url) => { if (/^https:\/\//.test(url)) void shell.openExternal(url); };
  win.webContents.setWindowOpenHandler(({ url }) => { outside(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(home)) { e.preventDefault(); outside(url); } });
  // The microphone is for dictating, and only for our own page. macOS asks the user the first time.
  win.webContents.session.setPermissionRequestHandler((_, permission, answer, details) => {
    const mine = permission === 'media' && details.requestingUrl?.startsWith(home) && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio';
    if (!mine || !MAC) return answer(mine);
    systemPreferences.askForMediaAccess('microphone').then(answer, () => answer(false));
  });
  win.once('ready-to-show', () => win.show());
  win.on('close', (e) => {
    if (closing || !moonmix.running) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question', message: say('Die KI arbeitet noch an deinem Mix.', 'The AI is still working on your mix.'), detail: say('Wenn du jetzt beendest, bleibt der Mix halb fertig.', 'If you quit now, the mix stays half done.'),
      buttons: [say('Weiterarbeiten', 'Keep working'), say('Trotzdem beenden', 'Quit anyway')], defaultId: 0, cancelId: 0,
    });
    if (choice === 0) e.preventDefault(); else closing = true;
  });
  await win.loadURL(home);
}

/** macOS needs a menu for copy and paste. */
function menu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(MAC ? [{ role: 'appMenu' }] : []), { role: 'editMenu', label: say('Bearbeiten', 'Edit') },
    { label: say('Ansicht', 'View'), submenu: [{ role: 'resetZoom', label: say('Normale Größe', 'Actual size') }, { role: 'zoomIn', label: say('Größer', 'Zoom in') }, { role: 'zoomOut', label: say('Kleiner', 'Zoom out') }, { type: 'separator' }, { role: 'togglefullscreen', label: say('Vollbild', 'Full screen') }] },
    ...(MAC ? [{ role: 'windowMenu', label: say('Fenster', 'Window') }] : []),
  ]));
}
