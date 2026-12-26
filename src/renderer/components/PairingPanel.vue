<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { Dashboard, PairingErrorReport, PairingReportEndpoint } from '../../shared/types';
import { formatPairingReport } from '../../shared/pairing';
import Icon from './Icon.vue';
import { errorMessage, formatFull } from '../utils';

const props = defineProps<{ dashboard: Dashboard }>();
const emit = defineEmits<{
  (e: 'updated', dashboard: Dashboard): void;
  (e: 'notify', message: string, kind?: 'success' | 'error'): void;
}>();

const pairing = computed(() => props.dashboard.pairing);
const links = computed(() => pairing.value.links);
const connectedLinks = computed(() => links.value.filter((link) => link.connected));
const offlineLinks = computed(() => links.value.filter((link) => !link.connected));
const report = computed<PairingErrorReport | null>(() => pairing.value.report);
const reportText = computed(() => (report.value ? formatPairingReport(report.value) : ''));
const serverError = computed(() => (pairing.value.serverReady ? '' : pairing.value.serverError || '配对服务尚未就绪，请稍后重试。'));

const codeInput = ref('');
const busy = ref<string | null>(null);
const copied = ref(false);
const reportCopied = ref(false);
const now = ref(Date.now());
let clock: number | undefined;
let copiedTimer: number | undefined;
let reportCopiedTimer: number | undefined;

const remainingText = computed(() => {
  const expiresAt = pairing.value.hostCodeExpiresAt;
  if (!expiresAt) return '';
  const diff = Math.max(0, new Date(expiresAt).getTime() - now.value);
  const minutes = Math.floor(diff / 60_000);
  const seconds = Math.floor((diff % 60_000) / 1000);
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
});

const statusChipClass = computed(() => {
  switch (pairing.value.phase) {
    case 'connected': return 'chip-ok';
    case 'error': return 'chip-error';
    case 'linking':
    case 'host_ready': return 'chip-warn';
    default: return '';
  }
});

watch(() => pairing.value.hostCode, () => { copied.value = false; });
watch(() => report.value?.at, () => { reportCopied.value = false; });

onMounted(() => {
  clock = window.setInterval(() => { now.value = Date.now(); }, 1000);
});

onBeforeUnmount(() => {
  if (clock) window.clearInterval(clock);
  if (copiedTimer) window.clearTimeout(copiedTimer);
  if (reportCopiedTimer) window.clearTimeout(reportCopiedTimer);
});

function roleLabel(role: PairingErrorReport['role']): string {
  if (role === 'host') return '主机（生成识别码的一方）';
  if (role === 'guest') return '另一台电脑（输入识别码的一方）';
  return '系统';
}

function stageLabel(stage: string): string {
  const labels: Record<string, string> = {
    code: '解析识别码',
    generate: '生成主机识别码',
    connect: '连接主机配对服务',
    handshake: '主机校验配对请求',
    verify: '验证主机返回的信息',
    register: '保存配对信息',
    link: '建立加密连接',
  };
  return labels[stage] ?? stage;
}

function endpointText(endpoint: PairingReportEndpoint | null): string {
  if (!endpoint) return '未知';
  const parts = [
    endpoint.name || '未知名称',
    `IP ${endpoint.tailscaleIp ?? '未知'}`,
    `端口 ${endpoint.syncPort ?? '未知'}`,
    `版本 ${endpoint.appVersion ?? '未知'}`,
    endpoint.platform ? `平台 ${endpoint.platform}` : null,
  ].filter(Boolean);
  return parts.join(' · ');
}

function selectAll(event: Event): void {
  (event.target as HTMLTextAreaElement).select();
}

async function generate(): Promise<void> {
  if (busy.value) return;
  busy.value = 'generate';
  try {
    const result = await window.cloudSync.generateHostCode();
    emit('updated', result.dashboard);
    if (result.ok) emit('notify', '主机识别码已生成，请在另一台电脑输入。');
    else emit('notify', result.message || '生成主机识别码失败，请查看错误报告。', 'error');
  } catch (error) {
    emit('notify', errorMessage(error), 'error');
  } finally {
    busy.value = null;
  }
}

async function copyHostCode(): Promise<void> {
  const code = pairing.value.hostCode;
  if (!code || busy.value) return;
  busy.value = 'copy';
  try {
    await window.cloudSync.copyHostCode(code);
    copied.value = true;
    if (copiedTimer) window.clearTimeout(copiedTimer);
    copiedTimer = window.setTimeout(() => { copied.value = false; }, 1800);
    emit('notify', '主机识别码已复制，请发送到另一台电脑输入。');
  } catch (error) {
    emit('notify', errorMessage(error), 'error');
  } finally {
    busy.value = null;
  }
}

async function cancel(): Promise<void> {
  if (busy.value) return;
  busy.value = 'cancel';
  try {
    emit('updated', await window.cloudSync.cancelHostCode());
    emit('notify', '已取消当前主机识别码。');
  } catch (error) {
    emit('notify', errorMessage(error), 'error');
  } finally {
    busy.value = null;
  }
}

