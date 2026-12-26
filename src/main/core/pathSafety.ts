import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import type { FolderCandidate, PairingPayload } from '../../shared/types';
import { AppError } from './errors';

export const MAX_SCAN_ENTRIES = 250_000;
const MAX_SCAN_MS = 60_000;

const RESERVED_DEVICE_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

const CLOUD_WARNING_PATTERNS: Array<{ test: (segment: string) => boolean; label: string }> = [
  { test: (s) => s === 'baidusyncdisk' || s === 'baidunetdisk' || s.includes('百度网盘') || s.includes('百度同步'), label: '百度同步盘' },
  { test: (s) => s === 'onedrive' || s.includes('onedrive'), label: 'OneDrive' },
  { test: (s) => s === 'dropbox' || s.includes('dropbox'), label: 'Dropbox' },
  { test: (s) => s === 'icloud drive' || s.includes('icloud'), label: 'iCloud 云盘' },
  { test: (s) => s === 'google drive' || s.includes('googledrive') || s.includes('google drive'), label: 'Google Drive' },
  { test: (s) => s.includes('nutstore') || s.includes('坚果云'), label: '坚果云' },
];

function lowerIfCaseInsensitive(p: string): string {
  return process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p;
}

export function normalizePath(p: string): string {
  return path.resolve(p);
}

export function pathKey(p: string): string {
  return lowerIfCaseInsensitive(normalizePath(p)).replace(/[\\/]+$/, '') || normalizePath(p);
}

