import type { PairingPayload } from '../../shared/types';

export interface EngineConfigPatch {
  deviceName: string;
  guiPort: number;
  apiKey: string;
  listenAddress: string;
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function setTag(xml: string, tag: string, value: string): string {
  const pattern = new RegExp(`<${tag}>[^<]*</${tag}>`);
  if (pattern.test(xml)) return xml.replace(pattern, `<${tag}>${value}</${tag}>`);
  if (xml.includes('</options>')) return xml.replace('</options>', `    <${tag}>${value}</${tag}>\n    </options>`);
  return xml;
}

/**
 * Patches only configuration keys owned by the client. It is applied before the
 * engine starts so the very first network access is already restricted to
 * Tailscale and the management API is loopback-only.
 */
export function patchConfigXml(xml: string, patch: EngineConfigPatch): string {
  let next = xml;

  const guiMatch = next.match(/<gui\b[^>]*>[\s\S]*?<\/gui>/);
  if (!guiMatch) throw new Error('Syncthing 配置缺少 gui 节点');
  let gui = guiMatch[0];
  gui = gui.replace(/^<gui\b[^>]*>/, '<gui enabled="true" tls="false" sendBasicAuthPrompt="false">');
  gui = gui.replace(/<address>[^<]*<\/address>/, `<address>127.0.0.1:${patch.guiPort}</address>`);
  gui = gui.replace(/<apikey>[^<]*<\/apikey>/, `<apikey>${escapeXml(patch.apiKey)}</apikey>`);
  gui = gui.replace(/<metricsWithoutAuth>[^<]*<\/metricsWithoutAuth>/, '<metricsWithoutAuth>false</metricsWithoutAuth>');
  next = next.replace(guiMatch[0], gui);

  // Self device: keep the generated ID, set the user-facing name.
  next = next.replace(/(<device\s+id="[^"]+"\s+name=")[^"]*(")/, `$1${escapeXml(patch.deviceName)}$2`);

  const optionsMatch = next.match(/<options>[\s\S]*?<\/options>/);
  if (!optionsMatch) throw new Error('Syncthing 配置缺少 options 节点');
  let options = optionsMatch[0];

  // Exactly one explicit listen address: the Tailscale IPv4 address, or a
  // loopback-only ephemeral address while Tailscale is unavailable.
  const listenPattern = /<listenAddress>[^<]*<\/listenAddress>/g;
  if (listenPattern.test(options)) {
    let replaced = false;
    options = options.replace(listenPattern, () => {
      if (replaced) return '';
      replaced = true;
      return `<listenAddress>${escapeXml(patch.listenAddress)}</listenAddress>`;
    });
  } else {
    options = options.replace('</options>', `    <listenAddress>${escapeXml(patch.listenAddress)}</listenAddress>\n    </options>`);
  }

  const bools: Array<[string, boolean]> = [
    ['globalAnnounceEnabled', false],
    ['localAnnounceEnabled', false],
    ['relaysEnabled', false],
    ['natEnabled', false],
    ['startBrowser', false],
    ['crashReportingEnabled', false],
    ['announceLANAddresses', false],
    ['limitBandwidthInLan', false],
    ['setLowPriority', true],
  ];
  for (const [tag, value] of bools) options = setTag(options, tag, String(value));
  options = setTag(options, 'urAccepted', '-1');
  options = setTag(options, 'autoUpgradeIntervalH', '0');
  options = setTag(options, 'stunKeepaliveStartS', '0');
  options = setTag(options, 'reconnectionIntervalS', '5');
  options = setTag(options, 'progressUpdateIntervalS', '1');
  options = setTag(options, 'globalAnnounceServer', '');
  options = setTag(options, 'stunServer', '');
  options = setTag(options, 'crashReportingURL', '');
  options = setTag(options, 'releasesURL', '');
  options = setTag(options, 'urURL', '');

  next = next.replace(optionsMatch[0], options);
  return next;
}

export function makePairingPayload(input: {
  deviceId: string;
  name: string;
  tailscaleIp: string;
  syncPort: number;
  appVersion: string;
}): PairingPayload {
  return {
    protocol: 'cloudsync-pair-v1',
    deviceId: input.deviceId,
    name: input.name,
    tailscaleIp: input.tailscaleIp,
    syncPort: input.syncPort,
    appVersion: input.appVersion,
  };
}

export function deviceAddress(ip: string, port: number): string {
  return `tcp4://${ip}:${port}`;
}

export function deviceAllowedNetwork(ip: string): string {
  return `${ip}/32`;
}

export function buildRestrictedDevice(
  defaults: Record<string, unknown>,
  payload: PairingPayload,
): Record<string, unknown> {
  return {
    ...defaults,
    deviceID: payload.deviceId,
    name: payload.name,
    addresses: [deviceAddress(payload.tailscaleIp, payload.syncPort)],
    allowedNetworks: [deviceAllowedNetwork(payload.tailscaleIp)],
    autoAcceptFolders: false,
    introducer: false,
    skipIntroductionRemovals: false,
    introducedBy: '',
    paused: false,
    untrusted: false,
    ignoredFolders: [],
  };
}

export function assertSelfDeviceId(configXml: string): string {
  const match = configXml.match(/<device\s+id="([A-Z2-7-]+)"/);
  if (!match) throw new Error('Syncthing 配置中找不到本机设备 ID');
  return match[1];
}

export function ensureNoUnexpectedDynamicAddresses(xml: string, selfId: string): void {
  const devicePattern = /<device\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/device>/g;
  let match: RegExpExecArray | null;
  while ((match = devicePattern.exec(xml))) {
    const [, id, body] = match;
    if (id === selfId) continue;
    if (/<address>\s*dynamic\s*<\/address>/.test(body)) {
      throw new Error(`远端设备 ${id} 仍使用动态发现地址，已拒绝启动`);
    }
  }
}
