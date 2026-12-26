import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  appendSyncDecisionLog,
  evaluateSyncDecision,
  findLatestArchivedVersion,
  nextConflictCopyPath,
  sha256File,
} from '../src/main/core/syncPolicy';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudsync-policy-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
});

describe('同步判定策略（哈希优先 + UTC 修改时间 + 近似时间冲突）', () => {
  const base = {
    oldHash: 'a'.repeat(64),
    newHash: 'b'.repeat(64),
    oldMtimeMs: 1_800_000_000_000,
    newMtimeMs: 1_800_000_010_000,
    hashFirst: true,
    thresholdMs: 2000,
    lastSyncedMs: 1_799_999_000_000,
  };

  it('哈希一致时视为同一文件，不再按时间覆盖或判定冲突', () => {
    const result = evaluateSyncDecision({
      ...base,
      newHash: base.oldHash,
      newMtimeMs: base.oldMtimeMs + 3_600_000,
      lastSyncedMs: base.oldMtimeMs - 1000,
    });
    expect(result.decision).toBe('identical');
    expect(result.hashEqual).toBe(true);
    expect(result.preserveOldAsConflict).toBe(false);
  });

  it('关闭哈希优先后回退为按 UTC 修改时间判定', () => {
    const result = evaluateSyncDecision({ ...base, hashFirst: false, newHash: base.oldHash });
    expect(result.decision).toBe('newer-wins');
    expect(result.hashEqual).toBe(true);
  });

  it('另一端 UTC 修改时间较新时采用新版本覆盖旧版本', () => {
    const result = evaluateSyncDecision(base);
    expect(result.decision).toBe('newer-wins');
    expect(result.preserveOldAsConflict).toBe(false);
    expect(result.deltaMs).toBe(10_000);
  });

  it('旧版本在最近确认同步后被本机修改且两端时间相差在阈值内时保留冲突副本', () => {
    const localEditedAt = base.lastSyncedMs! + 5000;
    const result = evaluateSyncDecision({
      ...base,
      oldMtimeMs: localEditedAt,
      newMtimeMs: localEditedAt + 1500,
    });
    expect(result.decision).toBe('near-time-conflict');
    expect(result.preserveOldAsConflict).toBe(true);
    expect(result.deltaMs).toBe(1500);

    const outsideWindow = evaluateSyncDecision({
      ...base,
      oldMtimeMs: localEditedAt,
      newMtimeMs: localEditedAt + 2001,
    });
    expect(outsideWindow.decision).toBe('newer-wins');

    const notLocalEdit = evaluateSyncDecision({
      ...base,
      oldMtimeMs: base.lastSyncedMs! - 1,
      newMtimeMs: base.lastSyncedMs! + 1000,
    });
    expect(notLocalEdit.decision).toBe('newer-wins');

    const guardDisabled = evaluateSyncDecision({
      ...base,
      oldMtimeMs: localEditedAt,
      newMtimeMs: localEditedAt + 100,
      thresholdMs: 0,
    });
    expect(guardDisabled.decision).toBe('newer-wins');
  });

  it('收到的版本 UTC 时间反而更早时不丢弃旧版本，保留为冲突副本', () => {
    const result = evaluateSyncDecision({
      ...base,
      oldMtimeMs: base.newMtimeMs + 10_000,
      newMtimeMs: base.newMtimeMs,
    });
    expect(result.decision).toBe('older-overwritten');
    expect(result.preserveOldAsConflict).toBe(true);
  });

  it('计算文件 SHA-256 并找到最新的历史版本文件', async () => {
    const dir = await makeTempDir();
    const archiveRoot = path.join(dir, 'root.cloudsync-versions');
    await fs.mkdir(path.join(archiveRoot, '论文'), { recursive: true });
    await fs.writeFile(path.join(archiveRoot, '论文', '报告~20261220-100500.docx'), 'old-1');
    await fs.writeFile(path.join(archiveRoot, '论文', '报告~20261221-090000.docx'), 'old-2');
    await fs.writeFile(path.join(archiveRoot, '论文', '报告~20261222-090000.docx'), 'old-3');
    await fs.writeFile(path.join(archiveRoot, '论文', '报告-其他.docx'), 'noise');
    const latest = await findLatestArchivedVersion(archiveRoot, '论文/报告.docx');
    expect(latest?.fileName).toBe('报告~20261222-090000.docx');
    expect(await sha256File(latest!.filePath)).toBe(await sha256File(path.join(archiveRoot, '论文', '报告~20261222-090000.docx')));
    expect(await findLatestArchivedVersion(archiveRoot, '../论文/报告.docx')).toBeNull();
    expect(await findLatestArchivedVersion(archiveRoot, '不存在/报告.docx')).toBeNull();
  });

  it('冲突副本使用 .sync-conflict- 命名并在重名时递增', async () => {
    const dir = await makeTempDir();
    const stamp = Date.UTC(2026, 11, 26, 4, 0, 0);
    const first = await nextConflictCopyPath(dir, '实验结果.xlsx', stamp, 'TESTDEV-1234567');
    expect(path.basename(first)).toBe('实验结果.sync-conflict-20261226-040000-TESTDEV.xlsx');
    await fs.writeFile(first, 'x');
    const second = await nextConflictCopyPath(dir, '实验结果.xlsx', stamp, 'TESTDEV-1234567');
    expect(path.basename(second)).toBe('实验结果.sync-conflict-20261226-040000-TESTDEV-2.xlsx');
  });

  it('同步判定日志记录 UTC 时间、哈希与判定结果并自动轮转', async () => {
    const dir = await makeTempDir();
    const entry = {
      at: '2026-12-26T05:00:00.000Z',
      taskId: 'phd-1',
      taskLabel: '同步演示',
      relativePath: '论文/报告.docx',
      direction: 'in' as const,
      oldMtimeUtc: '2026-12-25T01:00:00.000Z',
      newMtimeUtc: '2026-12-26T02:00:00.000Z',
      oldHash: '1'.repeat(64),
      newHash: '2'.repeat(64),
      hashEqual: false,
      deltaMs: 86_400_000,
      thresholdMs: 2000,
      hashFirst: true,
      lastSyncedAtUtc: '2026-12-24T00:00:00.000Z',
      decision: 'newer-wins' as const,
      conflictFile: null,
    };
    await appendSyncDecisionLog(dir, entry);
    const logPath = path.join(dir, 'logs', 'sync-decisions.jsonl');
    const lines = (await fs.readFile(logPath, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ relativePath: '论文/报告.docx', decision: 'newer-wins', oldMtimeUtc: entry.oldMtimeUtc, newMtimeUtc: entry.newMtimeUtc });

    await fs.writeFile(logPath, 'x'.repeat(4 * 1024 * 1024 + 10));
    await appendSyncDecisionLog(dir, entry);
    expect(await fs.readFile(path.join(dir, 'logs', 'sync-decisions.1.jsonl'), 'utf8')).toContain('x'.repeat(100));
    expect((await fs.readFile(logPath, 'utf8')).trim().split('\n')).toHaveLength(1);
  });
});
