import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isPrivateTailscaleIpv4 } from './pathSafety';

const execFileAsync = promisify(execFile);

export interface NetworkState {
  available: boolean;
  ip: string | null;
  message: string;
}

export interface NetworkProvider {
  getIp(): Promise<string | null>;
  describe(): Promise<NetworkState>;
}

export class StaticNetwork implements NetworkProvider {
  constructor(public ip: string | null, public message = ip ? 'Tailscale 已连接' : 'Tailscale 未连接') {}
  async getIp(): Promise<string | null> {
    return this.ip && isPrivateTailscaleIpv4(this.ip) ? this.ip : null;
  }
  async describe(): Promise<NetworkState> {
    const ip = await this.getIp();
    return { available: !!ip, ip, message: this.message };
  }
}

function tailscaleCandidates(platform: NodeJS.Platform): string[] {
  const candidates: string[] = [];
  if (process.env.CLOUDSYNC_TAILSCALE_CLI) candidates.push(process.env.CLOUDSYNC_TAILSCALE_CLI);
  if (platform === 'win32') {
    candidates.push('C:\\Program Files\\Tailscale\\tailscale.exe', 'C:\\Program Files (x86)\\Tailscale\\tailscale.exe');
  } else if (platform === 'darwin') {
    candidates.push('/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale',
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      path.join(os.homedir(), 'Applications/Tailscale.app/Contents/MacOS/Tailscale'));
  }
  return [...candidates, 'tailscale'];
}

type Interfaces = ReturnType<typeof os.networkInterfaces>;
type RunCli = (binary: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
const runCli: RunCli = async (binary, args, env) => {
  const { stdout } = await execFileAsync(binary, args, {
    env, timeout: 2500, windowsHide: true, maxBuffer: 512 * 1024, encoding: 'utf8',
  });
  return stdout;
};

// A CGNAT IPv4 address alone is not evidence of Tailscale. For the CLI-less
// macOS fallback require the Tailscale IPv6 prefix on the very same tunnel.
function macTunnelIp(interfaces: Interfaces): string | null {
  const candidates = new Set<string>();
  for (const [name, entries] of Object.entries(interfaces)) {
    if (!/^(utun\d+|tailscale\d+)$/.test(name) || !entries) continue;
    if (!entries.some(e => !e.internal && e.family === 'IPv6' && /^fd7a:115c:a1e0:/i.test(e.address))) continue;
    for (const e of entries) {
      if (!e.internal && e.family === 'IPv4' && isPrivateTailscaleIpv4(e.address)) candidates.add(e.address);
    }
  }
  return candidates.size === 1 ? [...candidates][0] : null;
}

const connected = (ip: string): NetworkState => ({ available: true, ip, message: 'Tailscale 已连接，同步只使用该 Tailscale 地址。' });
const offline = (message: string): NetworkState => ({ available: false, ip: null, message });

export class TailscaleCliNetwork implements NetworkProvider {
  private preferred: string | undefined;
  constructor(private readonly platform = process.platform, private readonly run: RunCli = runCli,
    private readonly interfaces: () => Interfaces = os.networkInterfaces) {}

  async describe(): Promise<NetworkState> {
    const mac = this.platform === 'darwin';
    // The macOS app is both a GUI and a CLI. Without this flag it can launch
    // the GUI instead of writing to stdout when invoked from Finder/Electron.
    const env = mac ? { ...process.env, TAILSCALE_BE_CLI: '1' } : process.env;
    const paths = new Set(tailscaleCandidates(this.platform));
    const candidates = this.preferred ? [this.preferred, ...paths] : [...paths];
    this.preferred = undefined;
    let found = false;
    let stopped = false;
    const local = mac ? this.interfaces() : {};
    const isLocal = (ip: string) => !mac || Object.entries(local).some(([name, list]) =>
      /^(utun\d+|tailscale\d+)$/.test(name) && list?.some(e => !e.internal && e.family === 'IPv4' && e.address === ip));
    for (const binary of new Set(candidates)) {
      try {
        let ip: string | undefined;
        if (mac) {
          try {
            const text = await this.run(binary, ['status', '--json', '--peers=false'], env);
            found = true;
            const status = JSON.parse(text);
            if (status.BackendState && status.BackendState !== 'Running') {
              stopped = true;
              continue;
            }
            const addresses = status.Self?.TailscaleIPs ?? status.TailscaleIPs;
            if (Array.isArray(addresses)) ip = addresses.find(v => typeof v === 'string' && isPrivateTailscaleIpv4(v) && isLocal(v));
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
            // Older clients may not implement the JSON options.
          }
        }
        if (!ip) {
          const text = await this.run(binary, ['ip', '-4'], env);
          found = true;
          ip = text.split(/\r?\n/).map(s => s.trim()).find(v => isPrivateTailscaleIpv4(v) && isLocal(v));
        }
        if (ip) {
          this.preferred = binary;
          return connected(ip);
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') found = true;
      }
    }
    if (stopped) return offline('Tailscale 当前未连接。请在 Tailscale 中连接后重新检测。');
    if (mac) {
      const ip = macTunnelIp(local);
      if (ip) return connected(ip);
      return offline(found ? '未能确认本机 Tailscale 隧道地址。请检查 Tailscale 是否已连接，再点「重新检测」。'
        : '未找到可用的 Tailscale 命令行。请在 Tailscale 设置中启用命令行工具，再点「重新检测」。');
    }
    return offline(found ? '未获取到 Tailscale 地址，请检查是否已登录并连接。' : '未找到 Tailscale，请确认已安装并登录。');
  }

  async getIp(): Promise<string | null> { return (await this.describe()).ip; }
}
