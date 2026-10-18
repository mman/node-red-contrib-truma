import { describe, expect, it } from 'vitest';
import { replay, type ReplayStep } from '../src/replay.js';
import { CaptureStats, Histogram, MAX_RETAINED_SAMPLES } from '../src/stats.js';
import { LIN_ID } from '../src/lin/pid.js';
import type { CaptureEvent } from '../src/capture/format.js';
import { pacedCapture, sessionBytes, wireFrame, wireHeader } from './session.js';
import { hex } from './helpers.js';

const SESSION = pacedCapture(sessionBytes());

/** Everything but the timing, so differently chunked replays compare equal. */
const shape = (events: unknown[]) =>
  JSON.stringify(events, (key, value) =>
    key === 'tMs' || key === 'headerTMs' || key === 'dataStartTMs'
      ? undefined
      : value instanceof Uint8Array
        ? Array.from(value)
        : value,
  );

describe('replay', () => {
  it('decodes a capture to the state the bus was carrying', () => {
    const result = replay(SESSION);
    expect(result.state.settings.targetTempRoom).toBe(21.5);
    expect(result.trumaEvents.filter((e) => e.kind === 'status-buffer')).toHaveLength(3);
    expect(result.pendingBytes).toBe(0);
  });

  it('produces the same events for every re-chunking', () => {
    const asRecorded = replay(SESSION);
    const reference = shape(asRecorded.linEvents);
    const modes = [
      { mode: 'fixed' as const, size: 1 },
      { mode: 'fixed' as const, size: 3 },
      { mode: 'fixed' as const, size: 64 },
      { mode: 'random' as const, seed: 1 },
      { mode: 'random' as const, seed: 4242 },
    ];
    for (const rechunk of modes) {
      const result = replay(SESSION, { rechunk });
      expect(shape(result.linEvents), JSON.stringify(rechunk)).toBe(reference);
      // Equal output proves nothing if the re-chunking silently did not
      // happen, so check that it did: the same bytes, in a different number
      // of chunks than the capture recorded.
      expect(result.bytesIn, JSON.stringify(rechunk)).toBe(asRecorded.bytesIn);
      expect(result.chunksIn, JSON.stringify(rechunk)).not.toBe(asRecorded.chunksIn);
    }
    expect(replay(SESSION, { rechunk: { mode: 'fixed', size: 1 } }).chunksIn).toBe(
      asRecorded.bytesIn,
    );
  });

  it('carries each byte’s own timestamp across new chunk boundaries', () => {
    // Re-chunking must not reattribute bytes to the wrong moment, or any
    // timing taken from a replay would be meaningless.
    // Break and sync in the first recorded chunk at t=100; the identifier and
    // everything after it at t=200. Re-chunked in threes, the first new chunk
    // is `00 55 7d` and straddles the recorded boundary - so if the replay
    // stamped a whole chunk with its first byte's time, the identifier would
    // read 100. It arrived at 200, and must say so.
    const events: CaptureEvent[] = [
      { kind: 'rx', tMs: 100, bytes: hex('00 55') },
      { kind: 'rx', tMs: 200, bytes: hex('7d 03 06 f2 17 46 00 1f 00 87') },
    ];
    const frameIn = (rechunk?: { mode: 'fixed'; size: number }) => {
      const found = replay(events, rechunk ? { rechunk } : {}).linEvents.find(
        (e) => e.kind === 'frame',
      )!;
      if (found.kind !== 'frame') throw new Error('unreachable');
      return found;
    };
    expect(frameIn().headerTMs).toBe(200);
    expect(frameIn({ mode: 'fixed', size: 3 }).headerTMs).toBe(200);
    expect(frameIn({ mode: 'fixed', size: 3 }).dataStartTMs).toBe(200);
    expect(frameIn({ mode: 'fixed', size: 1 }).headerTMs).toBe(200);
  });

  it('ignores transmitted bytes, which were never input to us', () => {
    const events: CaptureEvent[] = [
      {
        kind: 'tx',
        tMs: 0,
        bytes: Uint8Array.from(wireFrame(LIN_ID.DISPLAY_0, new Uint8Array(8))),
      },
    ];
    expect(replay(events).linEvents).toEqual([]);
  });

  it('passes the capture’s own diagnostic lines through', () => {
    const events: CaptureEvent[] = [
      { kind: 'event', tMs: 5, text: 'loop mean=0.4 p99=1.8' },
      ...SESSION,
    ];
    const result = replay(events);
    expect(result.notes).toEqual([{ tMs: 5, text: 'loop mean=0.4 p99=1.8' }]);
  });

  it('reports each framed event with what the decoder made of it', () => {
    const steps: ReplayStep[] = [];
    replay(SESSION, { onStep: (step) => steps.push(step) });
    expect(steps.length).toBeGreaterThan(20);
    const buffer = steps.find((s) => s.truma.some((e) => e.kind === 'status-buffer'));
    expect(buffer?.lin.kind).toBe('frame');
  });

  it('settles a trailing unanswered header by default', () => {
    const events = pacedCapture(wireHeader(LIN_ID.TP_SLAVE_TO_MASTER));
    const result = replay(events);
    expect(result.linEvents).toMatchObject([
      { kind: 'unanswered-header', id: LIN_ID.TP_SLAVE_TO_MASTER },
    ]);
    expect(result.pendingBytes).toBe(0);
  });

  it('can be told to leave a trailing header pending', () => {
    const events = pacedCapture(wireHeader(LIN_ID.TP_SLAVE_TO_MASTER));
    const result = replay(events, { flushAtEnd: false });
    expect(result.linEvents).toEqual([]);
    expect(result.pendingBytes).toBe(2);
  });

  it('handles an empty capture', () => {
    const result = replay([]);
    expect(result.linEvents).toEqual([]);
    expect(result.state.meta.settingsKnown).toBe(false);
  });
});

