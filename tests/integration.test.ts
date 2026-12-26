import { afterAll, afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AppService } from '../src/main/core/appService';
import { getFreePort } from '../src/main/core/engineManager';
import { StaticNetwork } from '../src/main/core/network';
import { encodeHostCode, parseHostCode, randomPairingToken } from '../src/main/core/pairingCode';
import { formatPairingReport } from '../src/shared/pairing';
import {
  deriveArchivePath,
  isPrivateTailscaleIpv4,
  validateEntryName,
} from '../src/main/core/pathSafety';
import { ActivityLog } from '../src/main/core/activity';
import { StateStore, migrateState } from '../src/main/core/store';
import type { NtpSample } from '../src/main/core/clockCheck';
import { RELEASE_NOTES } from '../src/shared/releaseNotes';

const binaryPath = path.resolve('vendor/engine', process.platform === 'win32' ? 'win/syncthing.exe' : 'mac/syncthing');
const runRoot = path.join(process.cwd(), '.tmp', 'tests', `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
const activeServices: AppService[] = [];

async function createService(name: string, port: number, options: { loopbackTest?: boolean; networkIp?: string | null; rescanIntervalS?: number | null; ntpQuery?: (host: string) => Promise<NtpSample> } = {}): Promise<AppService> {
  const dataDir = path.join(runRoot, `data-${name}`);
  await fs.mkdir(dataDir, { recursive: true });
  const svc = new AppService({
    dataDir,
    binaryPath,
    appVersion: '1.0.0-test',
    network: new StaticNetwork(options.networkIp === undefined ? '127.0.0.1' : options.networkIp),
    loopbackTest: options.loopbackTest !== false,
    syncPortOverride: port,
    fsWatcherDelayS: 1,
    rescanIntervalS: options.rescanIntervalS === null ? undefined : (options.rescanIntervalS ?? 20),
    refreshIntervalMs: 250,
    networkPollIntervalMs: 5000,
    ntpQuery: options.ntpQuery,
    clockCheckInitialDelayMs: 60_000,
    clockCheckIntervalMs: 60_000,
  });
  activeServices.push(svc);
  await svc.initialize();
  const dashboard = await svc.getDashboard();
  expect(dashboard.device.error, `engine failed to start: ${dashboard.device.error}`).toBeNull();
  expect(dashboard.engine.running).toBe(true);
  return svc;
}

async function waitFor<T>(fn: () => Promise<T | false | null | undefined>, timeoutMs = 25_000, label = 'condition'): Promise<T> {
  const started = Date.now();
  let lastError: unknown = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ''}`);
}

async function pairServices(a: AppService, b: AppService): Promise<void> {
  const generated = await a.generateHostCode();
  expect(generated.ok, generated.message).toBe(true);
  const code = generated.dashboard.pairing.hostCode;
  expect(code).toBeTruthy();
  expect(generated.dashboard.pairing.phase).toBe('host_ready');
  expect(generated.dashboard.pairing.statusLabel).toBe('等待另一台电脑输入识别码');

  const redeemed = await b.redeemHostCode(code!);
  expect(redeemed.ok, redeemed.message).toBe(true);
  const aId = (await a.getDashboard()).device.id!;
  const bId = (await b.getDashboard()).device.id!;
  await waitFor(async () => {
    const da = await a.getDashboard();
    const db = await b.getDashboard();
    const linkA = da.pairing.links.find((l) => l.deviceId === bId && l.connected);
    const linkB = db.pairing.links.find((l) => l.deviceId === aId && l.connected);
    return !!linkA && !!linkB && da.pairing.phase === 'connected' && db.pairing.phase === 'connected';
  }, 25_000, 'paired devices to connect');
  const da = await a.getDashboard();
  const db = await b.getDashboard();
  expect(da.pairing.statusLabel).toBe('配对链接成功');
  expect(db.pairing.statusLabel).toBe('配对链接成功');
  expect(da.pairing.report).toBeNull();
  expect(db.pairing.report).toBeNull();
  const linkA = da.pairing.links.find((l) => l.deviceId === bId)!;
  expect(linkA).toMatchObject({
    localName: da.device.name,
    localTailscaleIp: '127.0.0.1',
    peerName: db.device.name,
    peerTailscaleIp: '127.0.0.1',
    connected: true,
  });
  expect(linkA.peerSyncPort).toBe(db.device.syncPort);
  const linkB = db.pairing.links.find((l) => l.deviceId === aId)!;
  expect(linkB.peerTailscaleIp).toBe('127.0.0.1');
  expect(linkB.localTailscaleIp).toBe('127.0.0.1');
}

async function shareAndAccept(a: AppService, b: AppService, label: string, rootA: string, parentB: string): Promise<{ taskId: string; targetPath: string }> {
  const aId = (await a.getDashboard()).device.id!;
  const candidates = await a.preflightFolders([rootA]);
  expect(candidates[0].valid, candidates[0].errors.join('; ')).toBe(true);
  await a.addFolder({ path: rootA, label, peerIds: [aId ? (await b.getDashboard()).device.id! : ''], acknowledgeWarnings: true });
  const offer = await waitFor(async () => {
    const db = await b.getDashboard();
    return db.incoming[0] ?? null;
  }, 15_000, 'incoming folder offer');
  const preview = await b.previewAccept(offer.folderId, offer.senderId, 'parent', parentB);
  expect(preview.valid, preview.errors.join('; ')).toBe(true);
  await b.acceptOffer({ folderId: offer.folderId, senderId: offer.senderId, mode: 'parent', selectedPath: parentB, acknowledge: true });
  await waitFor(async () => {
    const da = await a.getDashboard();
    const db = await b.getDashboard();
    return da.tasks.find((t) => t.id === offer.folderId)?.status === 'synced'
      && db.tasks.find((t) => t.id === offer.folderId)?.status === 'synced';
  }, 30_000, 'initial sync to complete');
  return { taskId: offer.folderId, targetPath: preview.targetPath };
}

async function waitForText(file: string, expected: string, timeout = 25_000): Promise<void> {
  await waitFor(async () => {
    try { return (await fs.readFile(file, 'utf8')) === expected; } catch { return false; }
  }, timeout, `${path.basename(file)} to contain expected content`);
}

interface SnapshotEntry { type: 'file' | 'dir'; hash?: string; size?: number }

async function snapshot(root: string): Promise<Record<string, SnapshotEntry>> {
  const result: Record<string, SnapshotEntry> = {};
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (!rel && (entry.name === '.stfolder' || entry.name === '.stversions' || entry.name.startsWith('.syncthing.') || entry.name.startsWith('~syncthing~'))) continue;
      const key = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        result[key] = { type: 'dir' };
        await walk(full, key);
      } else if (entry.isFile()) {
        const data = await fs.readFile(full);
        result[key] = { type: 'file', hash: crypto.createHash('sha256').update(data).digest('hex'), size: data.length };
      }
    }
  };
  await walk(root, '');
  return result;
}

