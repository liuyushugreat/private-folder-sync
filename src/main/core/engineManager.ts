import { spawn, execFile, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { AppError, errorMessage } from './errors';
import { patchConfigXml } from './configPatcher';
import { SyncthingClient } from './syncthingClient';
import type { StConfig } from './syncthingTypes';
import { isPrivateTailscaleIpv4 } from './pathSafety';

const execFileAsync = promisify(execFile);

export interface EngineStartOptions {
  bindHost: string;
  syncPort: number;
  deviceName: string;
}

export interface EngineRuntime {
  client: SyncthingClient;
  guiPort: number;
  apiKey: string;
  myId: string;
  version: string;
  listenAddress: string;
  bindHost: string;
  syncPort: number;
}

export async function getFreePort(host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

export function engineBinaryName(): string {
  return process.platform === 'win32' ? 'syncthing.exe' : 'syncthing';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class EngineManager {
  readonly dataDir: string;
  readonly engineDir: string;
  readonly configPath: string;
  readonly binaryPath: string;
  readonly logPath: string;
  private child: ChildProcess | null = null;
  private stopping = false;
  private runtime: EngineRuntime | null = null;
  private lastExitInfo: string | null = null;
  onUnexpectedExit: ((message: string) => void) | null = null;

  constructor(options: { dataDir: string; binaryPath: string }) {
    this.dataDir = options.dataDir;
    this.engineDir = path.join(options.dataDir, 'engine');
    this.configPath = path.join(this.engineDir, 'config.xml');
    this.binaryPath = options.binaryPath;
    this.logPath = path.join(options.dataDir, 'logs', 'engine.log');
  }

  isRunning(): boolean {
    return !!this.child && !this.child.killed && this.runtime !== null;
  }

  getRuntime(): EngineRuntime | null {
    return this.runtime;
  }

  private async rotateLog(): Promise<void> {
    try {
      const stat = await fsp.stat(this.logPath);
      if (stat.size > 5 * 1024 * 1024) {
        const old = path.join(path.dirname(this.logPath), 'engine.1.log');
        await fsp.rm(old, { force: true });
        await fsp.rename(this.logPath, old);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private async readLogTail(maxChars = 1200): Promise<string> {
    try {
      const text = await fsp.readFile(this.logPath, 'utf8');
      const lines = text.split(/\r?\n/).filter((line) => /ERR|WRN|fatal|panic|error/i.test(line));
      const chosen = (lines.length ? lines : text.split(/\r?\n/)).slice(-8).join('\n');
      return chosen.slice(-maxChars);
    } catch {
      return '';
    }
  }

  private async generateConfig(): Promise<void> {
    await fsp.mkdir(this.engineDir, { recursive: true, mode: 0o700 });
    const hasIdentity = await Promise.all([
      fsp.access(path.join(this.engineDir, 'key.pem')).then(() => true).catch(() => false),
      fsp.access(path.join(this.engineDir, 'cert.pem')).then(() => true).catch(() => false),
    ]);
    if (hasIdentity.some(Boolean)) {
      throw new AppError(
        'ENGINE_CONFIG_MISSING',
        '同步引擎配置文件缺失，但本机身份密钥仍存在。为保护设备身份和同步记录，程序不会自动重建配置，请从备份恢复应用数据目录。',
      );
    }
    try {
      await execFileAsync(this.binaryPath, ['generate', '--home', this.engineDir, '--no-port-probing'], {
        timeout: 25_000,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      });
    } catch (error) {
      throw new AppError('ENGINE_GENERATE_FAILED', `无法生成同步引擎配置：${errorMessage(error)}`);
    }
    try {
      await fsp.access(this.configPath);
    } catch {
      throw new AppError('ENGINE_GENERATE_FAILED', '同步引擎未生成配置文件，请检查程序文件是否完整');
    }
  }

  private async prepareConfig(options: EngineStartOptions, guiPort: number, apiKey: string): Promise<string> {
    await fsp.mkdir(path.join(this.dataDir, 'logs'), { recursive: true, mode: 0o700 });
    await fsp.mkdir(this.engineDir, { recursive: true, mode: 0o700 });
    try {
      await fsp.access(this.configPath);
    } catch {
      await this.generateConfig();
    }
    const listenAddress = `tcp4://${options.bindHost}:${options.syncPort}`;
    const xml = await fsp.readFile(this.configPath, 'utf8');
    const patched = patchConfigXml(xml, {
      deviceName: options.deviceName,
      guiPort,
      apiKey,
      listenAddress,
    });
    const tmp = `${this.configPath}.tmp-${process.pid}`;
    await fsp.writeFile(tmp, patched, { encoding: 'utf8', mode: 0o600 });
    await fsp.rename(tmp, this.configPath);
    try { await fsp.chmod(this.configPath, 0o600); } catch { /* Windows ACLs are managed by the user profile */ }
    return listenAddress;
  }

  private validateSecurityConfig(config: StConfig, runtime: Pick<EngineRuntime, 'listenAddress' | 'guiPort' | 'myId' | 'bindHost'>): void {
    const problems: string[] = [];
    const options = config.options;
    if (!options || !Array.isArray(options.listenAddresses)) problems.push('缺少监听地址配置');
    else if (options.listenAddresses.length !== 1 || options.listenAddresses[0] !== runtime.listenAddress) {
      problems.push(`监听地址不是唯一的 ${runtime.listenAddress}`);
    }
    if (options?.globalAnnounceEnabled) problems.push('全局发现未关闭');
    if (options?.localAnnounceEnabled) problems.push('局域网发现未关闭');
    if (options?.relaysEnabled) problems.push('公共中继未关闭');
    if (options?.natEnabled) problems.push('NAT 端口映射未关闭');
    if (!config.gui?.enabled || config.gui.address !== `127.0.0.1:${runtime.guiPort}`) problems.push('管理界面未限制在本机回环地址');
    if (config.gui?.useTLS || (config.gui as unknown as { tls?: boolean })?.tls) problems.push('本机管理界面应仅通过回环 HTTP 访问');
    for (const device of config.devices ?? []) {
      if (device.deviceID === runtime.myId) continue;
      if (!Array.isArray(device.addresses) || device.addresses.length === 0 || device.addresses.some((address) => address === 'dynamic')) {
        problems.push(`远端设备 ${device.name || device.deviceID} 未使用显式 Tailscale 地址`);
      }
      if (!Array.isArray(device.allowedNetworks) || device.allowedNetworks.length === 0) {
        problems.push(`远端设备 ${device.name || device.deviceID} 未限制来源网络`);
      }
      if (device.autoAcceptFolders) problems.push(`远端设备 ${device.name || device.deviceID} 启用了自动接受目录`);
    }
    if (problems.length) {
      throw new AppError('ENGINE_SECURITY_CHECK', `同步引擎安全设置未通过检查，已停止连接：${problems.join('；')}`);
    }
    if (isPrivateTailscaleIpv4(runtime.bindHost)) {
      const listeners = config.options?.listenAddresses ?? [];
      if (listeners.some((address) => /0\.0\.0\.0|\[::\]|localhost|127\.0\.0\.1/.test(address))) {
        throw new AppError('ENGINE_SECURITY_CHECK', '检测到监听地址回退到普通网络接口，已停止同步');
      }
    }
  }

  async start(options: EngineStartOptions): Promise<EngineRuntime> {
    if (this.runtime || this.child) throw new AppError('ENGINE_ALREADY_RUNNING', '同步引擎已经在运行');
    if (!isPrivateTailscaleIpv4(options.bindHost) && options.bindHost !== '127.0.0.1') {
      throw new AppError('ENGINE_BIND_INVALID', '同步监听只允许 Tailscale IPv4 地址或本机回环地址');
    }
    if (options.bindHost === '127.0.0.1' && options.syncPort === 0) {
      throw new AppError('ENGINE_BIND_INVALID', '同步端口无效');
    }
    if (process.platform !== 'win32') {
      // Packaging on a non-POSIX filesystem can drop the executable bit; restore it best-effort.
      try { await fsp.chmod(this.binaryPath, 0o755); } catch { /* read-only volume: access check below decides */ }
    }
    try {
      await fsp.access(this.binaryPath, process.platform === 'win32' ? fs.constants.R_OK : fs.constants.R_OK | fs.constants.X_OK);
    } catch {
      throw new AppError('ENGINE_MISSING', '找不到随程序分发的同步引擎，或引擎没有执行权限，请重新安装完整程序');
    }

    const guiPort = await getFreePort('127.0.0.1');
    const apiKey = crypto.randomBytes(24).toString('base64url');
    const listenAddress = await this.prepareConfig(options, guiPort, apiKey);
    await this.rotateLog();
    const logFd = fs.openSync(this.logPath, 'a', 0o600);
    const args = [
      'serve',
      '--home', this.engineDir,
      '--no-browser',
      '--no-restart',
      '--no-upgrade',
      '--log-level=INFO',
    ];
    if (process.platform === 'win32') args.push('--no-console');
    let child: ChildProcess;
    try {
      child = spawn(this.binaryPath, args, {
        cwd: this.engineDir,
        env: { ...process.env, STNOUPGRADE: '1', STNORESTART: '1' },
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
        detached: false,
      });
    } finally {
      fs.closeSync(logFd);
    }
    this.child = child;
    this.stopping = false;
    this.lastExitInfo = null;
    let exited = false;
    let exitDescription = '';
    child.once('exit', (code, signal) => {
      exited = true;
      exitDescription = `退出码 ${code ?? '无'}，信号 ${signal ?? '无'}`;
      const wasStopping = this.stopping;
      if (this.child === child) {
        this.child = null;
        this.runtime = null;
      }
      if (!wasStopping) {
        this.lastExitInfo = `同步引擎意外退出（${exitDescription}）`;
        this.onUnexpectedExit?.(this.lastExitInfo);
      }
    });
    child.once('error', (error) => {
      exitDescription = `启动错误：${error.message}`;
    });

    const client = new SyncthingClient(`http://127.0.0.1:${guiPort}`, apiKey);
    const deadline = Date.now() + 22_000;
    let status: Awaited<ReturnType<SyncthingClient['getSystemStatus']>> | null = null;
    while (Date.now() < deadline) {
      if (exited) {
        const tail = await this.readLogTail();
        this.child = null;
        throw new AppError('ENGINE_START_FAILED', `同步引擎启动失败（${exitDescription}）。${tail ? `日志：${tail}` : '请查看应用日志。'}`);
      }
      try {
        status = await client.getSystemStatus();
        if (status?.myID) break;
      } catch {
        // Not listening yet.
      }
      await delay(220);
    }
    if (!status?.myID) {
      await this.stop();
      const tail = await this.readLogTail();
      throw new AppError('ENGINE_START_TIMEOUT', `等待同步引擎启动超时。${tail ? `日志：${tail}` : ''}`);
    }

    try {
      const listener = status.connectionServiceStatus?.[listenAddress];
      if (listener?.error) {
        const raw = String(listener.error);
        const friendly = /address already in use|only one usage|bind/i.test(raw)
          ? `同步端口 ${options.syncPort} 已被其他程序占用。请关闭占用该端口的同步程序，或确认没有重复启动私有同步。`
          : `无法在 ${listenAddress} 启动同步监听：${raw}`;
        throw new AppError('ENGINE_LISTEN_FAILED', friendly);
      }
      const config = await client.getConfig();
      const versionInfo = await client.getVersion();
      this.validateSecurityConfig(config, { listenAddress, guiPort, myId: status.myID, bindHost: options.bindHost });
      this.runtime = {
        client,
        guiPort,
        apiKey,
        myId: status.myID,
        version: String(versionInfo.version ?? '未知'),
        listenAddress,
        bindHost: options.bindHost,
        syncPort: options.syncPort,
      };
      return this.runtime;
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    const child = this.child;
    const runtime = this.runtime;
    this.stopping = true;
    if (runtime) {
      try { await runtime.client.shutdown(); } catch { /* Engine may already be shutting down */ }
    }
    if (child && child.exitCode === null && !child.killed) {
      await Promise.race([
        new Promise<void>((resolve) => child.once('exit', () => resolve())),
        delay(7000),
      ]);
      if (child.exitCode === null) {
        try { child.kill(); } catch { /* already gone */ }
        await Promise.race([
          new Promise<void>((resolve) => child.once('exit', () => resolve())),
          delay(2500),
        ]);
      }
    }
    if (this.child === child) this.child = null;
    this.runtime = null;
  }

  async restart(options: EngineStartOptions): Promise<EngineRuntime> {
    await this.stop();
    return this.start(options);
  }

  getLastExitInfo(): string | null {
    return this.lastExitInfo;
  }

  async getConfigSnapshot(): Promise<StConfig | null> {
    if (!this.runtime) return null;
    return this.runtime.client.getConfig();
  }
}
