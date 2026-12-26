const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');
const unpackedDir = path.join(distDir, 'win-unpacked');
const isPortableOnly = process.argv.includes('--portable');

function canCleanDir(dirPath) {
  if (!fs.existsSync(dirPath)) return true;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
    return true;
  } catch (err) {
    return false;
  }
}

function runElectronBuilder(extraArgs = []) {
  const targetArgs = isPortableOnly ? ['--win', 'portable'] : ['--win'];
  const cliPath = require.resolve('electron-builder/cli');
  const res = spawnSync(process.execPath, [cliPath, ...targetArgs, ...extraArgs], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  return res.status ?? 1;
}

const unlocked = canCleanDir(unpackedDir);
if (unlocked) {
  const exitCode = runElectronBuilder();
  process.exit(exitCode);
}

console.log(
  '\n[build] Notice: "dist\\win-unpacked" is currently locked by another process (e.g. IDE file watcher).'
);
console.log('[build] Building into a temporary output directory and updating installers in "dist\\"...');

const tempOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gst-billing-dist-'));
try {
  const exitCode = runElectronBuilder([`--config.directories.output=${tempOutDir}`]);
  if (exitCode !== 0) {
    process.exit(exitCode);
  }

  fs.mkdirSync(distDir, { recursive: true });
  const entries = fs.readdirSync(tempOutDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const srcFile = path.join(tempOutDir, entry.name);
    const destFile = path.join(distDir, entry.name);
    try {
      fs.copyFileSync(srcFile, destFile);
      console.log(`[build] Updated dist\\${entry.name}`);
    } catch (copyErr) {
      console.warn(`[build] Could not overwrite dist\\${entry.name}: ${copyErr.message}`);
    }
  }
  console.log('\n[build] Build completed successfully!');
} finally {
  try {
    fs.rmSync(tempOutDir, { recursive: true, force: true });
  } catch (_) {
    // ignore cleanup error
  }
}
