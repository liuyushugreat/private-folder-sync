import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanupSyncthingTempFiles, isSyncthingTempName } from '../src/main/core/tempCleanup';

const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudsync-temp-clean-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe('中断传输临时文件清理', () => {
  it('识别 Syncthing 临时文件命名', () => {
    expect(isSyncthingTempName('.syncthing.report.pdf.tmp')).toBe(true);
    expect(isSyncthingTempName('~syncthing~data.bin.tmp')).toBe(true);
    expect(isSyncthingTempName('report.pdf')).toBe(false);
    expect(isSyncthingTempName('.syncthing.report.pdf')).toBe(false);
    expect(isSyncthingTempName('notes.tmp')).toBe(false);
  });

  it('只清理足够旧的残留临时文件，保留正式文件与正在写入的临时文件', async () => {
    const root = await makeRoot();
    const nested = path.join(root, 'sub', 'deep');
    await fs.mkdir(nested, { recursive: true });
    await fs.mkdir(path.join(root, '.stversions'), { recursive: true });
    const oldTime = new Date(Date.now() - 60_000);

    const staleTop = path.join(root, '.syncthing.big.iso.tmp');
    const staleNested = path.join(nested, '~syncthing~paper.docx.tmp');
    const freshTemp = path.join(root, '.syncthing.active.bin.tmp');
    const normal = path.join(root, 'keep.txt');
    const versionTemp = path.join(root, '.stversions', '.syncthing.old.tmp');
    await fs.writeFile(staleTop, 'partial-1');
    await fs.writeFile(staleNested, 'partial-22');
    await fs.writeFile(freshTemp, 'still-writing');
    await fs.writeFile(normal, 'real file');
    await fs.writeFile(versionTemp, 'archive');
    await fs.utimes(staleTop, oldTime, oldTime);
    await fs.utimes(staleNested, oldTime, oldTime);
    await fs.utimes(versionTemp, oldTime, oldTime);

    const result = await cleanupSyncthingTempFiles(root, { minAgeMs: 10_000 });
    expect(result.count).toBe(2);
    expect(result.bytes).toBe(Buffer.byteLength('partial-1') + Buffer.byteLength('partial-22'));
    await expect(fs.stat(staleTop)).rejects.toThrow();
    await expect(fs.stat(staleNested)).rejects.toThrow();
    await expect(fs.stat(freshTemp)).resolves.toBeTruthy();
    await expect(fs.stat(normal)).resolves.toBeTruthy();
    await expect(fs.stat(versionTemp)).resolves.toBeTruthy();
  });
});
