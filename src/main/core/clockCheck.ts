import dgram from 'node:dgram';

export const DEFAULT_NTP_SERVERS = ['ntp.aliyun.com', 'pool.ntp.org'];
export const CLOCK_NOTICE_MS = 30_000;
export const CLOCK_WARNING_MS = 5 * 60_000;
const NTP_EPOCH_OFFSET_MS = 2_208_988_800_000;

export type ClockCheckState = 'ok' | 'notice' | 'warning' | 'unknown';

export interface NtpSample {
  server: string;
  offsetMs: number;
  delayMs: number;
}

export interface ClockCheckResult {
  state: ClockCheckState;
  offsetMs: number | null;
  server: string | null;
  delayMs: number | null;
  checkedAt: string;
  message: string;
}

export interface ClockCheckOptions {
  servers?: string[];
  timeoutMs?: number;
  query?: (host: string) => Promise<NtpSample>;
}

/** Reads the 64-bit transmit timestamp (seconds since 1900 UTC + fraction) from a 48-byte SNTP reply. */
export function parseNtpTransmitTime(packet: Buffer): number | null {
  if (packet.length < 48) return null;
  const mode = packet[0] & 0x7;
  if (mode !== 4 && mode !== 5) return null;
  const seconds = packet.readUInt32BE(40);
  const fraction = packet.readUInt32BE(44);
  if (seconds === 0 && fraction === 0) return null;
  return seconds * 1000 + Math.round((fraction / 0x1_0000_0000) * 1000) - NTP_EPOCH_OFFSET_MS;
}

export function queryNtp(host: string, timeoutMs = 3000, port = 123): Promise<NtpSample> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const startedAt = Date.now();
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* already closed */ }
      fn();
    };
    const timer = setTimeout(() => finish(() => reject(new Error(`连接 ${host} 超时`))), timeoutMs);
    socket.once('error', (error) => finish(() => reject(error)));
    socket.on('message', (message) => {
      const receivedAt = Date.now();
      const serverMs = parseNtpTransmitTime(message);
      if (serverMs === null) {
        finish(() => reject(new Error(`${host} 返回了无效的 NTP 响应`)));
        return;
      }
      finish(() => resolve({
        server: host,
        offsetMs: Math.round(serverMs - (startedAt + receivedAt) / 2),
        delayMs: receivedAt - startedAt,
      }));
    });
    const request = Buffer.alloc(48);
    request[0] = 0x1b; // LI = 0, VN = 3, Mode = 3 (client)
    socket.send(request, port, host, (error) => {
      if (error) finish(() => reject(error));
    });
  });
}

export function formatClockOffset(offsetMs: number): string {
  const sign = offsetMs < 0 ? '−' : '+';
  const abs = Math.abs(offsetMs);
  if (abs < 1000) return `${sign}${abs} 毫秒`;
  if (abs < 60_000) return `${sign}${(abs / 1000).toFixed(1)} 秒`;
  const totalSeconds = Math.round(abs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds ? `${sign}${minutes} 分 ${seconds} 秒` : `${sign}${minutes} 分钟`;
}

export function classifyClockOffset(offsetMs: number): ClockCheckState {
  const abs = Math.abs(offsetMs);
  if (abs >= CLOCK_WARNING_MS) return 'warning';
  if (abs > CLOCK_NOTICE_MS) return 'notice';
  return 'ok';
}

export function clockStateLabel(state: ClockCheckState): string {
  switch (state) {
    case 'ok': return '时钟正常';
    case 'notice': return '时钟轻微偏差';
    case 'warning': return '时钟偏差较大';
    default: return '无法检测时钟';
  }
}

export function clockResultMessage(state: ClockCheckState, offsetMs: number | null): string {
  const offset = offsetMs === null ? '' : formatClockOffset(offsetMs);
  if (state === 'ok') {
    return `本机时钟与标准时间偏差 ${offset}，处于正常范围（${CLOCK_NOTICE_MS / 1000} 秒以内）。`;
  }
  if (state === 'notice') {
    return `本机时钟与标准时间偏差 ${offset}，已超过 ${CLOCK_NOTICE_MS / 1000} 秒，建议校准系统时间；程序不会修改系统时钟或文件修改时间。`;
  }
  if (state === 'warning') {
    return `本机时钟与标准时间偏差 ${offset}（超过 ${CLOCK_WARNING_MS / 60_000} 分钟），可能导致新旧版本判断出错。程序不会修改系统时钟或文件修改时间，请手动校准系统时间后重启程序。`;
  }
  return '未能获取标准时间。';
}

/**
 * NTP is used only as a health check: it reports clock drift but never changes
 * the system clock or file modification times.
 */
export async function checkClockDrift(options: ClockCheckOptions = {}): Promise<ClockCheckResult> {
  const servers = options.servers?.length ? options.servers : DEFAULT_NTP_SERVERS;
  const query = options.query ?? ((host: string) => queryNtp(host, options.timeoutMs));
  let lastError = '';
  for (const server of servers) {
    try {
      const sample = await query(server);
      const state = classifyClockOffset(sample.offsetMs);
      const checkedAt = new Date().toISOString();
      return {
        state,
        offsetMs: sample.offsetMs,
        server: sample.server || server,
        delayMs: sample.delayMs,
        checkedAt,
        message: clockResultMessage(state, sample.offsetMs),
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  return {
    state: 'unknown',
    offsetMs: null,
    server: null,
    delayMs: null,
    checkedAt: new Date().toISOString(),
    message: `无法连接 NTP 服务器（已尝试 ${servers.join('、')}）${lastError ? `：${lastError}` : ''}。程序不会修改系统时钟或文件修改时间。`,
  };
}
