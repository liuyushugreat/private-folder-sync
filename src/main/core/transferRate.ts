import type { StConnections } from './syncthingTypes';

export interface PeerTransferRate {
  /** Bytes received from this device per second. */
  inBps: number;
  /** Bytes sent to this device per second. */
  outBps: number;
}

interface ByteSample {
  inBytes: number;
  outBytes: number;
  at: number;
}

/**
 * Derives smoothed per-device transfer rates from Syncthing connection byte counters.
 * The dashboard refresh calls update() every couple of seconds; counters are cumulative
 * for the lifetime of a connection, so deltas between samples give the live throughput.
 */
export class PeerRateTracker {
  private readonly samples = new Map<string, ByteSample>();
  private readonly rates = new Map<string, PeerTransferRate>();

  update(connections: StConnections, nowMs: number): void {
    const seen = new Set<string>();
    for (const [deviceId, conn] of Object.entries(connections.connections ?? {})) {
      seen.add(deviceId);
      const inBytes = Number(conn.inBytesTotal ?? 0);
      const outBytes = Number(conn.outBytesTotal ?? 0);
      const previous = this.samples.get(deviceId);
      const lastRate = this.rates.get(deviceId) ?? { inBps: 0, outBps: 0 };
      let inInstant = 0;
      let outInstant = 0;
      // A negative delta means the connection was re-established and counters restarted.
      let inReset = false;
      let outReset = false;
      if (conn.connected && previous && nowMs > previous.at) {
        const dt = (nowMs - previous.at) / 1000;
        if (Number.isFinite(inBytes) && inBytes < previous.inBytes) inReset = true;
        else if (Number.isFinite(inBytes)) inInstant = (inBytes - previous.inBytes) / dt;
        if (Number.isFinite(outBytes) && outBytes < previous.outBytes) outReset = true;
        else if (Number.isFinite(outBytes)) outInstant = (outBytes - previous.outBytes) / dt;
      }
      this.rates.set(deviceId, {
        inBps: inReset ? 0 : smoothRate(lastRate.inBps, inInstant, conn.connected === true),
        outBps: outReset ? 0 : smoothRate(lastRate.outBps, outInstant, conn.connected === true),
      });
      this.samples.set(deviceId, { inBytes, outBytes, at: nowMs });
    }
    for (const deviceId of [...this.samples.keys()]) {
      if (!seen.has(deviceId)) {
        this.samples.delete(deviceId);
        this.rates.delete(deviceId);
      }
    }
  }

  get(deviceId: string): PeerTransferRate | undefined {
    return this.rates.get(deviceId);
  }

  reset(): void {
    this.samples.clear();
    this.rates.clear();
  }
}

function smoothRate(previous: number, instant: number, connected: boolean): number {
  if (!connected) return 0;
  if (instant <= 0) return previous > 2048 ? previous * 0.3 : 0;
  return previous > 0 ? previous * 0.35 + instant * 0.65 : instant;
}

export interface TaskRatePeer {
  deviceId: string;
  connected: boolean;
}

export interface TaskRateTarget {
  status: string;
  needBytes: number;
  peers: TaskRatePeer[];
  downloadBps: number;
  uploadBps: number;
}

/**
 * Assigns connection-level throughput to syncing tasks. When several syncing tasks share
 * one peer, that peer's rate is split in proportion to each task's pending bytes.
 */
export function assignTaskTransferSpeeds<T extends TaskRateTarget>(
  tasks: T[],
  getRate: (deviceId: string) => PeerTransferRate | undefined,
): void {
  const weights = new Map<string, number>();
  const counts = new Map<string, number>();
  for (const task of tasks) {
    if (task.status !== 'syncing') continue;
    for (const peer of task.peers) {
      if (!peer.connected) continue;
      weights.set(peer.deviceId, (weights.get(peer.deviceId) ?? 0) + Math.max(0, task.needBytes));
      counts.set(peer.deviceId, (counts.get(peer.deviceId) ?? 0) + 1);
    }
  }
  for (const task of tasks) {
    let down = 0;
    let up = 0;
    if (task.status === 'syncing') {
      for (const peer of task.peers) {
        if (!peer.connected) continue;
        const rate = getRate(peer.deviceId);
        if (!rate) continue;
        const totalWeight = weights.get(peer.deviceId) ?? 0;
        const share = totalWeight > 0
          ? Math.max(0, task.needBytes) / totalWeight
          : 1 / Math.max(1, counts.get(peer.deviceId) ?? 1);
        down += rate.inBps * share;
        up += rate.outBps * share;
      }
    }
    task.downloadBps = down >= 512 ? Math.round(down) : 0;
    task.uploadBps = up >= 512 ? Math.round(up) : 0;
  }
}