async function waitForSynced(a: AppService, b: AppService, taskId: string): Promise<void> {
  await waitFor(async () => {
    const da = await a.getDashboard();
    const db = await b.getDashboard();
    return da.tasks.find((t) => t.id === taskId)?.status === 'synced'
      && db.tasks.find((t) => t.id === taskId)?.status === 'synced';
  }, 25_000, 'both sides synced');
}

afterEach(async () => {
  while (activeServices.length) {
    const svc = activeServices.pop()!;
    await svc.shutdown().catch(() => undefined);
  }
});

afterAll(async () => {
  await fs.rm(runRoot, { recursive: true, force: true }).catch(() => undefined);
});

describe('私有同步核心同步流程（真实 Syncthing 2.2.0，回环测试模式）', () => {
  it('完成配对、共享邀请、接受、递归双向同步、暂停恢复与解除任务', async () => {
    const a = await createService('flow-a', 22310);
    const b = await createService('flow-b', 22311);
    await pairServices(a, b);

    // Verify the generated engine configuration is restricted to explicit loopback endpoints in test mode.
    const configXml = await fs.readFile(path.join(runRoot, 'data-flow-a', 'engine', 'config.xml'), 'utf8');
    expect(configXml).toContain('<listenAddress>tcp4://127.0.0.1:22310</listenAddress>');
    expect(configXml).toContain('<globalAnnounceEnabled>false</globalAnnounceEnabled>');
    expect(configXml).toContain('<localAnnounceEnabled>false</localAnnounceEnabled>');
    expect(configXml).toContain('<relaysEnabled>false</relaysEnabled>');
    expect(configXml).toContain('<natEnabled>false</natEnabled>');
    expect(configXml).not.toContain('tcp4://0.0.0.0');
    expect(configXml).toContain('tcp4://127.0.0.1:22311');
    expect(configXml).toContain('<allowedNetwork>127.0.0.1/32</allowedNetwork>');

    const rootA = path.join(runRoot, 'flow-root-a');
    const parentB = path.join(runRoot, 'flow-parent-b');
    await fs.mkdir(path.join(rootA, '论文', '第3章'), { recursive: true });
    await fs.mkdir(path.join(rootA, '空目录'), { recursive: true });
    await fs.mkdir(parentB, { recursive: true });
    await fs.writeFile(path.join(rootA, '论文', '第3章', '实验结果.xlsx'), 'initial excel data');
    await fs.writeFile(path.join(rootA, 'README 说明.txt'), '第一版');
    await fs.writeFile(path.join(rootA, '.hidden'), 'hidden');
    await fs.writeFile(path.join(rootA, '空文件.txt'), '');

    const { taskId, targetPath } = await shareAndAccept(a, b, '同步演示', rootA, parentB);
    expect(targetPath).toBe(path.join(parentB, '同步演示'));
    expect(await snapshot(targetPath)).toEqual(await snapshot(rootA));

    // Bidirectional edits from B, including a Chinese filename, nested folder and deletion.
    await fs.writeFile(path.join(targetPath, 'README 说明.txt'), '第二版 from Mac');
    await fs.mkdir(path.join(targetPath, '新建子目录', '深'), { recursive: true });
    await fs.writeFile(path.join(targetPath, '新建子目录', '深', '新 文件.txt'), '来自另一端的更新');
    await fs.unlink(path.join(targetPath, '空文件.txt'));
    await waitForText(path.join(rootA, 'README 说明.txt'), '第二版 from Mac');
    await waitFor(async () => {
      const s = await snapshot(rootA);
      return s['新建子目录/深/新 文件.txt']?.type === 'file' && !s['空文件.txt'];
    }, 25_000, 'new file and deletion to reach A');
    await waitForSynced(a, b, taskId);
    expect(await snapshot(rootA)).toEqual(await snapshot(targetPath));

    // Pause A: B must not be able to deliver updates while A is paused.
    await a.setTaskPaused(taskId, true);
    await waitFor(async () => (await a.getDashboard()).tasks.find((t) => t.id === taskId)?.status === 'paused', 10_000, 'A paused');
    await waitFor(async () => {
      const db = await b.getDashboard();
      return db.tasks.find((t) => t.id === taskId)?.status === 'waiting_peer';
    }, 15_000, 'B to observe paused peer');
    await fs.writeFile(path.join(targetPath, '暂停期间.txt'), '暂停时不应到达');
    await new Promise((resolve) => setTimeout(resolve, 2600));
    await expect(fs.access(path.join(rootA, '暂停期间.txt'))).rejects.toThrow();
    await a.setTaskPaused(taskId, false);
    await waitForText(path.join(rootA, '暂停期间.txt'), '暂停时不应到达');
    await waitForSynced(a, b, taskId);
    expect(await snapshot(rootA)).toEqual(await snapshot(targetPath));

    // Unshare/remove: local files and version archive must remain.
    await b.removeTask(taskId);
    expect(await snapshot(targetPath)).toEqual(await snapshot(rootA));
    await waitFor(async () => {
      const da = await a.getDashboard();
      return da.tasks.find((t) => t.id === taskId)?.status === 'waiting_accept';
    }, 15_000, 'A to observe B no longer sharing');
    await a.removeTask(taskId);
    const finalA = await a.getDashboard();
    expect(finalA.tasks.find((t) => t.id === taskId)).toBeUndefined();
    expect((await fs.readFile(path.join(rootA, 'README 说明.txt'), 'utf8'))).toBe('第二版 from Mac');
    expect((await fs.stat(deriveArchivePath(rootA))).isDirectory()).toBe(true);
  });

  it('保留冲突副本、列出并另存历史版本、恢复历史版本并同步回另一端', async () => {
    const a = await createService('ver-a', 22312);
    const b = await createService('ver-b', 22313);
    await pairServices(a, b);
    const rootA = path.join(runRoot, 'ver-root-a');
    const parentB = path.join(runRoot, 'ver-parent-b');
    await fs.mkdir(rootA, { recursive: true });
    await fs.mkdir(parentB, { recursive: true });
    await fs.writeFile(path.join(rootA, '论文.txt'), 'v1');
    const { taskId, targetPath } = await shareAndAccept(a, b, '版本与冲突', rootA, parentB);
    const fileB = path.join(targetPath, '论文.txt');
    expect(await fs.readFile(fileB, 'utf8')).toBe('v1');

    // B modifies -> A archives v1 in the external sibling archive directory.
    await fs.writeFile(fileB, 'v2');
    await waitForText(path.join(rootA, '论文.txt'), 'v2');
    await waitForSynced(a, b, taskId);
    const versions = await waitFor(async () => {
      const list = await a.listVersions(taskId);
      return list.files.some((f) => f.path === '论文.txt' && f.versions.length >= 1) ? list : null;
    }, 15_000, 'archived version v1 on A');
    expect(versions.archivePath).toBe(deriveArchivePath(rootA));
    const v1Entry = versions.files.find((f) => f.path === '论文.txt')!.versions.find((v) => v.size === 2)!;
    expect(v1Entry).toBeTruthy();

    const copiesDir = path.join(runRoot, 'copies');
    const copyPath = path.join(copiesDir, '论文-v1-副本.txt');
    await a.saveVersionCopy(taskId, '论文.txt', v1Entry.versionTime, copyPath);
    expect(await fs.readFile(copyPath, 'utf8')).toBe('v1');
    await expect(a.saveVersionCopy(taskId, '论文.txt', v1Entry.versionTime, path.join(rootA, 'inside.txt'))).rejects.toThrow(/同步目录/);

    // Restoring on A becomes a new local change and propagates to B.
    await a.restoreVersion(taskId, '论文.txt', v1Entry.versionTime);
    await waitForText(path.join(rootA, '论文.txt'), 'v1');
    await waitForText(fileB, 'v1');
    await waitForSynced(a, b, taskId);

    // Concurrent offline edit on both sides -> one main file plus one conflict copy, both contents preserved.
    await a.setTaskPaused(taskId, true);
    await waitFor(async () => (await a.getDashboard()).tasks.find((t) => t.id === taskId)?.status === 'paused', 10_000, 'A paused');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await fs.writeFile(path.join(rootA, '论文.txt'), 'A-branch');
    await fs.writeFile(fileB, 'B-branch');
    await new Promise((resolve) => setTimeout(resolve, 1600));
    await a.setTaskPaused(taskId, false);
    const conflicts = await waitFor(async () => {
      const da = await a.getDashboard();
      const db = await b.getDashboard();
      const all = [...da.conflicts, ...db.conflicts];
      return all.length > 0 ? all : null;
    }, 30_000, 'conflict copies to appear');
    expect(conflicts.length).toBeGreaterThanOrEqual(1);
    await waitFor(async () => {
      const filesA = await fs.readdir(rootA);
      const filesB = await fs.readdir(targetPath);
      const conflictA = filesA.some((f) => f.includes('.sync-conflict-'));
      const conflictB = filesB.some((f) => f.includes('.sync-conflict-'));
      if (!conflictA && !conflictB) return false;
      const contents = new Set<string>();
      for (const root of [rootA, targetPath]) {
        for (const name of await fs.readdir(root)) {
          if (name.startsWith('论文') && name.endsWith('.txt')) contents.add(await fs.readFile(path.join(root, name), 'utf8'));
        }
      }
      return contents.has('A-branch') && contents.has('B-branch');
    }, 25_000, 'both conflicting contents preserved');
    await waitFor(async () => {
      const da = await a.getDashboard();
      const db = await b.getDashboard();
      const ta = da.tasks.find((t) => t.id === taskId)!;
      const tb = db.tasks.find((t) => t.id === taskId)!;
      return ta.conflicts.length > 0 && tb.conflicts.length > 0
        && ta.status === 'needs_attention' && tb.status === 'needs_attention';
    }, 30_000, 'conflict copies to propagate and settle on both sides');
    const taskAfter = (await a.getDashboard()).tasks.find((t) => t.id === taskId)!;
    expect(taskAfter.status).toBe('needs_attention');
    expect(taskAfter.statusLabel).toBe('有冲突待处理');
    expect(taskAfter.conflicts.length).toBeGreaterThan(0);
  });

  it('接受共享时可直接使用空文件夹作为目标，并拒绝非空文件夹', async () => {
    const c = await createService('direct-c', 22320);
    const d = await createService('direct-d', 22321);
    await pairServices(c, d);
    const rootC = path.join(runRoot, 'direct-root-c');
    const emptyTarget = path.join(runRoot, 'direct-empty-d');
    const nonEmptyTarget = path.join(runRoot, 'direct-nonempty-d');
    await fs.mkdir(path.join(rootC, '子目录'), { recursive: true });
    await fs.mkdir(emptyTarget, { recursive: true });
    await fs.mkdir(nonEmptyTarget, { recursive: true });
    await fs.writeFile(path.join(rootC, '子目录', '直接模式.txt'), 'direct content');
    await fs.writeFile(path.join(nonEmptyTarget, '已有.txt'), 'keep');
    const cId = (await c.getDashboard()).device.id!;
    const dId = (await d.getDashboard()).device.id!;
    const candidates = await c.preflightFolders([rootC]);
    expect(candidates[0].valid, candidates[0].errors.join('; ')).toBe(true);
    await c.addFolder({ path: rootC, label: '直接目录测试', peerIds: [dId], acknowledgeWarnings: true });
    const offer = await waitFor(async () => (await d.getDashboard()).incoming[0] ?? null, 15_000, 'direct-mode offer');

    const blocked = await d.previewAccept(offer.folderId, offer.senderId, 'direct', nonEmptyTarget);
    expect(blocked.valid).toBe(false);
    expect(blocked.errors.join(' ')).toContain('不是空目录');
    await expect(d.acceptOffer({ folderId: offer.folderId, senderId: offer.senderId, mode: 'direct', selectedPath: nonEmptyTarget, acknowledge: true })).rejects.toThrow(/不是空目录/);
    expect(await fs.readdir(nonEmptyTarget)).toEqual(['已有.txt']);

    const preview = await d.previewAccept(offer.folderId, offer.senderId, 'direct', emptyTarget);
    expect(preview.valid, preview.errors.join('; ')).toBe(true);
    expect(preview.targetPath).toBe(emptyTarget);
    await d.acceptOffer({ folderId: offer.folderId, senderId: offer.senderId, mode: 'direct', selectedPath: emptyTarget, acknowledge: true });
    await waitFor(async () => {
      const dc = await c.getDashboard();
      const dd = await d.getDashboard();
      return dc.tasks.find((t) => t.id === offer.folderId)?.status === 'synced'
        && dd.tasks.find((t) => t.id === offer.folderId)?.status === 'synced';
    }, 30_000, 'direct-mode initial sync');
    expect(await fs.readFile(path.join(emptyTarget, '子目录', '直接模式.txt'), 'utf8')).toBe('direct content');
    expect((await d.getDashboard()).tasks.find((t) => t.id === offer.folderId)?.localPath).toBe(emptyTarget);
    expect(cId).toBeTruthy();
  });

  it('拒绝非空目标、重叠目录、非法配对与不安全的目录名称', async () => {
    const a = await createService('safe-a', 22314);
    const b = await createService('safe-b', 22315);
    await pairServices(a, b);
    const rootA = path.join(runRoot, 'safe-root-a');
    const parentB = path.join(runRoot, 'safe-parent-b');
    await fs.mkdir(rootA, { recursive: true });
    await fs.mkdir(path.join(parentB, '已有内容'), { recursive: true });
    await fs.writeFile(path.join(parentB, '已有内容', '保留.txt'), 'do not overwrite');
    await fs.writeFile(path.join(rootA, 'data.txt'), 'hello');
    const aId = (await a.getDashboard()).device.id!;
    const bId = (await b.getDashboard()).device.id!;

    // Invalid host codes, legacy codes, self pairing, host rejection and unreachable host all produce copyable reports.
    const invalid = await b.redeemHostCode('not-a-code');
    expect(invalid.ok).toBe(false);
    expect(invalid.dashboard.pairing.report?.code).toBe('PAIR_CODE_INVALID');
    // Existing paired links stay intact even when a new pairing attempt fails.
    expect(invalid.dashboard.pairing.links.length).toBeGreaterThan(0);
    expect(formatPairingReport(invalid.dashboard.pairing.report!)).toContain('【私有同步 · 配对失败报告】');

    const legacy = await b.redeemHostCode('CLOUDSYNC-PAIR-1.abcdef');
    expect(legacy.ok).toBe(false);
    expect(legacy.dashboard.pairing.report?.code).toBe('PAIR_CODE_LEGACY');

    const selfCode = await a.generateHostCode();
    expect(selfCode.ok, selfCode.message).toBe(true);
    const self = await a.redeemHostCode(selfCode.dashboard.pairing.hostCode!);
    expect(self.ok).toBe(false);
    expect(self.dashboard.pairing.report?.code).toBe('PAIR_SELF');
    const parsedSelf = parseHostCode(selfCode.dashboard.pairing.hostCode!, true);
    expect(parsedSelf.hostIp).toBe('127.0.0.1');
    expect(parsedSelf.pairingPort).toBe(selfCode.dashboard.pairing.serverPort);
    expect(parsedSelf.token.length).toBe(8);

    // A code pointing at a closed loopback port yields an actionable connection report.
    const closedPort = await getFreePort('127.0.0.1');
    const unreachableCode = encodeHostCode({ hostIp: '127.0.0.1', pairingPort: closedPort, token: randomPairingToken() });
    const unreachable = await b.redeemHostCode(unreachableCode);
    expect(unreachable.ok).toBe(false);
    expect(unreachable.dashboard.pairing.report?.code).toBe('PAIR_UNREACHABLE');
    expect(unreachable.dashboard.pairing.report?.hints.length).toBeGreaterThan(0);
    expect(unreachable.dashboard.pairing.report?.local.tailscaleIp).toBe('127.0.0.1');
    expect(unreachable.dashboard.pairing.report?.remote?.tailscaleIp).toBe('127.0.0.1');
    const reportText = formatPairingReport(unreachable.dashboard.pairing.report!);
    expect(reportText).toContain('PAIR_UNREACHABLE');
    expect(reportText).toContain('排查建议');

    // A valid-looking code with the wrong token is rejected by the host, and both sides keep a report.
    const hostCodeResult = await a.generateHostCode();
    const hostCode = hostCodeResult.dashboard.pairing.hostCode!;
    const parsedHost = parseHostCode(hostCode, true);
    const wrongToken = Buffer.from(parsedHost.token);
    wrongToken[0] ^= 0xff;
    const wrongCode = encodeHostCode({ hostIp: parsedHost.hostIp, pairingPort: parsedHost.pairingPort, token: wrongToken });
    const rejected = await b.redeemHostCode(wrongCode);
    expect(rejected.ok).toBe(false);
    expect(rejected.dashboard.pairing.report?.code).toBe('PAIR_CODE_INVALID');
    expect((await a.getDashboard()).pairing.report?.code).toBe('PAIR_CODE_INVALID');

    // Cancelling the host code makes the previous code expire with a clear reason.
    await a.cancelHostCode();
    const expired = await b.redeemHostCode(hostCode);
    expect(expired.ok).toBe(false);
    expect(expired.dashboard.pairing.report?.code).toBe('PAIR_CODE_EXPIRED');

    expect(isPrivateTailscaleIpv4('100.64.0.1')).toBe(true);
    expect(isPrivateTailscaleIpv4('100.127.255.254')).toBe(true);
    expect(isPrivateTailscaleIpv4('100.128.0.1')).toBe(false);
    expect(isPrivateTailscaleIpv4('192.168.1.2')).toBe(false);
    expect(validateEntryName('CON.txt')).toContain('保留名称');
    expect(validateEntryName('bad?.txt')).toContain('不允许的字符');
    expect(validateEntryName('trailing.')).toContain('结尾');
    expect(validateEntryName('正常文件.txt')).toBeNull();

    // Overlapping folder and preflight rejection.
    await a.addFolder({ path: rootA, label: '已有任务', peerIds: [bId], acknowledgeWarnings: true });
    const overlap = await a.preflightFolders([path.join(rootA, 'data.txt')]);
    expect(overlap[0].valid).toBe(false);
    const nestedDir = path.join(rootA, 'nested-child');
    await fs.mkdir(nestedDir, { recursive: true });
    const nested = await a.preflightFolders([nestedDir]);
    expect(nested[0].valid).toBe(false);
    const siblingCandidate = path.join(runRoot, 'safe-root-a-child');
    await fs.mkdir(siblingCandidate, { recursive: true });
    const sibling = await a.preflightFolders([siblingCandidate]);
    // A sibling directory is allowed; a nested directory inside an existing task must be rejected.
    expect(sibling[0].valid).toBe(true);

    const offer = await waitFor(async () => (await b.getDashboard()).incoming[0] ?? null, 15_000, 'offer');
    // Choosing a parent inside an existing task is rejected, but a safe sibling location is suggested.
    const bExistingRoot = path.join(runRoot, 'safe-b-existing');
    await fs.mkdir(bExistingRoot, { recursive: true });
    await b.addFolder({ path: bExistingRoot, label: 'B已有任务', peerIds: [], acknowledgeWarnings: true });
    const overlapPreview = await b.previewAccept(offer.folderId, offer.senderId, 'parent', bExistingRoot);
    expect(overlapPreview.valid).toBe(false);
    expect(overlapPreview.errors.join(' ')).toContain('重叠');
    expect(overlapPreview.suggestion).toBeTruthy();
    expect(overlapPreview.suggestion!.mode).toBe('parent');
    expect(overlapPreview.suggestion!.selectedPath).toBe(runRoot);
    expect(overlapPreview.suggestion!.targetPath).toBe(path.join(runRoot, offer.label));
    expect(overlapPreview.suggestion!.reason).toContain('B已有任务');
    const suggestedPreview = await b.previewAccept(offer.folderId, offer.senderId, overlapPreview.suggestion!.mode, overlapPreview.suggestion!.selectedPath);
    expect(suggestedPreview.valid, suggestedPreview.errors.join('; ')).toBe(true);
    expect(suggestedPreview.targetPath).toBe(overlapPreview.suggestion!.targetPath);

    const nonEmptyPreview = await b.previewAccept(offer.folderId, offer.senderId, 'parent', parentB);
    // The offered label is "已有任务" and the non-empty directory is named "已有内容"; create the exact collision.
    await fs.mkdir(path.join(parentB, '已有任务'), { recursive: true });
    await fs.writeFile(path.join(parentB, '已有任务', '已存在.txt'), 'keep me');
    const blocked = await b.previewAccept(offer.folderId, offer.senderId, 'parent', parentB);
    expect(blocked.valid).toBe(false);
    expect(blocked.errors.join(' ')).toContain('不是空目录');
    expect(blocked.targetPath).toBe(path.join(parentB, '已有任务'));
    await expect(b.acceptOffer({ folderId: offer.folderId, senderId: offer.senderId, mode: 'parent', selectedPath: parentB, acknowledge: true })).rejects.toThrow(/不是空目录/);
    expect(await fs.readFile(path.join(parentB, '已有任务', '已存在.txt'), 'utf8')).toBe('keep me');
    // Nothing was written into the non-empty target by the rejected accept attempt.
    expect((await fs.readdir(path.join(parentB, '已有任务'))).sort()).toEqual(['已存在.txt']);
    expect(nonEmptyPreview.valid).toBe(true);

    // Reject hides the offer, restoring shows it again.
    await b.rejectOffer(offer.folderId, offer.senderId);
    expect((await b.getDashboard()).incoming.length).toBe(0);
    expect((await b.getDashboard()).ignored.length).toBe(1);
    await b.restoreIgnored();
    expect((await b.getDashboard()).incoming.length).toBe(1);
  });

  it('重启/覆盖升级后保留设备身份、任务、历史版本与活动记录', async () => {
    const a = await createService('upgrade-a', 22316);
    const b = await createService('upgrade-b', 22317);
    await pairServices(a, b);
    const rootA = path.join(runRoot, 'upgrade-root-a');
    const parentB = path.join(runRoot, 'upgrade-parent-b');
    await fs.mkdir(rootA, { recursive: true });
    await fs.mkdir(parentB, { recursive: true });
    await fs.writeFile(path.join(rootA, '长期资料.txt'), 'old');
    const { taskId, targetPath } = await shareAndAccept(a, b, '升级保留测试', rootA, parentB);
    await fs.writeFile(path.join(targetPath, '长期资料.txt'), 'new');
    await waitForText(path.join(rootA, '长期资料.txt'), 'new');
    await waitForSynced(a, b, taskId);
    const beforeA = await a.getDashboard();
    const beforeActivity = a.getActivity({ limit: 100 });
    const beforeVersions = await a.listVersions(taskId);
    expect(beforeVersions.files.length).toBeGreaterThan(0);
    const dataDirA = path.join(runRoot, 'data-upgrade-a');
    const dataDirB = path.join(runRoot, 'data-upgrade-b');
    const idA = beforeA.device.id!;
    await a.shutdown();
    await b.shutdown();

    // Simulate an upgraded build: same data directories, new service instances and version label.
    activeServices.splice(0, activeServices.length);
    const a2 = new AppService({
      dataDir: dataDirA, binaryPath, appVersion: '1.1.0-upgraded', network: new StaticNetwork('127.0.0.1'),
      loopbackTest: true, syncPortOverride: 22316, fsWatcherDelayS: 1, rescanIntervalS: 20, refreshIntervalMs: 250, networkPollIntervalMs: 5000,
    });
    const b2 = new AppService({
      dataDir: dataDirB, binaryPath, appVersion: '1.1.0-upgraded', network: new StaticNetwork('127.0.0.1'),
      loopbackTest: true, syncPortOverride: 22317, fsWatcherDelayS: 1, rescanIntervalS: 20, refreshIntervalMs: 250, networkPollIntervalMs: 5000,
    });
    activeServices.push(a2, b2);
    await a2.initialize();
    await b2.initialize();
    const afterA = await waitFor(async () => {
      const d = await a2.getDashboard();
      return d.tasks.find((t) => t.id === taskId)?.status === 'synced' ? d : null;
    }, 25_000, 'sync to resume after restart');
    expect(afterA.appVersion).toBe('1.1.0-upgraded');
    // Version tracking: the upgraded build records when it first ran and keeps the release history.
    const upgradedEntry = afterA.versionHistory.find((entry) => entry.version === '1.1.0-upgraded');
    expect(upgradedEntry?.current).toBe(true);
    expect(upgradedEntry?.firstSeenAt).toBeTruthy();
    expect(afterA.versionHistory.some((entry) => entry.version === RELEASE_NOTES[0].version && entry.releaseDate === RELEASE_NOTES[0].date)).toBe(true);
    const upgradeLog = a2.getActivity({ limit: 100 });
    expect(upgradeLog.some((entry) => entry.message.includes('程序已从 1.0.0-test 更新到 1.1.0-upgraded'))).toBe(true);
    expect(afterA.device.id).toBe(idA);
    expect(afterA.peers.map((p) => p.deviceId)).toEqual(beforeA.peers.map((p) => p.deviceId));
    const task = afterA.tasks.find((t) => t.id === taskId)!;
    expect(task.localPath).toBe(rootA);
    expect(task.lastSyncedAt).toBe(beforeA.tasks.find((t) => t.id === taskId)!.lastSyncedAt);
    expect(task.archivePath).toBe(deriveArchivePath(rootA));
    const afterActivity = a2.getActivity({ limit: 100 });
    expect(afterActivity.length).toBeGreaterThanOrEqual(beforeActivity.length);
    expect(afterActivity.some((e) => e.id === beforeActivity[0].id)).toBe(true);
    const afterVersions = await a2.listVersions(taskId);
    expect(afterVersions.files.length).toBeGreaterThanOrEqual(beforeVersions.files.length);
    expect(await fs.readFile(path.join(rootA, '长期资料.txt'), 'utf8')).toBe('new');
  });

  it.runIf(process.env.CLOUDSYNC_TEST_REAL_REBIND === '1')('在本机 Tailscale 地址上测试离线、重新检测、恢复生成主机识别码及断线失效', async () => {
    const { TailscaleCliNetwork } = await import('../src/main/core/network');
    const ip = await new TailscaleCliNetwork().getIp();
    if (!ip) throw new Error('本机未获取 Tailscale 地址');
    const port = await getFreePort(ip);
    const network = new StaticNetwork(null);
    const svc = new AppService({ dataDir: path.join(runRoot, 'rebind'), binaryPath, appVersion: '1.1.0-test',
      network, syncPortOverride: port, networkPollIntervalMs: 60000 });
    activeServices.push(svc);
    await svc.initialize();
    const offline = await svc.generateHostCode();
    expect(offline.ok).toBe(false);
    expect(offline.dashboard.pairing.hostCode).toBeNull();
    expect(offline.dashboard.pairing.serverReady).toBe(false);
    expect(offline.dashboard.pairing.report?.code).toBe('PAIR_HOST_NOT_READY');

    network.ip = ip;
    await svc.retryEngine();
    const generated = await svc.generateHostCode();
    expect(generated.ok, generated.message).toBe(true);
    const code = generated.dashboard.pairing.hostCode!;
    expect(code).toBeTruthy();
    expect(generated.dashboard.pairing.serverReady).toBe(true);
    const decoded = parseHostCode(code);
    expect(decoded.hostIp).toBe(ip);
    expect(decoded.pairingPort).toBe(generated.dashboard.pairing.serverPort);
    expect(svc.getRuntimeInfo().bindHost).toBe(ip);

    network.ip = null;
    await svc.retryEngine();
    const lost = await svc.generateHostCode();
    expect(lost.ok).toBe(false);
    expect(lost.dashboard.pairing.hostCode).toBeNull();
    expect(lost.dashboard.pairing.serverReady).toBe(false);
    expect(lost.dashboard.pairing.report?.code).toBe('PAIR_HOST_NOT_READY');
    expect(svc.getRuntimeInfo().bindHost).toBe('127.0.0.1');
  });

  it('同步检查间隔设置会更新任务的引擎扫描间隔并在重启后保留', async () => {
    const svc = await createService('interval', await getFreePort(), { rescanIntervalS: null });
    const root = path.join(runRoot, 'interval-root');
    await fs.mkdir(root, { recursive: true });
    const added = await svc.addFolder({ path: root, label: '间隔测试', peerIds: [], acknowledgeWarnings: true });
    const task = added.tasks.find((t) => t.label === '间隔测试');
    expect(task).toBeTruthy();
    expect(added.prefs.syncIntervalMinutes).toBe(5);
    const xmlPath = path.join(runRoot, 'data-interval', 'engine', 'config.xml');
    const folderPattern = (seconds: number) => new RegExp(`<folder id="${task!.id}"[^>]*rescanIntervalS="${seconds}"`);
    await waitFor(async () => folderPattern(300).test(await fs.readFile(xmlPath, 'utf8')), 10_000, 'default rescan interval 300s');
    const updated = await svc.updatePrefs({ syncIntervalMinutes: 3 });
    expect(updated.prefs.syncIntervalMinutes).toBe(3);
    await waitFor(async () => folderPattern(180).test(await fs.readFile(xmlPath, 'utf8')), 10_000, 'updated rescan interval 180s');
    await expect(svc.updatePrefs({ syncIntervalMinutes: 7 })).rejects.toThrow(/同步检查间隔/);
    expect((await svc.getDashboard()).prefs.syncIntervalMinutes).toBe(3);
    const activity = await svc.getActivity({ limit: 50 });
    expect(activity.some((entry) => entry.message.includes('自动同步检查间隔已设为每 3 分钟'))).toBe(true);
    await svc.shutdown();
    const restarted = await createService('interval', await getFreePort(), { rescanIntervalS: null });
    expect((await restarted.getDashboard()).prefs.syncIntervalMinutes).toBe(3);
    await waitFor(async () => folderPattern(180).test(await fs.readFile(xmlPath, 'utf8')), 10_000, 'restored rescan interval 180s');
  });

  it('同步判定与时钟设置：默认哈希优先、阈值校验、NTP 仅告警并可关闭', async () => {
    let sampleOffset = 600_000;
    let queries = 0;
    const svc = await createService('policy-clock', await getFreePort(), {
      ntpQuery: async (host) => {
        queries += 1;
        return { server: host, offsetMs: sampleOffset, delayMs: 10 };
      },
    });
    const initial = await svc.getDashboard();
    expect(initial.prefs.hashFirst).toBe(true);
    expect(initial.prefs.conflictThresholdSeconds).toBe(2);
    expect(initial.prefs.ntpCheckEnabled).toBe(true);
    expect(initial.clock.enabled).toBe(true);
    expect(initial.clock.state).toBe('checking');

    const warned = await svc.checkClockNow();
    expect(queries).toBe(1);
    expect(warned.clock.state).toBe('warning');
    expect(warned.clock.offsetMs).toBe(600_000);
    expect(warned.clock.server).toBe('ntp.aliyun.com');
    expect(warned.clock.statusLabel).toBe('时钟偏差较大');
    expect(warned.clock.message).toContain('请手动校准系统时间');
    expect(warned.clock.message).toContain('不会修改系统时钟或文件修改时间');
    expect(svc.getActivity({ limit: 50 }).some((entry) => entry.message.includes('时钟偏差告警'))).toBe(true);

    const updated = await svc.updatePrefs({ hashFirst: false, conflictThresholdSeconds: 5 });
    expect(updated.prefs.hashFirst).toBe(false);
    expect(updated.prefs.conflictThresholdSeconds).toBe(5);
    await expect(svc.updatePrefs({ conflictThresholdSeconds: 61 })).rejects.toThrow(/阈值/);
    await expect(svc.updatePrefs({ conflictThresholdSeconds: -1 })).rejects.toThrow(/阈值/);
    expect((await svc.getDashboard()).prefs.conflictThresholdSeconds).toBe(5);
    expect(svc.getActivity({ limit: 50 }).some((entry) => entry.message.includes('哈希优先校验') && entry.message.includes('已关闭'))).toBe(true);

    sampleOffset = 1200;
    const ok = await svc.checkClockNow();
    expect(ok.clock.state).toBe('ok');
    expect(queries).toBe(2);
    expect(svc.getActivity({ limit: 50 }).some((entry) => entry.message.includes('时钟偏差检查正常'))).toBe(true);

    const disabled = await svc.updatePrefs({ ntpCheckEnabled: false });
    expect(disabled.prefs.ntpCheckEnabled).toBe(false);
    expect(disabled.clock.state).toBe('disabled');
    const stillDisabled = await svc.checkClockNow();
    expect(stillDisabled.clock.state).toBe('disabled');
    expect(queries).toBe(2);
    const persisted = JSON.parse(await fs.readFile(path.join(runRoot, 'data-policy-clock', 'state.json'), 'utf8'));
    expect(persisted.prefs).toMatchObject({ hashFirst: false, conflictThresholdSeconds: 5, ntpCheckEnabled: false });
  });

  it('同步模式：固定本机为主（只发送）+ 仅接收（从机）实现单向覆盖', async () => {
    const a = await createService('mode-a', await getFreePort());
    const b = await createService('mode-b', await getFreePort());
    await pairServices(a, b);
    const rootA = path.join(runRoot, 'mode-root-a');
    const parentB = path.join(runRoot, 'mode-parent-b');
    await fs.mkdir(rootA, { recursive: true });
    await fs.mkdir(parentB, { recursive: true });
    await fs.writeFile(path.join(rootA, '单向.txt'), 'v1-from-A');
    const { taskId, targetPath } = await shareAndAccept(a, b, '单向模式', rootA, parentB);
    expect((await a.getDashboard()).tasks.find((t) => t.id === taskId)?.syncMode).toBe('latest');
    expect((await b.getDashboard()).tasks.find((t) => t.id === taskId)?.syncMode).toBe('latest');

    await a.updateTask(taskId, { syncMode: 'source' });
    await b.updateTask(taskId, { syncMode: 'receive' });
    await waitFor(async () => {
      const da = await a.getDashboard();
      const db = await b.getDashboard();
      return da.tasks.find((t) => t.id === taskId)?.syncMode === 'source'
        && db.tasks.find((t) => t.id === taskId)?.syncMode === 'receive';
    }, 10_000, 'sync modes applied');
    await waitFor(async () => {
      const xml = await fs.readFile(path.join(runRoot, 'data-mode-a', 'engine', 'config.xml'), 'utf8');
      return new RegExp(`<folder[^>]*id="${taskId}"[^>]*type="sendonly"`).test(xml);
    }, 10_000, 'source folder type sendonly');
    await waitFor(async () => {
      const xml = await fs.readFile(path.join(runRoot, 'data-mode-b', 'engine', 'config.xml'), 'utf8');
      return new RegExp(`<folder[^>]*id="${taskId}"[^>]*type="receiveonly"`).test(xml);
    }, 10_000, 'receive folder type receiveonly');

    const fileA = path.join(rootA, '单向.txt');
    const fileB = path.join(targetPath, '单向.txt');
    await fs.writeFile(fileA, 'v2-from-A');
    await waitForText(fileB, 'v2-from-A', 25_000);

    // Local changes on the receive-only follower must not travel back to the source.
    await fs.writeFile(path.join(targetPath, '只在B.txt'), 'b-local-only');
    await fs.writeFile(fileB, 'v3-local-B');
    await new Promise((resolve) => setTimeout(resolve, 4500));
    await expect(fs.access(path.join(rootA, '只在B.txt'))).rejects.toThrow();
    expect(await fs.readFile(fileA, 'utf8')).toBe('v2-from-A');

    // A newer source version still overwrites the follower's local change.
    await fs.writeFile(fileA, 'v4-from-A');
    await waitForText(fileB, 'v4-from-A', 25_000);
    await expect(fs.access(path.join(rootA, '只在B.txt'))).rejects.toThrow();
    expect(await fs.readFile(fileA, 'utf8')).toBe('v4-from-A');
  });

  it('收到覆盖更新后记录两边 UTC 时间、SHA-256 与判定结果', async () => {
    const a = await createService('log-a', await getFreePort());
    const b = await createService('log-b', await getFreePort());
    await pairServices(a, b);
    const rootA = path.join(runRoot, 'log-root-a');
    const parentB = path.join(runRoot, 'log-parent-b');
    await fs.mkdir(rootA, { recursive: true });
    await fs.mkdir(parentB, { recursive: true });
    const oldTime = new Date(Date.now() - 3_600_000);
    const fileA = path.join(rootA, '判定.txt');
    await fs.writeFile(fileA, 'v1-content');
    await fs.utimes(fileA, oldTime, oldTime);
    const { taskId, targetPath } = await shareAndAccept(a, b, '判定日志', rootA, parentB);
    const fileB = path.join(targetPath, '判定.txt');
    expect(await fs.readFile(fileB, 'utf8')).toBe('v1-content');
    const newTime = new Date(Date.now() - 60_000);
    await fs.writeFile(fileB, 'v2-content');
    await fs.utimes(fileB, newTime, newTime);
    await waitForText(fileA, 'v2-content');
    const logPath = path.join(runRoot, 'data-log-a', 'logs', 'sync-decisions.jsonl');
    const entry = await waitFor(async () => {
      try {
        const text = await fs.readFile(logPath, 'utf8');
        const lines = text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
        return lines.find((line) => line.relativePath === '判定.txt') ?? null;
      } catch {
        return null;
      }
    }, 20_000, 'sync decision log entry');
    const oldHash = crypto.createHash('sha256').update('v1-content').digest('hex');
    const newHash = crypto.createHash('sha256').update('v2-content').digest('hex');
    expect(entry).toMatchObject({
      taskId,
      relativePath: '判定.txt',
      direction: 'in',
      oldHash,
      newHash,
      hashEqual: false,
      hashFirst: true,
      thresholdMs: 2000,
      decision: 'newer-wins',
      conflictFile: null,
    });
    expect(entry.oldMtimeUtc).toBe(oldTime.toISOString());
    expect(entry.newMtimeUtc).toBe(newTime.toISOString());
    expect(typeof entry.lastSyncedAtUtc).toBe('string');
    expect(entry.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const statA = await fs.stat(fileA);
    expect(Math.abs(statA.mtimeMs - newTime.getTime())).toBeLessThan(2000);
  });

  it('Tailscale 未连接时只监听本机回环地址、拒绝生成主机识别码并显示等待联网', async () => {
    const offline = await createService('offline-a', 22318, { loopbackTest: false, networkIp: null });
    const dashboard = await offline.getDashboard();
    expect(dashboard.engine.running).toBe(true);
    expect(dashboard.engine.mode).toBe('loopback');
    expect(dashboard.device.ready).toBe(false);
    expect(dashboard.device.statusLabel).toBe('等待 Tailscale');
    expect(dashboard.tailscale.available).toBe(false);
    expect(dashboard.pairing.serverReady).toBe(false);
    expect(dashboard.pairing.hostCode).toBeNull();
    expect(dashboard.pairing.statusLabel).toBe('尚未配对');
    const generated = await offline.generateHostCode();
    expect(generated.ok).toBe(false);
    expect(generated.dashboard.pairing.hostCode).toBeNull();
    expect(generated.dashboard.pairing.serverReady).toBe(false);
    expect(generated.dashboard.pairing.phase).toBe('error');
    expect(generated.dashboard.pairing.report?.code).toBe('PAIR_HOST_NOT_READY');
    expect(generated.dashboard.pairing.report?.summary).toContain('Tailscale');
    expect((await offline.getDashboard()).device.syncPort).toBe(22000);
    expect((await offline.getDashboard()).device.tailscaleIp).toBeNull();
    const originalBind = offline.getRuntimeInfo();
    const refreshed = await Promise.all([offline.generateHostCode(), offline.generateHostCode()]);
    expect(refreshed.every(entry => !entry.ok && !entry.dashboard.pairing.hostCode && !entry.dashboard.pairing.serverReady)).toBe(true);
    expect(offline.getRuntimeInfo()).toEqual(originalBind);
    const xml = await fs.readFile(path.join(runRoot, 'data-offline-a', 'engine', 'config.xml'), 'utf8');
    expect(xml).not.toContain('tcp4://0.0.0.0');
    expect(xml).toMatch(/<listenAddress>tcp4:\/\/127\.0\.0\.1:\d+<\/listenAddress>/);
    const root = path.join(runRoot, 'offline-root');
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, 'local.txt'), 'local only');
    await offline.addFolder({ path: root, label: '仅本机', peerIds: [], acknowledgeWarnings: true });
    const withTask = await waitFor(async () => {
      const d = await offline.getDashboard();
      return d.tasks[0]?.status === 'waiting_network' ? d : null;
    }, 10_000, 'waiting network task status');
    expect(withTask.tasks[0].statusLabel).toBe('等待联网');
  });
});