export function isInsideOrEqual(parent: string, child: string): boolean {
  const rel = path.relative(lowerIfCaseInsensitive(normalizePath(parent)), lowerIfCaseInsensitive(normalizePath(child)));
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

export function pathsOverlap(a: string, b: string): boolean {
  return isInsideOrEqual(a, b) || isInsideOrEqual(b, a);
}

export function deriveArchivePath(root: string): string {
  const normalized = normalizePath(root).replace(/[\\/]+$/, '');
  return `${normalized}.cloudsync-versions`;
}

export function validateEntryName(name: string): string | null {
  if (!name) return '文件名为空';
  if (name === '.' || name === '..') return '文件名不能为 . 或 ..';
  if (/[<>:"|?*\u0000-\u001f]/.test(name)) return `文件名包含 Windows 不允许的字符：${name}`;
  if (/[. ]$/.test(name)) return `文件名不能以空格或句点结尾：${name}`;
  if (Buffer.byteLength(name, 'utf8') > 255) return `文件名过长：${name.slice(0, 40)}…`;
  const stem = name.split('.')[0]?.toUpperCase() ?? '';
  if (RESERVED_DEVICE_NAMES.has(stem)) return `文件名是 Windows 保留名称：${name}`;
  return null;
}

export function sanitizeFolderLabel(label: string, fallback = '同步文件夹'): string {
  const cleaned = label
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/[. ]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  const stem = cleaned.split('.')[0]?.toUpperCase() ?? '';
  if (RESERVED_DEVICE_NAMES.has(stem)) return fallback;
  return cleaned.slice(0, 80);
}

export function isPrivateTailscaleIpv4(ip: string): boolean {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(ip)) return false;
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function isValidDeviceId(id: string): boolean {
  return /^[A-Z2-7]{7}(?:-[A-Z2-7]{7}){7}$/.test(id);
}

export function validatePort(port: number): boolean {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

export function encodePairingCode(payload: PairingPayload): string {
  return `CLOUDSYNC-PAIR-1.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
}

export function decodePairingCode(input: string, allowLoopbackTest = false): PairingPayload {
  const trimmed = input.trim();
  let jsonText: string;
  if (trimmed.startsWith('CLOUDSYNC-PAIR-1.')) {
    try {
      jsonText = Buffer.from(trimmed.slice('CLOUDSYNC-PAIR-1.'.length), 'base64url').toString('utf8');
    } catch {
      throw new AppError('PAIR_CODE_INVALID', '配对信息无法解码，请重新复制完整的配对信息');
    }
  } else if (trimmed.startsWith('{')) {
    jsonText = trimmed;
  } else {
    throw new AppError('PAIR_CODE_INVALID', '这不是私有同步的配对信息，请复制以 CLOUDSYNC-PAIR-1. 开头的完整内容');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    throw new AppError('PAIR_CODE_INVALID', '配对信息不是有效的 JSON，请重新复制完整内容');
  }
  if (!raw || typeof raw !== 'object') throw new AppError('PAIR_CODE_INVALID', '配对信息格式不正确');
  const obj = raw as Record<string, unknown>;
  if (obj.protocol !== 'cloudsync-pair-v1') throw new AppError('PAIR_CODE_INVALID', '配对信息协议版本不受支持');
  if (typeof obj.deviceId !== 'string' || !isValidDeviceId(obj.deviceId)) {
    throw new AppError('PAIR_CODE_INVALID', '配对信息中的同步设备 ID 无效');
  }
  const acceptableIp = typeof obj.tailscaleIp === 'string'
    && (isPrivateTailscaleIpv4(obj.tailscaleIp) || (allowLoopbackTest && obj.tailscaleIp === '127.0.0.1'));
  if (typeof obj.tailscaleIp !== 'string' || !acceptableIp) {
    throw new AppError('PAIR_CODE_INVALID', '配对信息中的 Tailscale IPv4 地址无效，只接受 100.64.0.0/10 地址');
  }
  if (typeof obj.syncPort !== 'number' || !validatePort(obj.syncPort)) {
    throw new AppError('PAIR_CODE_INVALID', '配对信息中的同步端口无效');
  }
  if (typeof obj.name !== 'string' || !obj.name.trim() || obj.name.length > 64 || /[\u0000-\u001f]/.test(obj.name)) {
    throw new AppError('PAIR_CODE_INVALID', '配对信息中的设备名称无效');
  }
  return {
    protocol: 'cloudsync-pair-v1',
    deviceId: obj.deviceId,
    name: obj.name.trim(),
    tailscaleIp: obj.tailscaleIp,
    syncPort: obj.syncPort,
    appVersion: typeof obj.appVersion === 'string' ? obj.appVersion.slice(0, 32) : '未知',
  };
}

function systemProtectedPaths(): string[] {
  const protectedPaths: string[] = [];
  const add = (p: string | undefined) => { if (p) protectedPaths.push(p); };
  add(os.homedir());
  if (process.platform === 'win32') {
    add(process.env.SystemRoot || 'C:\\Windows');
    add(process.env.ProgramFiles || 'C:\\Program Files');
    add(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)');
    add(process.env.ProgramData || 'C:\\ProgramData');
    add(process.env.LOCALAPPDATA);
    add(process.env.APPDATA);
    add('C:\\Users');
  } else {
    add('/System');
    add('/Library');
    add('/Applications');
    add('/usr');
    add('/bin');
    add('/sbin');
    add('/private');
    add('/etc');
    add('/var');
    add('/Users');
    add('/Volumes');
  }
  return protectedPaths;
}

export function validateRootLocation(root: string, dataDir: string): string[] {
  const errors: string[] = [];
  const resolved = normalizePath(root);
  const parsed = path.parse(resolved);
  if (pathKey(resolved) === pathKey(parsed.root)) {
    errors.push('不能选择整个磁盘根目录，请选择其中的具体文件夹');
    return errors;
  }
  if (pathsOverlap(resolved, dataDir)) {
    errors.push('同步目录不能与私有同步的应用数据目录重叠');
  }
  const home = os.homedir();
  if (pathKey(resolved) === pathKey(home)) {
    errors.push('不能直接同步整个用户主目录，请选择主目录下的具体文件夹');
  }
  for (const protectedPath of systemProtectedPaths()) {
    if (pathKey(resolved) === pathKey(protectedPath)) {
      errors.push('不能选择系统目录、程序目录或用户目录的根位置');
      break;
    }
    if (process.platform === 'win32' && (pathKey(protectedPath) === pathKey(process.env.SystemRoot || 'C:\\Windows') || pathKey(protectedPath) === pathKey(process.env.ProgramFiles || 'C:\\Program Files') || pathKey(protectedPath) === pathKey(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'))) {
      if (isInsideOrEqual(protectedPath, resolved)) {
        errors.push('不能同步 Windows 系统目录或程序安装目录');
        break;
      }
    }
  }
  return errors;
}

export function cloudWarningsForPath(root: string): string[] {
  const warnings: string[] = [];
  const segments = normalizePath(root).split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase());
  for (const pattern of CLOUD_WARNING_PATTERNS) {
    if (segments.some(pattern.test)) {
      warnings.push(`该路径位于「${pattern.label}」管理的目录下。若另一款网盘也在同步这些文件，可能出现旧版本写回、删除传播或私有资料继续上传到云端。请先做独立备份，并尽量只保留一个同步引擎写入。`);
    }
  }
  return warnings;
}

export interface ExistingLocation {
  id: string;
  label: string;
  localPath: string;
  archivePath: string;
}

export function validateAgainstExisting(root: string, archivePath: string, existing: ExistingLocation[]): string[] {
  const errors: string[] = [];
  for (const task of existing) {
    if (pathsOverlap(root, task.localPath)) errors.push(`与已有任务「${task.label}」的同步目录重叠：${task.localPath}`);
    if (pathsOverlap(root, task.archivePath)) errors.push(`与已有任务「${task.label}」的历史版本目录重叠`);
    if (pathsOverlap(archivePath, task.localPath)) errors.push(`历史版本目录与已有任务「${task.label}」的同步目录重叠`);
    if (pathsOverlap(archivePath, task.archivePath)) errors.push(`历史版本目录与已有任务「${task.label}」的历史版本目录重叠`);
  }
  return [...new Set(errors)];
}

export function validateArchivePath(archivePath: string, root: string, existing: ExistingLocation[]): string[] {
  const errors: string[] = [];
  if (isInsideOrEqual(root, archivePath)) errors.push('历史版本目录必须位于同步根目录之外');
  if (archivePath.length > 220 && process.platform === 'win32') errors.push('同步目录路径过长，无法在 Windows 上安全创建历史版本目录');
  errors.push(...validateAgainstExisting(root, archivePath, existing));
  return [...new Set(errors)];
}

async function pathExists(p: string): Promise<boolean> {
  try { await fs.lstat(p); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
}

interface ScanResult {
  errors: string[];
  warnings: string[];
  fileCount: number;
  totalBytes: number;
}

async function scanFolderTree(root: string, warnings: string[]): Promise<ScanResult> {
  const errors: string[] = [];
  let fileCount = 0;
  let totalBytes = 0;
  let visited = 0;
  const startedAt = Date.now();

  async function walk(dir: string, relative: string): Promise<void> {
    if (errors.length >= 20) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      errors.push(`无法读取目录 ${relative || '.'}：${(error as Error).message}`);
      return;
    }
    const seenNames = new Map<string, string>();
    for (const entry of entries) {
      if (errors.length >= 20) return;
      visited += 1;
      if (visited > MAX_SCAN_ENTRIES) {
        errors.push(`目录内项目超过 ${MAX_SCAN_ENTRIES} 个，未完成安全检查，请拆分为更小的同步范围`);
        return;
      }
      if (Date.now() - startedAt > MAX_SCAN_MS) {
        errors.push('目录扫描超过 60 秒，未完成安全检查，请拆分为更小的同步范围');
        return;
      }
      const name = entry.name;
      const rel = relative ? `${relative}/${name}` : name;
      if (!relative) {
        if (name === '.stfolder') { errors.push('目录根部已存在 .stfolder 标记，可能已被 Syncthing 或其他任务管理'); continue; }
        if (name === '.stignore') { errors.push('目录根部已存在 .stignore 排除规则，首版无法保证“所有内容”同步，请先备份并移除该文件'); continue; }
        if (name === '.stversions') { errors.push('目录根部已存在 .stversions 目录，请先备份并改名，避免覆盖已有历史'); continue; }
        if (name.startsWith('.syncthing.') || name.startsWith('~syncthing~')) { errors.push(`目录根部存在同步引擎保留名称：${name}`); continue; }
      }
      const nameError = validateEntryName(name);
      if (nameError) { errors.push(`${nameError}（位置：${relative || '根目录'}）`); continue; }
      const normalizedKey = name.normalize('NFC').toLowerCase();
      const duplicate = seenNames.get(normalizedKey);
      if (duplicate !== undefined) {
        errors.push(`存在仅大小写或 Unicode 规范化不同的重名项目：${duplicate} 与 ${name}（位置：${relative || '根目录'}），Windows 与 macOS 默认文件系统无法可靠区分`);
        continue;
      }
      seenNames.set(normalizedKey, name);
      if (Buffer.byteLength(rel, 'utf8') > 900) { errors.push(`相对路径过长：${rel.slice(0, 80)}…`); continue; }
      const full = path.join(dir, name);
      if (process.platform === 'win32' && (full.length > 240)) {
        errors.push(`完整路径过长（超过 240 字符）：${rel.slice(0, 80)}…`);
        continue;
      }
      let stat: import('node:fs').Stats;
      try {
        stat = await fs.lstat(full);
      } catch (error) {
        errors.push(`无法检查 ${rel}：${(error as Error).message}`);
        continue;
      }
      if (stat.isSymbolicLink()) {
        errors.push(`不支持符号链接、目录联接或重解析点：${rel}`);
        continue;
      }
      if (stat.isDirectory()) {
        if (name === '.stfolder' && relative) warnings.push(`发现嵌套的 .stfolder 标记：${rel}。请确认它不属于另一个同步任务。`);
        await walk(full, rel);
      } else if (stat.isFile()) {
        fileCount += 1;
        totalBytes += stat.size;
      } else {
        errors.push(`不支持特殊文件类型（设备、管道或套接字）：${rel}`);
      }
    }
  }

  await walk(root, '');
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)], fileCount, totalBytes };
}

export async function preflightFolder(rootInput: string, existing: ExistingLocation[], dataDir: string): Promise<FolderCandidate> {
  const root = normalizePath(rootInput);
  const archivePath = deriveArchivePath(root);
  const label = path.basename(root) || '同步文件夹';
  const result: FolderCandidate = {
    path: root,
    name: label,
    suggestedLabel: label.slice(0, 64),
    valid: false,
    errors: [],
    warnings: cloudWarningsForPath(root),
    fileCount: 0,
    totalBytes: 0,
    archivePath,
  };
  const errors = result.errors;
  if (!path.isAbsolute(rootInput)) { errors.push('请选择绝对路径'); return result; }
  errors.push(...validateRootLocation(root, dataDir));
  errors.push(...validateArchivePath(archivePath, root, existing));

  let stat: import('node:fs').Stats;
  try {
    stat = await fs.lstat(root);
  } catch (error) {
    errors.push((error as NodeJS.ErrnoException).code === 'ENOENT' ? '目录不存在或磁盘未连接' : `无法访问目录：${(error as Error).message}`);
    return result;
  }
  if (stat.isSymbolicLink()) errors.push('不能选择符号链接或目录联接作为同步根目录');
  if (!stat.isDirectory()) errors.push('选择的路径不是文件夹');
  try {
    await fs.access(root, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    errors.push('没有该目录的读写权限，请检查系统权限后重试');
  }
  if (errors.length) return result;

  try {
    const realRoot = await fs.realpath(root);
    if (pathKey(realRoot) !== pathKey(root)) {
      errors.push('该路径经过符号链接或映射盘符，无法确认实际位置，请使用真实目录');
      return result;
    }
  } catch (error) {
    errors.push(`无法解析目录真实路径：${(error as Error).message}`);
    return result;
  }

  try {
    const archiveStat = await fs.lstat(archivePath).catch(() => null);
    if (archiveStat) {
      if (!archiveStat.isDirectory() || archiveStat.isSymbolicLink()) {
        errors.push(`历史版本目录位置已被文件占用：${archivePath}`);
      } else {
        const entries = await fs.readdir(archivePath);
        if (entries.length > 0) errors.push(`历史版本目录已存在且非空：${archivePath}。请先备份或改名，避免混入旧历史`);
        await fs.access(archivePath, fs.constants.W_OK);
      }
    } else {
      const parent = path.dirname(archivePath);
      const parentStat = await fs.stat(parent);
      if (!parentStat.isDirectory()) errors.push('历史版本目录的父路径不是文件夹');
      await fs.access(parent, fs.constants.W_OK);
    }
  } catch {
    errors.push(`无法在同步目录旁创建历史版本目录：${archivePath}。请确认上级目录可写`);
  }

  const scan = await scanFolderTree(root, result.warnings);
  errors.push(...scan.errors);
  result.warnings = [...new Set(result.warnings)];
  result.fileCount = scan.fileCount;
  result.totalBytes = scan.totalBytes;
  result.valid = errors.length === 0;
  return result;
}

export interface EmptyTargetCheck {
  errors: string[];
  warnings: string[];
  exists: boolean;
  archivePath: string;
}

export async function checkEmptyTarget(targetInput: string, existing: ExistingLocation[], dataDir: string): Promise<EmptyTargetCheck> {
  const target = normalizePath(targetInput);
  const archivePath = deriveArchivePath(target);
  const errors: string[] = [];
  const warnings = cloudWarningsForPath(target);
  errors.push(...validateRootLocation(target, dataDir));
  errors.push(...validateArchivePath(archivePath, target, existing));
  let exists = false;
  try {
    const stat = await fs.lstat(target);
    exists = true;
    if (stat.isSymbolicLink()) errors.push('目标不能是符号链接或目录联接');
    if (!stat.isDirectory()) errors.push('目标路径不是文件夹');
    if (stat.isDirectory()) {
      const entries = await fs.readdir(target);
      if (entries.length > 0) errors.push('目标目录不是空目录。为避免覆盖或合并已有文件，请选择新建目录或空目录');
      await fs.access(target, fs.constants.R_OK | fs.constants.W_OK);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        const parent = path.dirname(target);
        const parentStat = await fs.stat(parent);
        if (!parentStat.isDirectory()) errors.push('目标路径的上级不是文件夹');
        await fs.access(parent, fs.constants.R_OK | fs.constants.W_OK);
        const nameError = validateEntryName(path.basename(target));
        if (nameError) errors.push(nameError);
        if (target.length > 240 && process.platform === 'win32') errors.push('目标路径过长');
      } catch {
        errors.push('目标路径的上级目录不存在或不可写');
      }
    } else {
      errors.push(`无法检查目标目录：${(error as Error).message}`);
    }
  }
  if (!exists) {
    try {
      const archiveStat = await fs.lstat(archivePath).catch(() => null);
      if (archiveStat) {
        if (!archiveStat.isDirectory() || archiveStat.isSymbolicLink()) errors.push(`历史版本目录位置已被文件占用：${archivePath}`);
        else if ((await fs.readdir(archivePath)).length > 0) errors.push(`历史版本目录已存在且非空：${archivePath}`);
      } else {
        const archiveParent = await fs.stat(path.dirname(archivePath));
        if (!archiveParent.isDirectory()) errors.push('历史版本目录的父路径不是文件夹');
        await fs.access(path.dirname(archivePath), fs.constants.W_OK);
      }
    } catch {
      errors.push('无法在目标目录旁创建历史版本目录，请检查上级目录写入权限');
    }
  }
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)], exists, archivePath };
}

export function safeJoin(root: string, relative: string): string {
  if (!relative || relative.includes('\0')) throw new AppError('PATH_INVALID', '相对路径无效');
  const parts = relative.split(/[\\/]+/).filter((part) => part.length > 0);
  if (!parts.length || parts.some((part) => part === '.' || part === '..' || /^[A-Za-z]:/.test(part))) {
    throw new AppError('PATH_INVALID', '相对路径包含不允许的片段');
  }
  const full = path.resolve(root, ...parts);
  if (!isInsideOrEqual(root, full) || pathKey(full) === pathKey(root)) {
    throw new AppError('PATH_INVALID', '路径越过了同步根目录');
  }
  return full;
}

export function assertDestinationOutsideSync(destination: string, tasks: ExistingLocation[]): void {
  const dest = normalizePath(destination);
  for (const task of tasks) {
    if (isInsideOrEqual(task.localPath, dest) || isInsideOrEqual(task.archivePath, dest)) {
      throw new AppError('DESTINATION_INSIDE_SYNC', '请把副本保存到所有同步目录和历史版本目录之外，避免立即被再次同步');
    }
  }
}

export async function ensureDirectoryWritable(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.access(dir, fs.constants.R_OK | fs.constants.W_OK);
}

export async function pathExistsForTest(p: string): Promise<boolean> {
  return pathExists(p);
}