async function redeem(): Promise<void> {
  if (busy.value) return;
  const code = codeInput.value.trim();
  if (!code) {
    emit('notify', '请先输入主机识别码。', 'error');
    return;
  }
  busy.value = 'redeem';
  try {
    const result = await window.cloudSync.redeemHostCode(code);
    emit('updated', result.dashboard);
    if (result.ok) {
      codeInput.value = '';
      emit('notify', '识别码已接受，正在建立加密连接…');
    } else {
      emit('notify', result.message || '配对未成功，请查看下方错误报告。', 'error');
    }
  } catch (error) {
    emit('notify', errorMessage(error), 'error');
  } finally {
    busy.value = null;
  }
}

async function copyReport(): Promise<void> {
  if (!reportText.value || busy.value) return;
  busy.value = 'report-copy';
  try {
    await window.cloudSync.copyText(reportText.value);
    reportCopied.value = true;
    if (reportCopiedTimer) window.clearTimeout(reportCopiedTimer);
    reportCopiedTimer = window.setTimeout(() => { reportCopied.value = false; }, 1800);
    emit('notify', '错误报告已复制，可直接粘贴发送用于分析。');
  } catch (error) {
    emit('notify', `${errorMessage(error)} 也可以手动选中下方全文复制。`, 'error');
  } finally {
    busy.value = null;
  }
}

async function clearReport(): Promise<void> {
  if (busy.value) return;
  busy.value = 'clear';
  try {
    emit('updated', await window.cloudSync.clearPairingReport());
  } catch (error) {
    emit('notify', errorMessage(error), 'error');
  } finally {
    busy.value = null;
  }
}
</script>

