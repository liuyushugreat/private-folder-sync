// electron-builder afterPack hook.
// 1. Ensure the bundled macOS engine keeps its executable bit even when the repository
//    was prepared on Windows.
// 2. Fail fast if the platform engine is missing from the packaged resources.
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function afterPack(context) {
  const platform = context.electronPlatformName;
  const projectDir = context.packager.projectDir;
  const resourcesDir = platform === 'darwin'
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources');

  const osDir = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'win' : null;
  if (osDir) {
    const binaryName = platform === 'win32' ? 'syncthing.exe' : 'syncthing';
    const binaryPath = path.join(resourcesDir, 'engine', osDir, binaryName);
    if (!fs.existsSync(binaryPath)) {
      throw new Error(`Bundled sync engine is missing from package: ${binaryPath}`);
    }
    if (platform === 'darwin') fs.chmodSync(binaryPath, 0o755);
  }

  const iconPath = path.join(resourcesDir, 'assets', 'icon.png');
  if (!fs.existsSync(iconPath)) {
    throw new Error(`Application assets are missing from package: ${iconPath}`);
  }
  const manifest = path.join(resourcesDir, 'engine', 'manifest.json');
  if (!fs.existsSync(manifest)) {
    throw new Error(`Engine manifest is missing from package: ${manifest} (run "npm run engine:fetch" first)`);
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8'));
  console.log(`  • afterPack ok: 私有同步 ${pkg.version} (${platform}/${context.arch}) engine=${osDir}`);
};
