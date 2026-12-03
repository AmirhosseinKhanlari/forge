import { app, BrowserWindow, nativeTheme, net, protocol, shell } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerIpc } from './ipc.ts';
import { setWindow } from './events.ts';
import { isInsideProjects } from './store.ts';
import { stopWorker } from './worker.ts';
import { getSettings } from './settings.ts';
import { startMonitor, stopMonitor } from './monitor.ts';
import { startInventory } from './inventory.ts';
import { startDetector, stopDetector } from './detector.ts';
import { onStatus as printerOnStatus } from './printer.ts';

app.setName('Forge');

// forge-file://local/<encoded absolute path> serves project files (models, images) to the UI,
// restricted to the projects folder.
protocol.registerSchemesAsPrivileged([
  { scheme: 'forge-file', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

function createWindow() {
  const win = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1100,
    minHeight: 700,
    title: 'Forge',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#151514' : '#f5f4f1',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  setWindow(win);
  win.on('closed', () => setWindow(null));
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('http://localhost:5199') && !url.startsWith('file://')) e.preventDefault();
  });
  const dev = process.env.FORGE_DEV_URL;
  if (dev) win.loadURL(dev);
  else win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
}

app.whenReady().then(() => {
  const t = getSettings().theme;
  nativeTheme.themeSource = t;
  protocol.handle('forge-file', (req) => {
    const u = new URL(req.url);
    const file = decodeURIComponent(u.pathname.replace(/^\//, ''));
    if (!isInsideProjects(file)) return new Response('Forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });
  registerIpc();
  createWindow();
  // print monitor: idles until a print is running and monitoring is enabled in Settings
  startMonitor();
  // filament inventory: deduct finished prints, follow the AMS, warn when a spool runs low
  startInventory(printerOnStatus);
  // on-device failure detector: idles unless enabled in Settings and set up (alert only)
  startDetector();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  stopWorker();
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  stopWorker();
  stopMonitor();
  stopDetector();
});
