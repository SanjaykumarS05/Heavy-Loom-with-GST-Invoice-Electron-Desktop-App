const { app, BrowserWindow, Menu } = require('electron');
const path = require('path');
const { initDatabase } = require('../src/db');
const { startServer } = require('../src/server');

let mainWindow = null;
let httpServer = null;

const appIconPath =
  process.platform === 'win32'
    ? path.join(__dirname, 'icon.ico')
    : path.join(__dirname, 'icon.png');

function createWindow(appUrl) {
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 860,
    minWidth: 1024,
    minHeight: 700,
    title: 'GST Billing Application',
    icon: appIconPath,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Hide default menu bar for clean desktop app look
  Menu.setApplicationMenu(null);

  mainWindow.loadURL(appUrl);

  // Support print windows & PDF previews opened via target="_blank" or window.open
  mainWindow.webContents.setWindowOpenHandler(() => ({
    action: 'allow',
    overrideBrowserWindowOptions: {
      width: 960,
      height: 760,
      parent: mainWindow,
      icon: appIconPath,
      autoHideMenuBar: true,
      title: 'Print Preview - GST Billing Application',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    },
  }));

  mainWindow.webContents.on('did-create-window', (childWindow) => {
    childWindow.setMenuBarVisibility(false);
  });

  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    const dbPath = path.join(app.getPath('userData'), 'gst_billing.sqlite');
    await initDatabase(dbPath);
    const serverInfo = await startServer(0);
    httpServer = serverInfo.server;
    console.log(`GST Billing Desktop started at ${serverInfo.url} | DB: ${dbPath}`);
    createWindow(serverInfo.url);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow(serverInfo.url);
      }
    });
  });
}

app.on('window-all-closed', () => {
  if (httpServer) {
    httpServer.close();
    httpServer = null;
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
