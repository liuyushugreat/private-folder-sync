import type { PairingErrorReport, PairingReportEndpoint } from './types';

const ROLE_LABEL: Record<PairingErrorReport['role'], string> = {
  host: '主机（生成识别码的一方）',
  guest: '另一台电脑（输入识别码的一方）',
  system: '系统',
};

const STAGE_LABEL: Record<string, string> = {
  code: '解析识别码',
  generate: '生成主机识别码',
  connect: '连接主机配对服务',
  handshake: '主机校验配对请求',
  verify: '验证主机返回的信息',
  register: '保存配对信息',
  link: '建立加密连接',
};

function endpointLine(label: string, endpoint: PairingReportEndpoint | null): string {
  if (!endpoint) return `${label}：未知`;
  const parts = [
    `名称=${endpoint.name || '未知'}`,
    `设备ID=${endpoint.deviceId ?? '未知'}`,
    `Tailscale IP=${endpoint.tailscaleIp ?? '未知'}`,
    `端口=${endpoint.syncPort ?? '未知'}`,
    `版本=${endpoint.appVersion ?? '未知'}`,
    `平台=${endpoint.platform ?? '未知'}`,
  ];
  return `${label}：${parts.join('；')}`;
}

export function formatPairingReport(report: PairingErrorReport): string {
  const lines: string[] = [
    '【私有同步 · 配对失败报告】',
    `时间：${report.at}`,
    `角色：${ROLE_LABEL[report.role] ?? report.role}`,
    `阶段：${STAGE_LABEL[report.stage] ?? report.stage} (${report.stage})`,
    `错误代码：${report.code}`,
    `原因：${report.summary}`,
  ];
  if (report.detail) lines.push(`技术详情：${report.detail}`);
  lines.push(endpointLine('本机', report.local));
  lines.push(endpointLine('对方', report.remote));
  const contextEntries = Object.entries(report.context);
  if (contextEntries.length) {
    lines.push(`环境信息：${contextEntries.map(([key, value]) => `${key}=${value === null ? 'null' : String(value)}`).join('；')}`);
  }
  if (report.hints.length) {
    lines.push('排查建议：');
    for (const hint of report.hints) lines.push(`- ${hint}`);
  }
  lines.push('提示：以上报告不包含私钥或配对令牌，可直接复制发送用于排查。');
  return lines.join('\n');
}
