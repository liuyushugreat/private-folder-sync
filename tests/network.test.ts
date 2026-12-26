import { describe, expect, it } from 'vitest';
import type { NetworkInterfaceInfo } from 'node:os';
import { TailscaleCliNetwork } from '../src/main/core/network';

const ip = '100.91.12.34';
const entry = (address: string) => ({ address, internal: false, family: address.includes(':') ? 'IPv6' : 'IPv4' } as NetworkInterfaceInfo);
const iface = () => ({ utun5: [entry(ip)] });
const dual = () => ({ utun5: [entry(ip), entry('fd7a:115c:a1e0::10')] });
const absent = async () => { throw Object.assign(new Error('not installed'), { code: 'ENOENT' }); };

describe('macOS Tailscale 检测', () => {
  it('从图形界面启动时强制 CLI 模式，跳过无效路径，读取本机而非对端地址', async () => {
    const calls: string[] = [];
    const net = new TailscaleCliNetwork('darwin', async (file, args, env) => {
      calls.push(file);
      if (!file.startsWith('/Applications/') || env.TAILSCALE_BE_CLI !== '1' || args[0] !== 'status') return '';
      return JSON.stringify({ BackendState: 'Running', Self: { TailscaleIPs: ['::1', ip] }, Peer: { p: { TailscaleIPs: ['100.70.0.3'] } } });
    }, iface);
    expect(await net.getIp()).toBe(ip);
    expect(calls.length).toBeGreaterThan(1);
    calls.length = 0;
    expect(await net.getIp()).toBe(ip);
    expect(calls).toEqual(['/Applications/Tailscale.app/Contents/MacOS/Tailscale']);
  });

  it('未找到命令后恢复，缓存路径失效后改走其他客户端', async () => {
    let active = '';
    const net = new TailscaleCliNetwork('darwin', async (file, args) => {
      if (file !== active) return absent();
      if (args[0] === 'status') throw new Error('unknown flag');
      return `warning\n${ip}\n`;
    }, iface);
    expect(await net.getIp()).toBeNull();
    active = '/opt/homebrew/bin/tailscale';
    expect(await net.getIp()).toBe(ip);
    active = '/usr/local/bin/tailscale';
    expect(await net.getIp()).toBe(ip);
  });

  it('无 CLI 时仅使用唯一且具有 Tailscale IPv6 特征的同一隧道', async () => {
    expect(await new TailscaleCliNetwork('darwin', absent, dual).getIp()).toBe(ip);
    expect(await new TailscaleCliNetwork('darwin', absent, iface).getIp()).toBeNull();
    expect(await new TailscaleCliNetwork('darwin', absent, () => ({ en0: dual().utun5 })).getIp()).toBeNull();
    expect(await new TailscaleCliNetwork('darwin', absent, () => ({ ...dual(), utun9: [entry('100.70.0.1'), entry('fd7a:115c:a1e0::11')] })).getIp()).toBeNull();
  });

  it('明确已断开时不使用残留接口或旧地址', async () => {
    const net = new TailscaleCliNetwork('darwin', async () => JSON.stringify({ BackendState: 'Stopped', TailscaleIPs: [ip] }), dual);
    expect(await net.getIp()).toBeNull();
  });

  it('拒绝局域网、回环、畸形地址和未在本机隧道出现的地址', async () => {
    for (const value of ['192.168.1.5', '127.0.0.1', '100.70..5', '100.90.0.1']) {
      const net = new TailscaleCliNetwork('darwin', async () => value, () => ({ ...iface(), en0: [entry(value)] }));
      expect(await net.getIp()).toBeNull();
    }
  });
});
