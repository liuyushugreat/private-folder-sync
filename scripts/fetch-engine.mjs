#!/usr/bin/env node
// Download and verify the official Syncthing engine binaries that are bundled with the app.
// Usage: node scripts/fetch-engine.mjs [--platform win|mac|all] [--force]
import AdmZip from 'adm-zip';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = 'v2.2.0';
const CACHE_DIR = path.join(ROOT, '.tmp', 'engine-cache');

const ENGINES = {
  win: {
    zipName: `syncthing-windows-amd64-${VERSION}.zip`,
    url: `https://github.com/syncthing/syncthing/releases/download/${VERSION}/syncthing-windows-amd64-${VERSION}.zip`,
    sha256: 'b1d231de3656f3f0160f0cac88c6652da8e568827971a7b418b2c07de3184315',
    binary: 'syncthing.exe',
    dest: path.join(ROOT, 'vendor', 'engine', 'win', 'syncthing.exe'),
  },
  mac: {
    zipName: `syncthing-macos-universal-${VERSION}.zip`,
    url: `https://github.com/syncthing/syncthing/releases/download/${VERSION}/syncthing-macos-universal-${VERSION}.zip`,
    sha256: '1bba6d628e0a5598aa24422ab9ccd0045f2bbfdd136468995991848085e3ea08',
    binary: 'syncthing',
    dest: path.join(ROOT, 'vendor', 'engine', 'mac', 'syncthing'),
  },
};

function parseArgs(argv) {
  const args = { platform: process.platform === 'darwin' ? 'mac' : 'win', force: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--force') args.force = true;
    else if (argv[i] === '--platform') args.platform = argv[++i];
    else if (argv[i].startsWith('--platform=')) args.platform = argv[i].slice('--platform='.length);
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: node scripts/fetch-engine.mjs [--platform win|mac|all] [--force]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  if (!['win', 'mac', 'all'].includes(args.platform)) throw new Error('--platform must be win, mac or all');
  return args;
}

async function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function download(url, destination) {
  console.log(`Downloading ${url}`);
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`Download failed: HTTP ${response.status} ${response.statusText}`);
  const temp = `${destination}.download`;
  const stream = fs.createWriteStream(temp);
  const reader = response.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (!stream.write(Buffer.from(value))) await new Promise((resolve) => stream.once('drain', resolve));
    }
  } finally {
    stream.end();
    await new Promise((resolve, reject) => {
      stream.once('finish', resolve);
      stream.once('error', reject);
    });
  }
  console.log(`  downloaded ${(received / 1024 / 1024).toFixed(1)} MB`);
  await fsp.rename(temp, destination);
}

async function ensureArchive(key, force) {
  const engine = ENGINES[key];
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  const archive = path.join(CACHE_DIR, engine.zipName);
  if (fs.existsSync(archive) && (await sha256File(archive)) === engine.sha256) {
    console.log(`Using cached ${engine.zipName}`);
    return archive;
  }
  if (fs.existsSync(archive)) await fsp.rm(archive, { force: true });
  await download(engine.url, archive);
  const actual = await sha256File(archive);
  if (actual !== engine.sha256) {
    await fsp.rm(archive, { force: true });
    throw new Error(`SHA-256 mismatch for ${engine.zipName}: expected ${engine.sha256}, got ${actual}`);
  }
  console.log(`  SHA-256 verified: ${actual}`);
  return archive;
}

async function extract(key, archive, force) {
  const engine = ENGINES[key];
  const existingOk = fs.existsSync(engine.dest) && fs.statSync(engine.dest).size > 10 * 1024 * 1024;
  if (existingOk && !force) {
    console.log(`Engine already present: ${path.relative(ROOT, engine.dest)} (use --force to re-extract)`);
    return;
  }
  const zip = new AdmZip(archive);
  const entries = zip.getEntries();
  const find = (basename) => entries.find((e) => !e.isDirectory && path.posix.basename(e.entryName) === basename);
  const binaryEntry = find(engine.binary);
  if (!binaryEntry) throw new Error(`Archive ${engine.zipName} does not contain ${engine.binary}`);
  await fsp.mkdir(path.dirname(engine.dest), { recursive: true });
  await fsp.writeFile(engine.dest, binaryEntry.getData());
  if (key === 'mac') await fsp.chmod(engine.dest, 0o755);

  const docs = [
    ['LICENSE.txt', 'LICENSE.txt'],
    ['AUTHORS.txt', 'AUTHORS.txt'],
    ['README.txt', 'SYNCTHING-README.txt'],
  ];
  for (const [source, target] of docs) {
    const entry = find(source);
    if (entry) await fsp.writeFile(path.join(ROOT, 'vendor', 'engine', target), entry.getData());
  }
  console.log(`Extracted ${path.relative(ROOT, engine.dest)} (${(binaryEntry.header.size / 1024 / 1024).toFixed(1)} MB)`);
}

async function writeManifest() {
  const manifest = {
    engine: 'Syncthing',
    version: VERSION,
    license: 'MPL-2.0 (see engine/LICENSE.txt)',
    fetchedAt: new Date().toISOString(),
    source: `https://github.com/syncthing/syncthing/releases/tag/${VERSION}`,
    artifacts: Object.fromEntries(Object.entries(ENGINES).map(([key, e]) => [key, {
      file: e.zipName,
      url: e.url,
      sha256: e.sha256,
      binary: `engine/${key}/${e.binary}`,
    }])),
  };
  await fsp.mkdir(path.join(ROOT, 'vendor', 'engine'), { recursive: true });
  await fsp.writeFile(path.join(ROOT, 'vendor', 'engine', 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const keys = args.platform === 'all' ? ['win', 'mac'] : [args.platform];
  console.log(`Syncthing ${VERSION} · platform: ${keys.join(', ')} · cache: ${path.relative(ROOT, CACHE_DIR) || CACHE_DIR}`);
  for (const key of keys) {
    const archive = await ensureArchive(key, args.force);
    await extract(key, archive, args.force);
  }
  await writeManifest();
  console.log('Engine files are ready under vendor/engine.');
}

main().catch((error) => {
  console.error(`engine:fetch failed: ${error.message}`);
  process.exit(1);
});
