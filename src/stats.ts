/**
 * Statistics over a decoded capture.
 *
 * Two of these matter more than the rest.
 *
 * The **response latency** histogram measures the gap between a frame header
 * arriving and the first byte of its data field. For frames a slave publishes -
 * 0x18 and 0x3D - that gap is how long the slave took to answer, which is the
 * number that decides whether a Node-RED node can ever do this job itself. At
 * 9600 baud the budget is around 5 ms, and the real iNet box on the bus is the
 * reference: whatever it achieves is what we would have to match.
 *
 * The **discarded bytes** counter separates "nothing is arriving" from "only
 * garbage is arriving". Those have completely different causes - a dead bus
 * versus wrong wiring or the wrong baud rate - and look identical from a single
 * read() that returns nothing.
 *
 * Pure: everything enters through push(), timestamps included.
 */

import type { LinEvent } from './lin/framer.js';
import { LIN_ID } from './lin/pid.js';
import { PROBE_UNANSWERED_IDS } from './lin/framer.js';
import type { TrumaEvent } from './truma/decoder.js';

/** Buckets in milliseconds; the last bucket catches everything above. */
export const LATENCY_BUCKETS_MS: readonly number[] = [0.5, 1, 2, 3, 5, 8, 12, 20, 50];

/** Buckets for the gap between consecutive frames, in milliseconds. */
/**
 * How many individual samples a histogram keeps for percentile calculation.
 * Ten thousand is ample for a stable estimate and costs well under a megabyte.
 */
export const MAX_RETAINED_SAMPLES = 10_000;

export const GAP_BUCKETS_MS: readonly number[] = [10, 25, 50, 100, 250, 500, 1000, 5000, 15000];

export class Histogram {
  readonly counts: number[];
  private sum = 0;
  private min = Number.POSITIVE_INFINITY;
  private max = Number.NEGATIVE_INFINITY;
  private n = 0;
  /**
   * Retained samples, for exact percentiles. Capped, because a node left
   * running in a vehicle feeds this for weeks: at the observed slot rate an
   * uncapped array grows by roughly 200 MiB a week and eventually exhausts a
   * Raspberry Pi. Past the cap, samples are kept by reservoir sampling so the
   * distribution stays representative rather than frozen at startup.
   */
  private samples: number[] = [];
  private sorted?: number[];

  constructor(readonly buckets: readonly number[]) {
    this.counts = new Array(buckets.length + 1).fill(0);
  }

  add(value: number): void {
    let i = this.buckets.findIndex((edge) => value <= edge);
    if (i === -1) i = this.buckets.length;
    this.counts[i] = (this.counts[i] ?? 0) + 1;
    this.sum += value;
    this.n += 1;
    if (value < this.min) this.min = value;
    if (value > this.max) this.max = value;
    this.sorted = undefined;

    if (this.samples.length < MAX_RETAINED_SAMPLES) {
      this.samples.push(value);
      return;
    }
    // Reservoir sampling: each of the n samples seen so far has an equal
    // chance of being among those retained.
    const slot = Math.floor(Math.random() * this.n);
    if (slot < MAX_RETAINED_SAMPLES) this.samples[slot] = value;
  }

  get count(): number {
    return this.n;
  }

  /** How many individual samples are retained for percentile calculation. */
  get retained(): number {
    return this.samples.length;
  }

  get mean(): number | null {
    return this.n === 0 ? null : this.sum / this.n;
  }

  get minimum(): number | null {
    return this.n === 0 ? null : this.min;
  }

  get maximum(): number | null {
    return this.n === 0 ? null : this.max;
  }

  /** Nearest-rank percentile, 0..100. */
  percentile(p: number): number | null {
    if (this.n === 0) return null;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const index = Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
    );
    return sorted[index]!;
  }

  /** Bucket labels paired with their counts, for rendering. */
  entries(): { label: string; count: number }[] {
    return this.counts.map((count, i) => ({
      label: i < this.buckets.length ? `<=${this.buckets[i]}` : `>${this.buckets.at(-1)}`,
      count,
    }));
  }
}

