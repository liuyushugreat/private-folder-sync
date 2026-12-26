#!/usr/bin/env node
// Development runner: Vite renderer dev server + esbuild watch for main/preload + Electron.
// Usage: npm run dev
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEV_URL = 'http://127.0.0.1:5173';
const electronBin = path.join(ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'Electron');

let electronProcess = null;
let restartTimer = null;
let stopping = false;

function startElectron() {
  if (stopping) return;
  if (electronProcess && electronProcess.exitCode === null) {
    electronProcess.removeAllListeners('exit');
    electronProcess.kill();
  }
  electronProcess = spawn(electronBin, ['.'], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, CLOUDSYNC_DEV_SERVER_URL: DEV_URL },
  });
  electronProcess.on('exit', (code) => {
    if (!stopping && code !== 0) console.log(`[electron] exited with code ${code}`);
  });
}

function scheduleRestart() {
  if (stopping) return;
  clearTimeout(restartTimer);
  restartTimer = setTimeout(startElectron, 350);
}

const server = await createServer({
  configFile: path.join(ROOT, 'vite.config.mts'),
  server: { host: '127.0.0.1', port: 5173, strictPort: true },
});
await server.listen();
console.log(`[renderer] dev server ready at ${DEV_URL}`);

let firstBuild = true;
const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  sourcemap: true,
  external: ['electron'],
  logLevel: 'info',
  plugins: [{
    name: 'restart-electron',
    setup(build) {
      build.onEnd((result) => {
        if (result.errors.length) return;
        if (firstBuild) return;
        scheduleRestart();
      });
    },
  }],
};

const mainCtx = await esbuild.context({
  ...common,
  entryPoints: [path.join(ROOT, 'src', 'main', 'index.ts')],
  outfile: path.join(ROOT, 'dist', 'main', 'index.cjs'),
});
const preloadCtx = await esbuild.context({
  ...common,
  entryPoints: [path.join(ROOT, 'src', 'preload', 'index.ts')],
  outfile: path.join(ROOT, 'dist', 'preload', 'index.cjs'),
});

await Promise.all([mainCtx.watch(), preloadCtx.watch()]);
firstBuild = false;
// Give the first esbuild pass a moment to flush output files before launching Electron.
await new Promise((resolve) => setTimeout(resolve, 500));
startElectron();

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(restartTimer);
  try { await Promise.all([mainCtx.dispose(), preloadCtx.dispose()]); } catch { /* ignore */ }
  try { await server.close(); } catch { /* ignore */ }
  if (electronProcess && electronProcess.exitCode === null) electronProcess.kill();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
