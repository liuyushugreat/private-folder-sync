import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ActivityDirection, ActivityEntry, ActivityQuery, ActivityResult } from '../../shared/types';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 2000;

export class ActivityLog {
  readonly filePath: string;
  private readonly rotatedPath: string;
  private entries: ActivityEntry[] = [];
  private appendChain: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<() => void>();

  constructor(dataDir: string) {
    const dir = path.join(dataDir, 'logs');
    this.filePath = path.join(dir, 'activity.jsonl');
    this.rotatedPath = path.join(dir, 'activity.1.jsonl');
    this.ensureDir = fs.mkdir(dir, { recursive: true }).then(() => undefined);
  }

  private readonly ensureDir: Promise<void>;

  async load(): Promise<void> {
    await this.ensureDir;
    const loaded: ActivityEntry[] = [];
    for (const file of [this.rotatedPath, this.filePath]) {
      try {
        const text = await fs.readFile(file, 'utf8');
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const entry = JSON.parse(line) as ActivityEntry;
            if (entry && typeof entry.at === 'string' && typeof entry.message === 'string') loaded.push(entry);
          } catch {
            // Ignore a torn last line after an abrupt power loss.
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    this.entries = loaded.slice(-MAX_ENTRIES);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* UI refresh failures must not break logging */ }
    }
  }

  async append(input: {
    taskId?: string | null;
    taskLabel?: string | null;
    kind: string;
    direction: ActivityDirection;
    result: ActivityResult;
    message: string;
  }): Promise<ActivityEntry> {
    const entry: ActivityEntry = {
      id: crypto.randomUUID(),
      at: new Date().toISOString(),
      taskId: input.taskId ?? null,
      taskLabel: input.taskLabel ?? null,
      kind: input.kind,
      direction: input.direction,
      result: input.result,
      message: input.message,
    };
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) this.entries = this.entries.slice(-MAX_ENTRIES);
    const line = `${JSON.stringify(entry)}\n`;
    this.appendChain = this.appendChain.then(async () => {
      await this.ensureDir;
      try {
        const stat = await fs.stat(this.filePath);
        if (stat.size + Buffer.byteLength(line) > MAX_BYTES) {
          await fs.rm(this.rotatedPath, { force: true });
          await fs.rename(this.filePath, this.rotatedPath);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      await fs.appendFile(this.filePath, line, { encoding: 'utf8', mode: 0o600 });
    });
    try { await this.appendChain; } catch { /* activity history must not break sync */ }
    this.emit();
    return entry;
  }

  async flush(): Promise<void> {
    await this.appendChain;
  }

  query(query: ActivityQuery = {}): ActivityEntry[] {
    const limit = Math.min(Math.max(query.limit ?? 200, 1), MAX_ENTRIES);
    const direction = query.direction ?? 'all';
    const result: ActivityEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0 && result.length < limit; i -= 1) {
      const entry = this.entries[i];
      if (query.taskId && entry.taskId !== query.taskId) continue;
      if (direction !== 'all' && entry.direction !== direction) continue;
      result.push(entry);
    }
    return result;
  }

  recent(limit = 12): ActivityEntry[] {
    return this.query({ limit });
  }
}