<template>
  <section id="pairing-panel" class="panel pairing-panel" data-testid="pairing-panel" aria-label="设备配对">
    <div class="panel-head">
      <div>
        <h3>设备配对</h3>
        <p>主机生成识别码，另一台电脑输入识别码即可自动配对并建立加密连接。识别码 10 分钟内有效，只能使用一次。</p>
      </div>
      <span class="chip" :class="statusChipClass" data-testid="pairing-status">{{ pairing.statusLabel }}</span>
    </div>

    <div class="pair-columns">
      <div class="pair-box">
        <div class="pair-box-head">
          <span class="pair-step">1</span>
          <div>
            <strong>主机：生成主机识别码</strong>
            <span>在任意一台电脑生成识别码，把识别码发到另一台电脑输入。</span>
          </div>
        </div>
        <template v-if="pairing.hostCode">
          <div class="host-code-display mono" data-testid="host-code" aria-label="主机识别码">{{ pairing.hostCode }}</div>
          <div class="row between wrap gap-sm">
            <span class="muted small">有效期剩余 <strong class="mono">{{ remainingText }}</strong></span>
            <div class="row gap-xs wrap">
              <button class="btn btn-primary btn-sm" type="button" data-testid="copy-host-code" :disabled="busy !== null" @click="copyHostCode">
                <Icon :name="copied ? 'check' : 'copy'" :size="14" />{{ copied ? '已复制' : '复制识别码' }}
              </button>
              <button class="btn btn-secondary btn-sm" type="button" :disabled="busy !== null" @click="generate">
                <Icon name="refresh" :size="14" />重新生成
              </button>
              <button class="btn btn-ghost btn-sm" type="button" :disabled="busy !== null" @click="cancel">取消</button>
            </div>
          </div>
        </template>
        <template v-else>
          <div v-if="!pairing.serverReady" class="callout callout-warn pair-inline-callout">
            <Icon name="wifiOff" :size="16" /><div>{{ serverError }}</div>
          </div>
          <div class="row gap-sm wrap">
            <button class="btn btn-primary" type="button" data-testid="generate-host-code" :disabled="!pairing.serverReady || busy !== null" @click="generate">
              <Icon name="users" :size="16" />{{ busy === 'generate' ? '正在生成…' : '生成主机识别码' }}
            </button>
            <span class="muted small">生成后无需再回本机操作，另一台电脑输入识别码即可。</span>
          </div>
        </template>
      </div>

      <div class="pair-box">
        <div class="pair-box-head">
          <span class="pair-step">2</span>
          <div>
            <strong>另一台电脑：输入主机识别码</strong>
            <span>把主机识别码粘贴或输入到这里，点击连接即可自动配对。</span>
          </div>
        </div>
        <textarea
          v-model="codeInput"
          class="code-box pair-code-input mono"
          rows="2"
          placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
          aria-label="输入主机识别码"
          data-testid="host-code-input"
          spellcheck="false"
          @keydown.enter.prevent="redeem"
        ></textarea>
        <div class="row between wrap gap-sm">
          <span class="muted small">字母不区分大小写，O/0、I/1 自动兼容。</span>
          <button class="btn btn-primary" type="button" data-testid="redeem-host-code" :disabled="!codeInput.trim() || busy !== null" @click="redeem">
            <Icon name="link" :size="16" />{{ busy === 'redeem' ? '正在连接主机…' : '连接主机' }}
          </button>
        </div>
      </div>
    </div>

    <div v-if="connectedLinks.length" class="pair-success" data-testid="pair-success">
      <div class="pair-success-head">
        <span class="pair-success-icon"><Icon name="check" :size="20" /></span>
        <div>
          <h4>配对链接成功</h4>
          <p>两台电脑已建立加密连接，可以开始共享并同步文件夹。</p>
        </div>
        <span class="chip chip-ok">已连接</span>
      </div>
      <div class="pair-link-list">
        <div v-for="link in connectedLinks" :key="link.deviceId" class="pair-link-card" data-testid="pair-link">
          <div class="pair-endpoint">
            <span class="pair-endpoint-label">本机</span>
            <strong>{{ link.localName }}</strong>
            <span class="mono small">{{ link.localTailscaleIp || '未知地址' }}</span>
          </div>
          <span class="pair-link-arrow"><Icon name="link" :size="18" /></span>
          <div class="pair-endpoint">
            <span class="pair-endpoint-label">对方</span>
            <strong>{{ link.peerName }}</strong>
            <span class="mono small">{{ link.peerTailscaleIp }}</span>
          </div>
          <div class="pair-link-meta muted tiny">配对时间：{{ formatFull(link.pairedAt) }} · 对方同步端口 {{ link.peerSyncPort }}</div>
        </div>
      </div>
    </div>

    <div v-else-if="offlineLinks.length && !report" class="pair-offline" data-testid="pair-offline">
      <div class="pair-offline-head">
        <Icon name="wifiOff" :size="18" />
        <div>
          <strong>已配对，等待对方联网</strong>
          <p>配对信息已保存；对方电脑打开私有同步并连接 Tailscale 后会自动建立连接。</p>
        </div>
      </div>
      <div class="pair-link-list">
        <div v-for="link in offlineLinks" :key="link.deviceId" class="pair-link-card" data-testid="pair-link">
          <div class="pair-endpoint">
            <span class="pair-endpoint-label">本机</span>
            <strong>{{ link.localName }}</strong>
            <span class="mono small">{{ link.localTailscaleIp || '未知地址' }}</span>
          </div>
          <span class="pair-link-arrow"><Icon name="link" :size="18" /></span>
          <div class="pair-endpoint">
            <span class="pair-endpoint-label">对方</span>
            <strong>{{ link.peerName }}</strong>
            <span class="mono small">{{ link.peerTailscaleIp }}</span>
          </div>
          <div class="pair-link-meta muted tiny">配对时间：{{ formatFull(link.pairedAt) }} · 对方同步端口 {{ link.peerSyncPort }}</div>
        </div>
      </div>
    </div>

    <div v-if="report" class="pair-report" data-testid="pairing-report" role="alert">
      <div class="pair-report-head">
        <span class="pair-report-icon"><Icon name="alert" :size="20" /></span>
        <div class="pair-report-title">
          <h4>配对未成功 · {{ report.code }}</h4>
          <p>{{ report.summary }}</p>
        </div>
        <div class="row gap-xs wrap">
          <button class="btn btn-secondary btn-sm" type="button" data-testid="copy-pair-report" :disabled="busy !== null" @click="copyReport">
            <Icon :name="reportCopied ? 'check' : 'copy'" :size="14" />{{ reportCopied ? '已复制' : '复制错误报告' }}
          </button>
          <button class="btn btn-ghost btn-sm" type="button" :disabled="busy !== null" @click="clearReport">清除报告</button>
        </div>
      </div>
      <dl class="kv-list compact pair-report-kv">
        <div><dt>时间</dt><dd>{{ formatFull(report.at) }}</dd></div>
        <div><dt>发生位置</dt><dd>{{ roleLabel(report.role) }} · {{ stageLabel(report.stage) }}（{{ report.stage }}）</dd></div>
        <div v-if="report.detail"><dt>技术详情</dt><dd class="mono small break">{{ report.detail }}</dd></div>
        <div><dt>本机</dt><dd class="small break">{{ endpointText(report.local) }}</dd></div>
        <div><dt>对方</dt><dd class="small break">{{ endpointText(report.remote) }}</dd></div>
      </dl>
      <div v-if="report.hints.length" class="pair-hints">
        <strong>排查建议</strong>
        <ul>
          <li v-for="(hint, index) in report.hints" :key="index">{{ hint }}</li>
        </ul>
      </div>
      <label class="muted small" for="pairing-report-text">完整报告（可手动选中复制后发给开发者分析，不含私钥或配对令牌）</label>
      <textarea
        id="pairing-report-text"
        class="code-box pair-report-raw"
        rows="8"
        readonly
        :value="reportText"
        aria-label="配对失败报告全文"
        data-testid="pairing-report-text"
        @focus="selectAll"
      ></textarea>
    </div>
  </section>
</template>
