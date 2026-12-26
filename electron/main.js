const { app, BrowserWindow, Menu, ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { initDatabase, initDeferredSessionDb } = require('../src/db');
const { startServer } = require('../src/server');
const {
  computeInstallFingerprint,
  checkInstallSetupRequired,
  initSetupContext,
  markSetupCompleted,
} = require('../src/installState');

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
    const userDataDir = app.getPath('userData');
    const backupDir = path.join(app.getPath('documents'), 'GST Billing Backups');
    fs.mkdirSync(backupDir, { recursive: true });
    process.env.APP_USER_DATA_DIR = userDataDir;
    process.env.BACKUP_DIR = backupDir;

    ipcMain.handle('backup:select-file', async () => {
      fs.mkdirSync(backupDir, { recursive: true });
      const res = await dialog.showOpenDialog(mainWindow, {
        title: 'Select Database Backup (.sqlite)',
        defaultPath: backupDir,
        properties: ['openFile'],
        filters: [
          { name: 'SQLite Database', extensions: ['sqlite', 'db'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });
      if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
        return { canceled: true };
      }
      const filePath = res.filePaths[0];
      const buf = fs.readFileSync(filePath);
      return {
        canceled: false,
        filePath,
        fileName: path.basename(filePath),
        size: buf.length,
        base64: buf.toString('base64'),
      };
    });

    ipcMain.handle('backup:open-folder', async () => {
      fs.mkdirSync(backupDir, { recursive: true });
      const errMsg = await shell.openPath(backupDir);
      return { success: !errMsg, error: errMsg || null, path: backupDir };
    });

    ipcMain.handle('app:restart', () => {
      if (httpServer) {
        try {
          httpServer.close();
        } catch (_) {
          // ignore close error
        }
        httpServer = null;
      }
      app.releaseSingleInstanceLock();
      if (process.env.PORTABLE_EXECUTABLE_FILE) {
        app.relaunch({ execPath: process.env.PORTABLE_EXECUTABLE_FILE });
      } else {
        app.relaunch();
      }
      app.exit(0);
    });

    const dbPath = path.join(userDataDir, 'gst_billing.sqlite');
    const fingerprint = computeInstallFingerprint({
      isPackaged: app.isPackaged,
      execPath: process.execPath,
      appPath: app.getAppPath(),
      appVersion: app.getVersion(),
      portableExecutableFile: process.env.PORTABLE_EXECUTABLE_FILE || '',
    });
    const setupCheck = checkInstallSetupRequired(userDataDir, dbPath, fingerprint, backupDir);
    initSetupContext({
      userDataDir,
      dbPath,
      fingerprint,
      required: setupCheck.required,
      reason: setupCheck.reason,
    });

    if (setupCheck.required) {
      await initDeferredSessionDb(dbPath);
    } else {
      await initDatabase(dbPath);
      if (setupCheck.autoInitFresh) {
        markSetupCompleted('auto_first_install');
      }
    }

    const serverInfo = await startServer(0);
    httpServer = serverInfo.server;
    const initialUrl = setupCheck.required ? `${serverInfo.url}/setup` : serverInfo.url;
    console.log(
      `GST Billing Desktop started at ${initialUrl} | DB: ${dbPath} | Backups: ${backupDir} | SetupRequired: ${setupCheck.required} (${setupCheck.reason || 'none'})`
    );
    createWindow(initialUrl);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow(initialUrl);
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