describe('Histogram', () => {
  it('reports nothing for no samples', () => {
    const h = new Histogram([1, 2]);
    expect(h.count).toBe(0);
    expect(h.mean).toBeNull();
    expect(h.percentile(99)).toBeNull();
    expect(h.minimum).toBeNull();
    expect(h.maximum).toBeNull();
  });

  it('places samples in the right buckets, with an overflow bucket', () => {
    const h = new Histogram([1, 5]);
    for (const v of [0.5, 1, 2, 5, 6, 100]) h.add(v);
    expect(h.entries()).toEqual([
      { label: '<=1', count: 2 },
      { label: '<=5', count: 2 },
      { label: '>5', count: 2 },
    ]);
  });

  it('computes exact percentiles rather than interpolating', () => {
    const h = new Histogram([10]);
    for (let i = 1; i <= 100; i += 1) h.add(i);
    expect(h.percentile(50)).toBe(50);
    expect(h.percentile(99)).toBe(99);
    expect(h.percentile(100)).toBe(100);
    expect(h.mean).toBeCloseTo(50.5, 5);
    expect(h.minimum).toBe(1);
    expect(h.maximum).toBe(100);
  });
});

describe('CaptureStats', () => {
  it('counts frames per id and the whole bus', () => {
    const { stats } = replay(SESSION);
    expect(stats.framesTotal).toBeGreaterThan(20);
    expect(stats.unansweredTotal).toBe(1);
    expect(stats.byId.get(LIN_ID.DISPLAY_0)).toMatchObject({ frames: 1, checksumBad: 0 });
    expect(stats.byId.get(LIN_ID.TP_SLAVE_TO_MASTER)?.unanswered).toBe(1);
  });

  it('counts the Truma layer separately', () => {
    const { stats } = replay(SESSION);
    expect(stats.statusBuffers).toBe(3);
    expect(stats.statusBufferChecksumBad).toBe(0);
    expect(stats.displayFrames).toBe(3);
    expect(stats.serviceMessages).toBe(8);
    expect(stats.transportProblems).toBe(0);
  });

  it('never reports a checksum matching only inetbox.py’s variant', () => {
    // The note in checksum.ts claims that divergence is unreachable in
    // practice. This is the assertion that would catch it if it were wrong.
    expect(replay(SESSION).stats.checksumPythonOnly).toBe(0);
  });

  it('measures response latency only for frames a slave publishes', () => {
    // The gap between a header and its data field is the slave's response
    // time. For a master-published frame it would just be our own read
    // scheduling, so 0x3C is excluded.
    const events: CaptureEvent[] = [
      { kind: 'rx', tMs: 0, bytes: hex('00 55 7d') },
      { kind: 'rx', tMs: 4, bytes: hex('03 06 f2 17 46 00 1f 00 87') },
      { kind: 'rx', tMs: 10, bytes: hex('00 55 3c') },
      { kind: 'rx', tMs: 30, bytes: hex('7f 06 b2 00 17 46 00 1f 4b') },
    ];
    const { stats } = replay(events);
    expect(stats.latency.count).toBe(1);
    expect(stats.latency.maximum).toBe(4);
  });

  it('reports the slot rate and the checksum error rate', () => {
    const { stats } = replay(SESSION);
    expect(stats.framesPerSecond).toBeGreaterThan(10);
    expect(stats.checksumErrorRate).toBe(0);
    expect(stats.durationMs).toBeGreaterThan(0);
  });

  it('has no rates to report for an empty capture', () => {
    const stats = new CaptureStats();
    expect(stats.durationMs).toBeNull();
    expect(stats.framesPerSecond).toBeNull();
    expect(stats.checksumErrorRate).toBeNull();
  });
});

describe('Histogram memory, for a node left running for weeks', () => {
  it('bounds the samples it retains', () => {
    // Unbounded, this grew by roughly 200 MiB a week at the observed slot rate
    // and eventually exhausted a Raspberry Pi.
    const h = new Histogram([1, 10]);
    for (let i = 0; i < MAX_RETAINED_SAMPLES * 3; i += 1) h.add(i % 100);
    expect(h.count).toBe(MAX_RETAINED_SAMPLES * 3);
    expect(h.retained).toBeLessThanOrEqual(MAX_RETAINED_SAMPLES);
  });

  it('still reports exact counts, min, max and mean once capped', () => {
    // Only the percentiles become estimates; everything derived from the
    // running totals stays exact.
    const h = new Histogram([50]);
    for (let i = 1; i <= MAX_RETAINED_SAMPLES * 2; i += 1) h.add(i);
    expect(h.minimum).toBe(1);
    expect(h.maximum).toBe(MAX_RETAINED_SAMPLES * 2);
    expect(h.mean).toBeCloseTo((MAX_RETAINED_SAMPLES * 2 + 1) / 2, 5);
    expect(h.counts.reduce((a, b) => a + b, 0)).toBe(MAX_RETAINED_SAMPLES * 2);
  });

  it('keeps percentiles exact below the cap', () => {
    const h = new Histogram([10]);
    for (let i = 1; i <= 100; i += 1) h.add(i);
    expect(h.percentile(50)).toBe(50);
    expect(h.percentile(99)).toBe(99);
  });
});