export interface PerIdStats {
  frames: number;
  checksumBad: number;
  unanswered: number;
}

export class CaptureStats {
  /** Keyed by six-bit frame id. */
  readonly byId = new Map<number, PerIdStats>();
  readonly latency = new Histogram(LATENCY_BUCKETS_MS);
  readonly gap = new Histogram(GAP_BUCKETS_MS);

  bytesDiscarded = 0;
  discardEvents = 0;
  framesTotal = 0;
  checksumBad = 0;
  checksumPythonOnly = 0;
  unansweredTotal = 0;
  parityRejects = 0;

  statusBuffers = 0;
  statusBufferChecksumBad = 0;
  displayFrames = 0;
  serviceMessages = 0;
  transportProblems = 0;

  firstTMs: number | null = null;
  lastTMs: number | null = null;

  private lastFrameTMs: number | null = null;

  private forId(id: number): PerIdStats {
    let entry = this.byId.get(id);
    if (!entry) {
      entry = { frames: 0, checksumBad: 0, unanswered: 0 };
      this.byId.set(id, entry);
    }
    return entry;
  }

  private mark(tMs: number): void {
    if (this.firstTMs === null) this.firstTMs = tMs;
    this.lastTMs = tMs;
  }

  /** Feed the LIN-level events. */
  pushLin(events: Iterable<LinEvent>): void {
    for (const event of events) {
      this.mark(event.tMs);
      switch (event.kind) {
        case 'frame': {
          const entry = this.forId(event.id);
          entry.frames += 1;
          this.framesTotal += 1;
          if (!event.checksumOk) {
            entry.checksumBad += 1;
            this.checksumBad += 1;
          }
          if (event.checksumPythonOnly) this.checksumPythonOnly += 1;

          // Only meaningful for frames a slave publishes: for a master-published
          // frame the master sends header and data back to back, so the figure
          // would just measure our own read scheduling.
          if (PROBE_UNANSWERED_IDS.includes(event.id) && event.id !== LIN_ID.TP_MASTER_TO_SLAVE) {
            this.latency.add(event.dataStartTMs - event.headerTMs);
          }

          if (this.lastFrameTMs !== null) this.gap.add(event.headerTMs - this.lastFrameTMs);
          this.lastFrameTMs = event.tMs;
          break;
        }
        case 'unanswered-header': {
          this.forId(event.id).unanswered += 1;
          this.unansweredTotal += 1;
          if (this.lastFrameTMs !== null) this.gap.add(event.headerTMs - this.lastFrameTMs);
          this.lastFrameTMs = event.tMs;
          break;
        }
        case 'discarded':
          this.bytesDiscarded += event.bytes.length;
          this.discardEvents += 1;
          if (event.reason === 'parity') this.parityRejects += 1;
          break;
      }
    }
  }

  /** Feed the Truma-level events. */
  pushTruma(events: Iterable<TrumaEvent>): void {
    for (const event of events) {
      switch (event.kind) {
        case 'status-buffer':
          this.statusBuffers += 1;
          if (!event.buffer.checksumOk) this.statusBufferChecksumBad += 1;
          break;
        case 'display':
          this.displayFrames += 1;
          break;
        case 'service':
          this.serviceMessages += 1;
          break;
        case 'problem':
          if (event.reason === 'transport' || event.reason === 'status-buffer') {
            this.transportProblems += 1;
          }
          break;
      }
    }
  }

  get durationMs(): number | null {
    if (this.firstTMs === null || this.lastTMs === null) return null;
    return this.lastTMs - this.firstTMs;
  }

  /** Frames and unanswered headers per second - the bus's slot rate. */
  get framesPerSecond(): number | null {
    const duration = this.durationMs;
    if (duration === null || duration <= 0) return null;
    return ((this.framesTotal + this.unansweredTotal) / duration) * 1000;
  }

  get checksumErrorRate(): number | null {
    return this.framesTotal === 0 ? null : this.checksumBad / this.framesTotal;
  }
}

function fmt(value: number | null, digits = 2, unit = ''): string {
  return value === null ? '-' : `${value.toFixed(digits)}${unit}`;
}