describe('状态存储与迁移', () => {
  it('从旧版/缺省状态迁移并保留历史记录，不丢任务与设备', async () => {
    const migrated = migrateState({
      schemaVersion: 0,
      prefs: { deviceName: '我的 Windows', autoStart: true },
      peers: [{ deviceId: 'AAAAAAA-BBBBBBB-CCCCCCC-DDDDDDD-EEEEEEE-FFFFFFF-GGGGGGG-HHHHHHH', name: 'Mac', tailscaleIp: '100.64.1.2', syncPort: 22000, pairedAt: '2026-01-01T00:00:00.000Z' }],
      tasks: [{ id: 'demo-1', label: '演示资料', localPath: 'D:\\Sync\\Demo', archivePath: 'D:\\Sync\\Demo.cloudsync-versions', createdAt: '2026-01-01T00:00:00.000Z', sharedWith: ['peer'], everSynced: true, lastSyncedAt: '2026-01-02T00:00:00.000Z' }],
    }, 'fallback');
    expect(migrated.schemaVersion).toBe(1);
    expect(migrated.prefs.deviceName).toBe('我的 Windows');
    expect(migrated.prefs.autoStart).toBe(true);
    expect(migrated.prefs.notifications).toBe(true);
    expect(migrated.prefs.versioningDays).toBe(30);
    expect(migrated.prefs.syncIntervalMinutes).toBe(5);
    expect(migrated.prefs.hashFirst).toBe(true);
    expect(migrated.prefs.conflictThresholdSeconds).toBe(2);
    expect(migrated.prefs.ntpCheckEnabled).toBe(true);
    expect(migrated.tasks[0].label).toBe('演示资料');
    expect(migrated.tasks[0].everSynced).toBe(true);
    expect(migrated.tasks[0].lastSyncedAt).toBe('2026-01-02T00:00:00.000Z');
    expect(migrated.tasks[0].syncMode).toBe('latest');
    const preservedPrefs = migrateState({
      schemaVersion: 1,
      prefs: { deviceName: 'A', hashFirst: false, conflictThresholdSeconds: 8, ntpCheckEnabled: false },
      tasks: [{ id: 't', localPath: 'D:\\t', archivePath: 'D:\\t.cloudsync-versions', syncMode: 'receive' }],
    }, 'x');
    expect(preservedPrefs.prefs.hashFirst).toBe(false);
    expect(preservedPrefs.prefs.conflictThresholdSeconds).toBe(8);
    expect(preservedPrefs.prefs.ntpCheckEnabled).toBe(false);
    expect(preservedPrefs.tasks[0].syncMode).toBe('receive');
    const invalidPrefs = migrateState({ schemaVersion: 1, prefs: { conflictThresholdSeconds: 999 }, tasks: [{ id: 't', localPath: 'D:\\t', archivePath: 'D:\\t.cloudsync-versions', syncMode: 'bad' }] }, 'x');
    expect(invalidPrefs.prefs.conflictThresholdSeconds).toBe(2);
    expect(invalidPrefs.tasks[0].syncMode).toBe('latest');
    expect(migrated.peers[0].name).toBe('Mac');
    expect(migrated.pairing.lastReport).toBeNull();
    expect(migrated.versionHistory).toEqual([]);
    const withHistory = migrateState({ schemaVersion: 1, versionHistory: [{ version: '1.3.0', firstSeenAt: '2026-12-20T08:00:00.000Z' }, { bad: true }] }, 'x');
    expect(withHistory.versionHistory).toEqual([{ version: '1.3.0', firstSeenAt: '2026-12-20T08:00:00.000Z' }]);
    expect(() => migrateState({ schemaVersion: 99 }, 'x')).toThrow(/更新版本/);
  });

  it('原子保存、备份恢复与活动日志跨实例保留', async () => {
    const dataDir = path.join(runRoot, 'store-unit');
    const store = new StateStore(dataDir, '测试机');
    const loaded = await store.load();
    expect(loaded.state.prefs.deviceName).toBe('测试机');
    await store.mutate((s) => { s.prefs.deviceName = '改名后'; s.ignoredOffers.push({ folderId: 'f1', senderId: 'd1', label: '资料', ignoredAt: '2026-01-01T00:00:00.000Z' }); });
    await store.mutate((s) => { s.prefs.versioningDays = 45; });
    // Corrupt the primary state file; backup written before the last save must restore the previous complete record.
    const statePath = path.join(dataDir, 'state.json');
    await fs.writeFile(statePath, '{ broken json');
    const recovered = new StateStore(dataDir, '测试机');
    const result = await recovered.load();
    expect(result.recoveredFromBackup).toBe(true);
    expect(result.state.prefs.deviceName).toBe('改名后');
    expect(result.state.prefs.versioningDays).toBe(30);
    expect(result.state.ignoredOffers[0].folderId).toBe('f1');
    const backupAfter = await fs.readFile(path.join(dataDir, 'state.backup.json'), 'utf8');
    expect(JSON.parse(backupAfter).prefs.deviceName).toBe('改名后');

    const log = new ActivityLog(dataDir);
    await log.load();
    await log.append({ kind: 'task', direction: 'out', result: 'success', message: '记录一', taskId: 't1', taskLabel: '演示资料' });
    await log.append({ kind: 'update', direction: 'in', result: 'success', message: '记录二', taskId: 't1', taskLabel: '演示资料' });
    await log.flush();
    const log2 = new ActivityLog(dataDir);
    await log2.load();
    const entries = log2.query({ taskId: 't1', direction: 'in' });
    expect(entries.length).toBe(1);
    expect(entries[0].message).toBe('记录二');
    expect(log2.query({ limit: 10 }).length).toBe(2);
  });
});

