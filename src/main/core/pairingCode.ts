import crypto from 'node:crypto';
import { AppError } from './errors';
import { isPrivateTailscaleIpv4, validatePort } from './pathSafety';

/**
 * Host identification code (v2).
 *
 * Layout: Crockford Base32 of 17 bytes, displayed as 7 groups of 4 characters:
 *   byte 0      version (high nibble = 2) + flags (low nibble = 0)
 *   bytes 1-4   host Tailscale IPv4
 *   bytes 5-6   host pairing port (uint16, big endian)
 *   bytes 7-14  random pairing token (8 bytes)
 *   bytes 15-16 CRC-16/CCITT-FALSE over bytes 0-14
 *
 * The code contains no private key. It only points to the host's Tailscale
 * pairing endpoint and carries a short-lived bearer token checked by the host.
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_VERSION = 2;
const PAYLOAD_BYTES = 17;
const CODE_CHARS = 28;
const GROUP_SIZE = 4;

export const HOST_CODE_TTL_MS = 10 * 60 * 1000;

export interface HostCodePayload {
  hostIp: string;
  pairingPort: number;
  token: Buffer;
}

export interface DecodedHostCode extends HostCodePayload {
  tokenHex: string;
}

function crc16(bytes: Buffer): number {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc & 0xffff;
}

function base32Encode(bytes: Buffer): string {
  let buffer = 0;
  let bits = 0;
  let out = '';
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

function base32Decode(text: string): Buffer {
  let buffer = 0;
  let bits = 0;
  const out: number[] = [];
  for (const ch of text) {
    const index = ALPHABET.indexOf(ch);
    if (index < 0) throw new AppError('PAIR_CODE_INVALID', `识别码包含无效字符「${ch}」，请重新核对或复制。`);
    buffer = (buffer << 5) | index;
    bits += 5;
    while (bits >= 8) {
      bits -= 8;
      out.push((buffer >>> bits) & 0xff);
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0 && buffer !== 0) throw new AppError('PAIR_CODE_INVALID', '识别码校验位不正确，可能少输或多输了字符。');
  return Buffer.from(out);
}

function parseIpv4(ip: string): number[] | null {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(ip)) return null;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

export function encodeHostCode(input: HostCodePayload): string {
  const octets = parseIpv4(input.hostIp);
  if (!octets) throw new AppError('PAIR_CODE_INVALID', '主机 Tailscale 地址无效，无法生成识别码。');
  if (!validatePort(input.pairingPort)) throw new AppError('PAIR_CODE_INVALID', '配对端口无效，无法生成识别码。');
  if (!Buffer.isBuffer(input.token) || input.token.length !== 8) throw new AppError('PAIR_CODE_INVALID', '配对令牌长度无效。');
  const payload = Buffer.alloc(PAYLOAD_BYTES);
  payload[0] = CODE_VERSION << 4;
  payload[1] = octets[0];
  payload[2] = octets[1];
  payload[3] = octets[2];
  payload[4] = octets[3];
  payload.writeUInt16BE(input.pairingPort, 5);
  input.token.copy(payload, 7, 0, 8);
  payload.writeUInt16BE(crc16(payload.subarray(0, 15)), 15);
  const raw = base32Encode(payload);
  const groups: string[] = [];
  for (let i = 0; i < raw.length; i += GROUP_SIZE) groups.push(raw.slice(i, i + GROUP_SIZE));
  return groups.join('-');
}

export function parseHostCode(input: string, allowLoopbackTest = false): DecodedHostCode {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) throw new AppError('PAIR_CODE_INVALID', '请输入主机识别码。');
  if (/^CLOUDSYNC-PAIR-1[.\s]/i.test(trimmed)) {
    throw new AppError('PAIR_CODE_LEGACY', '这是旧版双向配对码。请把两台电脑都升级到 1.1.0 或更高版本，然后使用「主机识别码」配对。');
  }
  const normalized = trimmed
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (!/^[0-9A-Z]+$/.test(normalized)) {
    throw new AppError('PAIR_CODE_INVALID', '识别码格式不正确，应只包含字母、数字和连字符（7 组 4 位）。');
  }
  if (normalized.length !== CODE_CHARS) {
    throw new AppError('PAIR_CODE_INVALID', `识别码长度不正确（需要 ${CODE_CHARS} 位，当前 ${normalized.length} 位）。请重新核对或复制完整识别码。`);
  }
  const payload = base32Decode(normalized);
  if (payload.length !== PAYLOAD_BYTES) throw new AppError('PAIR_CODE_INVALID', '识别码内容长度无效。');
  const version = payload[0] >> 4;
  const flags = payload[0] & 0x0f;
  if (version !== CODE_VERSION || flags !== 0) throw new AppError('PAIR_CODE_INVALID', '识别码版本不受支持，请升级两台电脑后重试。');
  const expected = payload.readUInt16BE(15);
  const actual = crc16(payload.subarray(0, 15));
  if (expected !== actual) throw new AppError('PAIR_CODE_INVALID', '识别码校验失败，可能输入有误，请核对后重新输入或复制。');
  const hostIp = `${payload[1]}.${payload[2]}.${payload[3]}.${payload[4]}`;
  if (!isPrivateTailscaleIpv4(hostIp) && !(allowLoopbackTest && hostIp === '127.0.0.1')) {
    throw new AppError('PAIR_CODE_INVALID', '识别码中的主机地址不是有效的 Tailscale 私有地址（100.64.0.0/10）。');
  }
  const pairingPort = payload.readUInt16BE(5);
  if (!validatePort(pairingPort)) throw new AppError('PAIR_CODE_INVALID', '识别码中的配对端口无效。');
  const token = Buffer.from(payload.subarray(7, 15));
  return { hostIp, pairingPort, token, tokenHex: token.toString('hex') };
}

export function randomPairingToken(): Buffer {
  return crypto.randomBytes(8);
}

export function timingSafeTokenEqual(expected: Buffer, actualHex: string): boolean {
  if (!/^[0-9a-f]{16}$/i.test(actualHex)) return false;
  const actual = Buffer.from(actualHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(expected, actual);
}
