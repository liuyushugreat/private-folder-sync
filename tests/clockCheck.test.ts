import { describe, expect, it } from 'vitest';
import {
  CLOCK_NOTICE_MS,
  CLOCK_WARNING_MS,
  checkClockDrift,
  classifyClockOffset,
  formatClockOffset,
  parseNtpTransmitTime,
} from '../src/main/core/clockCheck';

const NTP_EPOCH_OFFSET_MS = 2_208_988_800_000;

function buildNtpReply(epochMs: number, mode = 4): Buffer {
  const packet = Buffer.alloc(48);
  packet[0] = mode;
  const seconds = Math.floor((epochMs + NTP_EPOCH_OFFSET_MS) / 1000);
  const fraction = Math.round(((epochMs + NTP_EPOCH_OFFSET_MS) / 1000 - seconds) * 0x1_0000_0000);
  packet.writeUInt32BE(seconds, 40);
  packet.writeUInt32BE(fraction >>> 0, 44);
  return packet;
}

describe('时钟偏差检查（NTP 仅告警）', () => {
  it('解析 SNTP 响应中的 UTC 发送时间', () => {
    const epochMs = Date.UTC(2026, 11, 26, 5, 0, 0, 250);
    const parsed = parseNtpTransmitTime(buildNtpReply(epochMs));
    expect(parsed).not.toBeNull();
    expect(Math.abs(parsed! - epochMs)).toBeLessThanOrEqual(1);
    expect(parseNtpTransmitTime(Buffer.alloc(48))).toBeNull();
    expect(parseNtpTransmitTime(Buffer.alloc(20))).toBeNull();
    expect(parseNtpTransmitTime(buildNtpReply(epochMs, 3))).toBeNull();
  });

  it('按 30 秒与 5 分钟阈值分级', () => {
    expect(classifyClockOffset(0)).toBe('ok');
    expect(classifyClockOffset(CLOCK_NOTICE_MS)).toBe('ok');
    expect(classifyClockOffset(CLOCK_NOTICE_MS + 1)).toBe('notice');
    expect(classifyClockOffset(-CLOCK_NOTICE_MS - 1)).toBe('notice');
    expect(classifyClockOffset(CLOCK_WARNING_MS - 1)).toBe('notice');
    expect(classifyClockOffset(CLOCK_WARNING_MS)).toBe('warning');
    expect(classifyClockOffset(-CLOCK_WARNING_MS - 1)).toBe('warning');
    expect(formatClockOffset(250)).toBe('+250 毫秒');
    expect(formatClockOffset(-12_300)).toBe('−12.3 秒');
    expect(formatClockOffset(150_000)).toBe('+2 分 30 秒');
  });

  it('只返回告警结论，不更改任何时间设置', async () => {
    const ok = await checkClockDrift({
      servers: ['fake-a'],
      query: async (host) => ({ server: host, offsetMs: 45, delayMs: 12 }),
    });
    expect(ok.state).toBe('ok');
    expect(ok.offsetMs).toBe(45);
    expect(ok.server).toBe('fake-a');
    expect(ok.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const notice = await checkClockDrift({
      servers: ['fake-a'],
      query: async (host) => ({ server: host, offsetMs: -120_000, delayMs: 15 }),
    });
    expect(notice.state).toBe('notice');
    expect(notice.message).toContain('建议校准');
    expect(notice.message).toContain('不会修改系统时钟');

    const warning = await checkClockDrift({
      servers: ['fake-a'],
      query: async (host) => ({ server: host, offsetMs: 600_000, delayMs: 20 }),
    });
    expect(warning.state).toBe('warning');
    expect(warning.message).toContain('请手动校准系统时间');
    expect(warning.message).toContain('不会修改系统时钟或文件修改时间');
  });

  it('主服务器失败时尝试备用服务器，全部失败时只报告无法检测', async () => {
    const tried: string[] = [];
    const fallback = await checkClockDrift({
      servers: ['ntp.aliyun.com', 'pool.ntp.org'],
      query: async (host) => {
        tried.push(host);
        if (host === 'ntp.aliyun.com') throw new Error('超时');
        return { server: host, offsetMs: 100, delayMs: 30 };
      },
    });
    expect(tried).toEqual(['ntp.aliyun.com', 'pool.ntp.org']);
    expect(fallback.state).toBe('ok');
    expect(fallback.server).toBe('pool.ntp.org');

    const failed = await checkClockDrift({
      servers: ['a.test', 'b.test'],
      query: async () => { throw new Error('网络不可达'); },
    });
    expect(failed.state).toBe('unknown');
    expect(failed.offsetMs).toBeNull();
    expect(failed.message).toContain('a.test');
    expect(failed.message).toContain('不会修改系统时钟');
  });
});
