import http from 'node:http';
import { errorMessage } from './errors';

export interface PairingRequestContext {
  token: string;
  requester: unknown;
  remoteIp: string;
  userAgent: string;
}

export interface PairingRequestResult {
  status: number;
  body: unknown;
}

export type PairingRequestHandler = (context: PairingRequestContext) => Promise<PairingRequestResult>;

const MAX_BODY_BYTES = 16 * 1024;
const FAILURE_WINDOW_MS = 60_000;
const MAX_FAILURES_PER_IP = 8;
const MAX_FAILURES_TOTAL = 40;

function normalizeRemoteIp(raw: string | undefined): string {
  if (!raw) return '';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

/**
 * Tiny HTTP server that only binds to the host's Tailscale IPv4 address.
 * It accepts the one-way pairing handshake from another computer on the same
 * tailnet; every request must present the short-lived token from the host code.
 */
export class PairingServer {
  private server: http.Server | null = null;
  private boundHost: string | null = null;
  private boundPort: number | null = null;
  private readonly failures = new Map<string, { count: number; resetAt: number }>();
  private totalFailures = { count: 0, resetAt: 0 };

  constructor(private readonly handler: PairingRequestHandler) {}

  get running(): boolean {
    return this.server !== null && this.boundPort !== null;
  }

  get host(): string | null {
    return this.boundHost;
  }

  get port(): number | null {
    return this.boundPort;
  }

  async start(host: string, preferredPort: number): Promise<{ host: string; port: number }> {
    if (this.server) {
      if (this.boundHost === host && this.boundPort !== null) return { host, port: this.boundPort };
      await this.stop();
    }
    const listen = (port: number): Promise<number> => new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => { void this.handle(req, res); });
      server.requestTimeout = 10_000;
      server.headersTimeout = 10_000;
      server.keepAliveTimeout = 5_000;
      const onError = (error: NodeJS.ErrnoException) => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        const address = server.address();
        if (!address || typeof address === 'string') {
          server.close();
          reject(new Error('配对服务未能获取监听端口'));
          return;
        }
        this.server = server;
        this.boundHost = host;
        this.boundPort = address.port;
        resolve(address.port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });

    let port: number;
    try {
      port = await listen(preferredPort);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE' && preferredPort !== 0) port = await listen(0);
      else throw error;
    }
    return { host, port };
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.boundHost = null;
    this.boundPort = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        server.closeAllConnections?.();
        done();
      }, 800);
      timer.unref?.();
      server.close(() => done());
      server.closeAllConnections?.();
    });
  }

  private failureBlocked(remoteIp: string): boolean {
    const now = Date.now();
    if (now > this.totalFailures.resetAt) this.totalFailures = { count: 0, resetAt: now + FAILURE_WINDOW_MS };
    if (this.totalFailures.count >= MAX_FAILURES_TOTAL) return true;
    const entry = this.failures.get(remoteIp);
    if (!entry) return false;
    if (now > entry.resetAt) {
      this.failures.delete(remoteIp);
      return false;
    }
    return entry.count >= MAX_FAILURES_PER_IP;
  }

  private recordFailure(remoteIp: string): void {
    const now = Date.now();
    if (now > this.totalFailures.resetAt) this.totalFailures = { count: 0, resetAt: now + FAILURE_WINDOW_MS };
    this.totalFailures.count += 1;
    const entry = this.failures.get(remoteIp);
    if (!entry || now > entry.resetAt) this.failures.set(remoteIp, { count: 1, resetAt: now + FAILURE_WINDOW_MS });
    else entry.count += 1;
    if (this.failures.size > 256) {
      for (const [ip, value] of this.failures) if (now > value.resetAt) this.failures.delete(ip);
    }
  }

  private send(res: http.ServerResponse, status: number, body: unknown): void {
    if (res.writableEnded) return;
    const text = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(text),
      'Cache-Control': 'no-store',
      Connection: 'close',
    });
    res.end(text);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.on('error', () => undefined);
    try {
      const url = (req.url ?? '').split('?')[0];
      if (req.method === 'GET' && url === '/pair/v2/ping') {
        this.send(res, 200, { ok: true, service: 'cloudsync-pair', version: 2 });
        return;
      }
      if (req.method !== 'POST' || url !== '/pair/v2/redeem') {
        this.send(res, 404, { ok: false, error: { code: 'PAIR_NOT_FOUND', message: '未知的配对接口' } });
        return;
      }
      const remoteIp = normalizeRemoteIp(req.socket.remoteAddress);
      if (this.failureBlocked(remoteIp)) {
        this.send(res, 429, { ok: false, error: { code: 'PAIR_RATE_LIMITED', message: '配对尝试次数过多，请等待 1 分钟后重试。' } });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let tooLarge = false;
      await new Promise<void>((resolve) => {
        req.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) {
            tooLarge = true;
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => resolve());
        req.on('error', () => resolve());
        req.on('aborted', () => resolve());
      });
      if (tooLarge) {
        this.recordFailure(remoteIp);
        this.send(res, 413, { ok: false, error: { code: 'PAIR_BAD_REQUEST', message: '配对请求内容过大' } });
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        this.recordFailure(remoteIp);
        this.send(res, 400, { ok: false, error: { code: 'PAIR_BAD_REQUEST', message: '配对请求不是有效的 JSON' } });
        return;
      }
      const obj = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
      if (typeof obj.token !== 'string' || !obj.requester || typeof obj.requester !== 'object') {
        this.recordFailure(remoteIp);
        this.send(res, 400, { ok: false, error: { code: 'PAIR_BAD_REQUEST', message: '配对请求缺少识别码令牌或设备信息' } });
        return;
      }
      let result: PairingRequestResult;
      try {
        result = await this.handler({
          token: obj.token,
          requester: obj.requester,
          remoteIp,
          userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 120) : '',
        });
      } catch (error) {
        result = { status: 500, body: { ok: false, error: { code: 'PAIR_HOST_ERROR', message: `主机处理配对请求失败：${errorMessage(error)}` } } };
      }
      if (result.status >= 400) this.recordFailure(remoteIp);
      this.send(res, result.status, result.body);
    } catch (error) {
      this.send(res, 500, { ok: false, error: { code: 'PAIR_HOST_ERROR', message: `配对服务内部错误：${errorMessage(error)}` } });
    }
  }
}