describe('主机识别码协议（v2）', () => {
  it('生成、解析、容错与校验失败', () => {
    const token = Buffer.from('0011223344556677', 'hex');
    const code = encodeHostCode({ hostIp: '100.64.12.34', pairingPort: 22001, token });
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){6}$/);
    expect(parseHostCode(code)).toMatchObject({
      hostIp: '100.64.12.34',
      pairingPort: 22001,
      tokenHex: '0011223344556677',
    });
    // Lowercase, spaces, missing hyphens and O/0, I/L/1 confusions are normalized.
    const messy = ` ${code.toLowerCase().replace(/-/g, ' ')} `;
    expect(parseHostCode(messy).hostIp).toBe('100.64.12.34');
    // Flipping one character invalidates the checksum.
    const chars = code.replace(/-/g, '').split('');
    chars[10] = chars[10] === '0' ? '1' : '0';
    const tampered = chars.join('').replace(/(.{4})/g, '$1-').replace(/-$/, '');
    expect(() => parseHostCode(tampered)).toThrow(/识别码|校验|版本/);
    // Legacy two-way codes and non-Tailscale addresses are rejected with specific messages.
    expect(() => parseHostCode('CLOUDSYNC-PAIR-1.abc')).toThrow(/1\.1\.0/);
    const nonTailscale = encodeHostCode({ hostIp: '192.168.1.9', pairingPort: 22001, token });
    expect(() => parseHostCode(nonTailscale)).toThrow(/Tailscale/);
    const loop = encodeHostCode({ hostIp: '127.0.0.1', pairingPort: 22001, token });
    expect(() => parseHostCode(loop)).toThrow(/Tailscale/);
    expect(parseHostCode(loop, true).hostIp).toBe('127.0.0.1');
    expect(() => parseHostCode(code.slice(0, -1))).toThrow(/长度/);
  });
});
