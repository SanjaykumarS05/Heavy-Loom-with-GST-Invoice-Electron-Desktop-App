const fs = require('fs');
const path = require('path');

const STATE_FILENAME = 'install-state.json';
const REINSTALL_MARKER = '.reinstall-pending';

let runtimeSetupContext = {
  required: false,
  reason: null,
  userDataDir: null,
  dbPath: null,
  fingerprint: null,
};

function safeStat(targetPath) {
  try {
    return fs.statSync(targetPath);
  } catch (_) {
    return null;
  }
}

function computeInstallFingerprint({
  isPackaged = false,
  execPath = process.execPath,
  appPath = path.resolve(__dirname, '..'),
  appVersion = '1.0.0',
  portableExecutableFile = process.env.PORTABLE_EXECUTABLE_FILE || '',
} = {}) {
  const isPortable = Boolean(portableExecutableFile);
  const mode = isPortable ? 'portable' : isPackaged ? 'packaged' : 'dev';
  const targetPath = isPortable ? portableExecutableFile : isPackaged ? execPath : appPath;
  const targetStat = safeStat(targetPath);

  // In dev mode, also track entry files' birthtime so deleting & recreating project files triggers setup
  const mainJsStat = !isPackaged && !isPortable ? safeStat(path.join(appPath, 'electron', 'main.js')) : null;
  const pkgStat = !isPackaged && !isPortable ? safeStat(path.join(appPath, 'package.json')) : null;

  return {
    mode,
    targetPath,
    appVersion: String(appVersion || '1.0.0'),
    birthtimeMs: targetStat ? Math.round(targetStat.birthtimeMs || 0) : 0,
    mtimeMs: isPackaged || isPortable ? (targetStat ? Math.round(targetStat.mtimeMs || 0) : 0) : 0,
    size: isPackaged || isPortable ? (targetStat ? targetStat.size || 0 : 0) : 0,
    entryBirthtimeMs: mainJsStat ? Math.round(mainJsStat.birthtimeMs || 0) : 0,
    pkgBirthtimeMs: pkgStat ? Math.round(pkgStat.birthtimeMs || 0) : 0,
  };
}

function fingerprintsMatch(saved, current) {
  if (!saved || !current) return false;
  const keys = [
    'mode',
    'targetPath',
    'appVersion',
    'birthtimeMs',
    'mtimeMs',
    'size',
    'entryBirthtimeMs',
    'pkgBirthtimeMs',
  ];
  return keys.every((k) => saved[k] === current[k]);
}

function hasSqliteBackups(backupDir) {
  if (!backupDir || !fs.existsSync(backupDir)) return false;
  try {
    const entries = fs.readdirSync(backupDir, { withFileTypes: true });
    return entries.some((e) => e.isFile() && e.name.toLowerCase().endsWith('.sqlite'));
  } catch (_) {
    return false;
  }
}

function checkInstallSetupRequired(userDataDir, dbPath, fingerprint, backupDir = null) {
  const hasOldDb = Boolean(dbPath && fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0);
  const hasBackups = hasSqliteBackups(backupDir);
  const hasRestorableData = hasOldDb || hasBackups;

  const markerPath = path.join(userDataDir, REINSTALL_MARKER);
  if (fs.existsSync(markerPath)) {
    return hasRestorableData
      ? { required: true, reason: 'reinstall_marker', autoInitFresh: false }
      : { required: false, reason: 'first_install_clean', autoInitFresh: true };
  }

  const statePath = path.join(userDataDir, STATE_FILENAME);
  if (!fs.existsSync(statePath)) {
    return hasRestorableData
      ? { required: true, reason: 'first_install_or_cleared', autoInitFresh: false }
      : { required: false, reason: 'first_install_clean', autoInitFresh: true };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (_) {
    return hasRestorableData
      ? { required: true, reason: 'invalid_state', autoInitFresh: false }
      : { required: false, reason: 'first_install_clean', autoInitFresh: true };
  }

  if (!parsed || !parsed.setupCompleted) {
    return hasRestorableData
      ? { required: true, reason: 'setup_incomplete', autoInitFresh: false }
      : { required: false, reason: 'first_install_clean', autoInitFresh: true };
  }

  if (!fingerprintsMatch(parsed.fingerprint, fingerprint)) {
    return hasRestorableData
      ? { required: true, reason: 'installation_changed', autoInitFresh: false }
      : { required: false, reason: 'first_install_clean', autoInitFresh: true };
  }

  if (!hasOldDb) {
    return hasBackups
      ? { required: true, reason: 'missing_database', autoInitFresh: false }
      : { required: false, reason: 'first_install_clean', autoInitFresh: true };
  }

  return { required: false, reason: null, autoInitFresh: false };
}

function initSetupContext({ userDataDir, dbPath, fingerprint, required, reason }) {
  runtimeSetupContext = {
    required: Boolean(required),
    reason: reason || null,
    userDataDir,
    dbPath,
    fingerprint,
  };
  return runtimeSetupContext;
}

function getSetupContext() {
  return runtimeSetupContext;
}

function isSetupPending() {
  return Boolean(runtimeSetupContext && runtimeSetupContext.required);
}

function markSetupCompleted(choice) {
  const { userDataDir, fingerprint } = runtimeSetupContext;
  if (!userDataDir) {
    runtimeSetupContext.required = false;
    return;
  }

  fs.mkdirSync(userDataDir, { recursive: true });

  const markerPath = path.join(userDataDir, REINSTALL_MARKER);
  if (fs.existsSync(markerPath)) {
    try {
      fs.unlinkSync(markerPath);
    } catch (_) {
      // ignore
    }
  }

  const statePath = path.join(userDataDir, STATE_FILENAME);
  const tmpPath = `${statePath}.tmp`;
  const payload = {
    setupCompleted: true,
    choice: choice || 'unknown',
    completedAt: new Date().toISOString(),
    fingerprint,
  };
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpPath, statePath);

  runtimeSetupContext.required = false;
  runtimeSetupContext.reason = null;
}

module.exports = {
  STATE_FILENAME,
  REINSTALL_MARKER,
  computeInstallFingerprint,
  fingerprintsMatch,
  checkInstallSetupRequired,
  initSetupContext,
  getSetupContext,
  isSetupPending,
  markSetupCompleted,
};
