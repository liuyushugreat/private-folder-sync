import fs from 'node:fs/promises';
import path from 'node:path';

export interface TempCleanupResult {
  count: number;
  bytes: number;
}

const SKIP_DIRS = new Set(['.stfolder', '.stversions', '.cloudsync-versions']);

/**
 * Syncthing writes in-progress downloads to hidden temporary files next to the target
 * (".syncthing.<name>.tmp", older builds use "~syncthing~<name>.tmp"). While a folder is
 * still syncing those files are needed for block-level resume, so callers must only clean
 * them once the task is fully synced and idle. Fresh files are skipped as an extra guard.
 */
export function isSyncthingTempName(name: string): boolean {
  if (!name.endsWith('.tmp')) return false;
  return name.startsWith('.syncthing.') || name.startsWith('~syncthing~');
}

export async function cleanupSyncthingTempFiles(
  root: string,
  options: { minAgeMs?: number; now?: number } = {},
): Promise<TempCleanupResult> {
  const minAgeMs = options.minAgeMs ?? 10_000;
  const now = options.now ?? Date.now();
  let count = 0;
  let bytes = 0;

  const walk = async (dir: string): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(full);
        continue;
      }
      if (!entry.isFile() || !isSyncthingTempName(entry.name)) continue;
      try {
        const stat = await fs.lstat(full);
        if (!stat.isFile() || now - stat.mtimeMs < minAgeMs) continue;
        await fs.unlink(full);
        count += 1;
        bytes += stat.size;
      } catch {
        // Syncthing may rename or remove the temp file concurrently.
      }
    }
  };

  await walk(root);
  return { count, bytes };
}
