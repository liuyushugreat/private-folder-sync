import {
  SyncthingApiError,
  type StCompletion,
  type StConfig,
  type StConnections,
  type StDbStatus,
  type StDeviceConfig,
  type StEvent,
  type StFolderConfig,
  type StFolderError,
  type StPendingFolder,
  type StSystemStatus,
  type StVersionEntry,
  type StVersionInfo,
} from './syncthingTypes';

export { SyncthingApiError } from './syncthingTypes';

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  timeoutMs?: number;
}

export class SyncthingClient {
  readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(baseUrl: string, apiKey: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
  }

  async request<T>(method: string, pathname: string, options: RequestOptions = {}): Promise<T> {
    const url = new URL(`${this.baseUrl}${pathname}`);
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
    try {
      const headers: Record<string, string> = { 'X-API-Key': this.apiKey, Accept: 'application/json' };
      let body: string | undefined;
      if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(options.body);
      }
      const response = await fetch(url, { method, headers, body, signal: controller.signal });
      const text = await response.text();
      if (!response.ok) throw new SyncthingApiError(response.status, text || response.statusText);
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        return text as T;
      }
    } catch (error) {
      if (error instanceof SyncthingApiError) throw error;
      if ((error as Error).name === 'AbortError') throw new Error('同步引擎本机接口响应超时');
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  getSystemStatus(): Promise<StSystemStatus> {
    return this.request('GET', '/rest/system/status');
  }

  getVersion(): Promise<StVersionInfo> {
    return this.request('GET', '/rest/system/version');
  }

  getConfig(): Promise<StConfig> {
    return this.request('GET', '/rest/config');
  }

  getFolderDefaults(): Promise<StFolderConfig> {
    return this.request('GET', '/rest/config/defaults/folder');
  }

  getDeviceDefaults(): Promise<StDeviceConfig> {
    return this.request('GET', '/rest/config/defaults/device');
  }

  async getFolder(id: string): Promise<StFolderConfig> {
    return this.request('GET', `/rest/config/folders/${encodeURIComponent(id)}`);
  }

  async postFolder(folder: StFolderConfig): Promise<void> {
    await this.request('POST', '/rest/config/folders', { body: folder });
  }

  async putFolder(id: string, folder: StFolderConfig): Promise<void> {
    await this.request('PUT', `/rest/config/folders/${encodeURIComponent(id)}`, { body: folder });
  }

  async deleteFolder(id: string): Promise<void> {
    await this.request('DELETE', `/rest/config/folders/${encodeURIComponent(id)}`, { query: { force: true } });
  }

  async getDevice(id: string): Promise<StDeviceConfig> {
    return this.request('GET', `/rest/config/devices/${encodeURIComponent(id)}`);
  }

  async postDevice(device: StDeviceConfig): Promise<void> {
    await this.request('POST', '/rest/config/devices', { body: device });
  }

  async putDevice(id: string, device: StDeviceConfig): Promise<void> {
    await this.request('PUT', `/rest/config/devices/${encodeURIComponent(id)}`, { body: device });
  }

  async deleteDevice(id: string): Promise<void> {
    await this.request('DELETE', `/rest/config/devices/${encodeURIComponent(id)}`, { query: { force: true } });
  }

  getConnections(): Promise<StConnections> {
    return this.request('GET', '/rest/system/connections');
  }

  getDbStatus(folder: string): Promise<StDbStatus> {
    return this.request('GET', '/rest/db/status', { query: { folder } });
  }

  getCompletion(folder: string, device?: string): Promise<StCompletion> {
    return this.request('GET', '/rest/db/completion', { query: { folder, device } });
  }

  getFolderErrors(folder: string): Promise<StFolderError> {
    return this.request('GET', '/rest/folder/errors', { query: { folder } });
  }

  getPendingFolders(): Promise<Record<string, StPendingFolder>> {
    return this.request('GET', '/rest/cluster/pending/folders');
  }

  async deletePendingFolder(folder: string, device?: string): Promise<void> {
    await this.request('DELETE', '/rest/cluster/pending/folders', { query: { folder, device } });
  }

  async scanFolder(folder: string, sub?: string): Promise<void> {
    const query: Record<string, string> = { folder };
    if (sub) query.sub = sub;
    await this.request('POST', '/rest/db/scan', { query });
  }

  async getVersions(folder: string): Promise<Record<string, StVersionEntry[]>> {
    return this.request('GET', '/rest/folder/versions', { query: { folder } });
  }

  async restoreVersions(folder: string, selection: Record<string, string>): Promise<Record<string, string>> {
    return this.request('POST', '/rest/folder/versions', { query: { folder }, body: selection, timeoutMs: 30_000 });
  }

  getEvents(since: number, limit = 100, timeoutSeconds = 0): Promise<StEvent[]> {
    return this.request('GET', '/rest/events', {
      query: { since, limit, timeout: timeoutSeconds },
      timeoutMs: Math.max(15_000, timeoutSeconds * 1000 + 8_000),
    });
  }

  async shutdown(): Promise<void> {
    await this.request('POST', '/rest/system/shutdown', { timeoutMs: 5000 });
  }
}
