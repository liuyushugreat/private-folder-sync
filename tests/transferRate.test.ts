import { describe, expect, it } from 'vitest';
import { PeerRateTracker, assignTaskTransferSpeeds, type TaskRateTarget } from '../src/main/core/transferRate';
import type { StConnections } from '../src/main/core/syncthingTypes';

function connections(inBytes: number, outBytes: number, connected = true): StConnections {
  return {
    connections: {
      PEER1: { connected, inBytesTotal: inBytes, outBytesTotal: outBytes },
    },
  };
}

describe('传输速率计算', () => {
  it('根据连接累计字节差值计算并平滑上传/下载速率', () => {
    const tracker = new PeerRateTracker();
    tracker.update(connections(0, 0), 1_000);
    expect(tracker.get('PEER1')?.inBps ?? 0).toBe(0);

    // 2 seconds later: 2 MB downloaded, 1 MB uploaded -> 1 MB/s and 0.5 MB/s.
    tracker.update(connections(2 * 1024 * 1024, 1024 * 1024), 3_000);
    expect(tracker.get('PEER1')?.inBps).toBeCloseTo(1024 * 1024, 0);
    expect(tracker.get('PEER1')?.outBps).toBeCloseTo(512 * 1024, 0);

    // Idle sample decays instead of freezing at the old rate.
    tracker.update(connections(2 * 1024 * 1024, 1024 * 1024), 5_000);
    const decayed = tracker.get('PEER1')!;
    expect(decayed.inBps).toBeLessThan(1024 * 1024 * 0.5);
    expect(decayed.outBps).toBeLessThan(512 * 1024 * 0.5);
  });

  it('断开或重连后计数归零时不出现负速率', () => {
    const tracker = new PeerRateTracker();
    tracker.update(connections(10 * 1024 * 1024, 5 * 1024 * 1024), 1_000);
    tracker.update(connections(12 * 1024 * 1024, 6 * 1024 * 1024), 3_000);
    expect(tracker.get('PEER1')!.inBps).toBeGreaterThan(0);

    tracker.update(connections(0, 0), 5_000);
    expect(tracker.get('PEER1')!.inBps).toBe(0);
    expect(tracker.get('PEER1')!.outBps).toBe(0);

    tracker.update(connections(1024 * 1024, 1024 * 1024), 7_000);
    expect(tracker.get('PEER1')!.inBps).toBeCloseTo(512 * 1024, 0);
    tracker.update(connections(1024 * 1024, 1024 * 1024, false), 9_000);
    expect(tracker.get('PEER1')!.inBps).toBe(0);
  });

  it('只给同步中的任务分配速率，并在多个任务共享设备时按待传字节分摊', () => {
    const rates = new Map([['PEER1', { inBps: 1000 * 1024, outBps: 200 * 1024 }]]);
    const tasks: TaskRateTarget[] = [
      { status: 'syncing', needBytes: 300, peers: [{ deviceId: 'PEER1', connected: true }], downloadBps: 0, uploadBps: 0 },
      { status: 'syncing', needBytes: 100, peers: [{ deviceId: 'PEER1', connected: true }], downloadBps: 0, uploadBps: 0 },
      { status: 'synced', needBytes: 0, peers: [{ deviceId: 'PEER1', connected: true }], downloadBps: 0, uploadBps: 0 },
    ];
    assignTaskTransferSpeeds(tasks, (id) => rates.get(id));
    expect(tasks[0].downloadBps).toBeCloseTo(750 * 1024, -1);
    expect(tasks[0].uploadBps).toBeCloseTo(150 * 1024, -1);
    expect(tasks[1].downloadBps).toBeCloseTo(250 * 1024, -1);
    expect(tasks[1].uploadBps).toBeCloseTo(50 * 1024, -1);
    expect(tasks[2].downloadBps).toBe(0);
    expect(tasks[2].uploadBps).toBe(0);
  });

  it('待传字节为零时在共享设备的同步任务间平均分摊', () => {
    const rates = new Map([['PEER1', { inBps: 100 * 1024, outBps: 0 }]]);
    const tasks: TaskRateTarget[] = [
      { status: 'syncing', needBytes: 0, peers: [{ deviceId: 'PEER1', connected: true }], downloadBps: 0, uploadBps: 0 },
      { status: 'syncing', needBytes: 0, peers: [{ deviceId: 'PEER1', connected: true }], downloadBps: 0, uploadBps: 0 },
    ];
    assignTaskTransferSpeeds(tasks, (id) => rates.get(id));
    expect(tasks[0].downloadBps).toBeCloseTo(50 * 1024, -1);
    expect(tasks[1].downloadBps).toBeCloseTo(50 * 1024, -1);
  });
});
