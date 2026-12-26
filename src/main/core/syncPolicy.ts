import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export type SyncDecision = 'identical' | 'newer-wins' | 'older-overwritten' | 'near-time-conflict';

export interface SyncDecisionInput {
  oldHash: string;
  newHash: string;
  oldMtimeMs: number;
  newMtimeMs: number;
  hashFirst: boolean;
  thresholdMs: number;
  lastSyncedMs: number | null;
}

export interface SyncDecisionResult {
  decision: SyncDecision;
  hashEqual: boolean;
  /** newMtimeMs - oldMtimeMs; positive means the incoming version is newer. */
  deltaMs: number;
  /** True when the old local version should be kept as a conflict copy instead of being discarded. */
  preserveOldAsConflict: boolean;
}

export interface SyncDecisionLogEntry {
  at: string;
  taskId: string;
  taskLabel: string;
  relativePath: string;
  direction: 'in';
  oldMtimeUtc: string;
  newMtimeUtc: string;
  oldHash: string;
  newHash: string;
  hashEqual: boolean;
  deltaMs: number;
  thresholdMs: number;
  hashFirst: boolean;
  lastSyncedAtUtc: string | null;
  decision: SyncDecision;
  conflictFile: string | null;
}

const MAX_DECISION_LOG_BYTES = 4 * 1024 * 1024;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveInside(root: string, relativePath: string): string | null {
  const parts = relativePath.split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.some((part) => part === '.' || part === '..' || /^[A-Za-z]:/.test(part))) return null;
  const full = path.resolve(root, ...parts);
  const rel = path.relative(path.resolve(root), full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return full;
}

export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Finds the most recent Syncthing staggered-versioning archive file for a relative
 * sync path. Archive files are named `<stem>~YYYYMMDD-HHMMSS<ext>`.
 */
export async function findLatestArchivedVersion(archiveRoot: string, relativePath: string): Promise<{ filePath: string; fileName: string } | null> {
  const base = resolveInside(archiveRoot, relativePath);
  if (!base) return null;
  const dir = path.dirname(base);
  const baseName = path.basename(base);
  const ext = path.extname(baseName);
  const stem = baseName.slice(0, baseName.length - ext.length);
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return null;
  }
  const pattern = new RegExp(`^${escapeRegExp(stem)}~(\\d{8}-\\d{6})(?:[-.]\\d+)?${escapeRegExp(ext)}$`);
  let best: { name: string; stamp: string } | null = null;
  for (const name of names) {
    const match = pattern.exec(name);
    if (!match) continue;
    if (!best || match[1] > best.stamp || (match[1] === best.stamp && name > best.name)) {
      best = { name, stamp: match[1] };
    }
  }
  if (!best) return null;
  return { filePath: path.join(dir, best.name), fileName: best.name };
}

function formatUtcStamp(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

export function buildConflictCopyName(fileName: string, stampMs: number, shortDeviceId: string): string {
  const ext = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - ext.length);
  const safeId = shortDeviceId.replace(/[^A-Za-z0-9]/g, '').slice(0, 7) || 'local';
  return `${stem}.sync-conflict-${formatUtcStamp(stampMs)}-${safeId}${ext}`;
}

/** Returns a non-existing path next to the original file for a newly created conflict copy. */
export async function nextConflictCopyPath(dir: string, fileName: string, stampMs: number, shortDeviceId: string): Promise<string> {
  const ext = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - ext.length);
  const safeId = shortDeviceId.replace(/[^A-Za-z0-9]/g, '').slice(0, 7) || 'local';
  const stamp = formatUtcStamp(stampMs);
  for (let index = 1; index <= 100; index += 1) {
    const suffix = index === 1 ? '' : `-${index}`;
    const candidate = path.join(dir, `${stem}.sync-conflict-${stamp}-${safeId}${suffix}${ext}`);
    const exists = await fs.lstat(candidate).then(() => true).catch(() => false);
    if (!exists) return candidate;
  }
  throw new Error('无法为冲突副本生成不重复的文件名');
}

/**
 * Decision rules (evaluated after an incoming overwrite, when the previous local
 * content is available in the version archive):
 *  1. Hash first: equal SHA-256 means the same content, so treat it as identical.
 *  2. If the old local version was modified after the last confirmed sync and the
 *     two UTC mtimes are within the threshold, keep the old version as conflict copy.
 *  3. Otherwise the newer UTC mtime wins; an incoming file with an older UTC mtime
 *     is still preserved as a conflict copy instead of discarding the local version.
 */
export function evaluateSyncDecision(input: SyncDecisionInput): SyncDecisionResult {
  const hashEqual = input.oldHash === input.newHash;
  const deltaMs = input.newMtimeMs - input.oldMtimeMs;
  if (input.hashFirst && hashEqual) {
    return { decision: 'identical', hashEqual, deltaMs, preserveOldAsConflict: false };
  }
  const localModifiedAfterSync = input.lastSyncedMs !== null && input.oldMtimeMs > input.lastSyncedMs;
  if (input.thresholdMs > 0 && localModifiedAfterSync && Math.abs(deltaMs) <= input.thresholdMs) {
    return { decision: 'near-time-conflict', hashEqual, deltaMs, preserveOldAsConflict: true };
  }
  if (input.newMtimeMs < input.oldMtimeMs) {
    return { decision: 'older-overwritten', hashEqual, deltaMs, preserveOldAsConflict: true };
  }
  return { decision: 'newer-wins', hashEqual, deltaMs, preserveOldAsConflict: false };
}

export async function appendSyncDecisionLog(dataDir: string, entry: SyncDecisionLogEntry): Promise<void> {
  const dir = path.join(dataDir, 'logs');
  const filePath = path.join(dir, 'sync-decisions.jsonl');
  const rotatedPath = path.join(dir, 'sync-decisions.1.jsonl');
  const line = `${JSON.stringify(entry)}\n`;
  await fs.mkdir(dir, { recursive: true });
  try {
    const stat = await fs.stat(filePath);
    if (stat.size + Buffer.byteLength(line) > MAX_DECISION_LOG_BYTES) {
      await fs.rm(rotatedPath, { force: true });
      await fs.rename(filePath, rotatedPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await fs.appendFile(filePath, line, { encoding: 'utf8', mode: 0o600 });
}
