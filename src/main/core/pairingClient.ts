import http from 'node:http';
import type { PairDeviceInfo } from '../../shared/types';

export interface HostRedeemResponse {
  status: number;
  body: unknown;
  raw: string;
}

export interface RedeemWithHostInput {
  hostIp: string;
  port: number;
  tokenHex: string;
  requester: PairDeviceInfo;
  localAddress?: string;
  timeoutMs?: number;
}

/**
 * Sends a pairing request from this (guest) computer to the host's Tailscale
 * pairing endpoint. Plain HTTP is only used inside the Tailscale WireGuard
 * tunnel; no data leaves the tailnet.
 */
export function redeemWithHost(input: RedeemWithHostInput): Promise<HostRedeemResponse> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      protocol: 'cloudsync-pair-v2',
      token: input.tokenHex,
      requester: input.requester,
    });
    const req = http.request({
      host: input.hostIp,
      port: input.port,
      path: '/pair/v2/redeem',
      method: 'POST',
      family: 4,
      localAddress: input.localAddress,
      timeout: input.timeoutMs ?? 8000,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(payload),
        Connection: 'close',
        'User-Agent': 'CloudSync-Pair/2',
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= 65_536) chunks.push(chunk);
      });
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let body: unknown = null;
        try { body = raw ? JSON.parse(raw) : null; } catch { /* keep raw for diagnostics */ }
        resolve({ status: res.statusCode ?? 0, body, raw });
      });
    });
    req.on('timeout', () => {
      const error = new Error(`connect timeout after ${input.timeoutMs ?? 8000}ms`) as NodeJS.ErrnoException;
      error.code = 'ETIMEDOUT';
      req.destroy(error);
    });
    req.on('error', reject);
    req.end(payload);
  });
}