function renderHistogram(title: string, h: Histogram, unit: string): string[] {
  if (h.count === 0) return [`${title}: no samples`];
  const lines = [
    `${title}: n=${h.count} min=${fmt(h.minimum, 2, unit)} mean=${fmt(h.mean, 2, unit)} ` +
      `p50=${fmt(h.percentile(50), 2, unit)} p99=${fmt(h.percentile(99), 2, unit)} ` +
      `max=${fmt(h.maximum, 2, unit)}`,
  ];
  const widest = Math.max(...h.counts);
  for (const { label, count } of h.entries()) {
    if (count === 0) continue;
    const bar = '#'.repeat(Math.max(1, Math.round((count / widest) * 30)));
    lines.push(`    ${label.padStart(8)} ${count.toString().padStart(6)}  ${bar}`);
  }
  return lines;
}

const ID_NAMES: Readonly<Record<number, string>> = {
  [LIN_ID.AC_CHANGE]: 'air conditioning, on change',
  [LIN_ID.AC_STATUS]: 'air conditioning status',
  [LIN_ID.DATA_PENDING]: 'data pending',
  [LIN_ID.DISPLAY_0]: 'display 0',
  [LIN_ID.DISPLAY_1]: 'display 1',
  [LIN_ID.DISPLAY_2]: 'display 2',
  [LIN_ID.TP_MASTER_TO_SLAVE]: 'transport, master to slave',
  [LIN_ID.TP_SLAVE_TO_MASTER]: 'transport, slave to master',
};

/** A human-readable report, as the CLI prints it. */
export function renderStats(stats: CaptureStats): string {
  const lines: string[] = [];
  const duration = stats.durationMs;

  lines.push('Bus');
  lines.push(`  duration           ${fmt(duration === null ? null : duration / 1000, 1, ' s')}`);
  lines.push(`  frames             ${stats.framesTotal}`);
  lines.push(`  unanswered headers ${stats.unansweredTotal}`);
  lines.push(`  slot rate          ${fmt(stats.framesPerSecond, 1, '/s')}`);
  lines.push(
    `  checksum errors    ${stats.checksumBad}` +
      (stats.checksumErrorRate === null ? '' : ` (${(stats.checksumErrorRate * 100).toFixed(2)}%)`),
  );
  if (stats.checksumPythonOnly > 0) {
    // Expected to be zero forever; if it is not, the note in checksum.ts about
    // the divergence being unreachable is wrong and wants revisiting.
    lines.push(`  checksums matching only inetbox.py's variant: ${stats.checksumPythonOnly}`);
  }
  lines.push(`  discarded bytes    ${stats.bytesDiscarded} in ${stats.discardEvents} run(s)`);
  lines.push(`  parity rejects     ${stats.parityRejects}`);

  lines.push('');
  lines.push('Frames by id');
  const ids = [...stats.byId.keys()].sort((a, b) => a - b);
  if (ids.length === 0) lines.push('  none');
  for (const id of ids) {
    const entry = stats.byId.get(id)!;
    const name = ID_NAMES[id] ?? 'unknown id';
    lines.push(
      `  0x${id.toString(16).padStart(2, '0')} ${name.padEnd(28)} ` +
        `${entry.frames.toString().padStart(6)} frames` +
        (entry.unanswered ? `, ${entry.unanswered} unanswered` : '') +
        (entry.checksumBad ? `, ${entry.checksumBad} bad checksum` : ''),
    );
  }

  lines.push('');
  lines.push('Truma layer');
  lines.push(`  display frames     ${stats.displayFrames}`);
  lines.push(`  status buffers     ${stats.statusBuffers}`);
  lines.push(`  buffer checksum errors ${stats.statusBufferChecksumBad}`);
  lines.push(`  service messages   ${stats.serviceMessages}`);
  lines.push(`  transport problems ${stats.transportProblems}`);

  lines.push('');
  lines.push(...renderHistogram('Slave response latency', stats.latency, ' ms'));
  lines.push('');
  lines.push(...renderHistogram('Gap between frames', stats.gap, ' ms'));

  return lines.join('\n');
}
