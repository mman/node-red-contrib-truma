/**
 * Appends a `.lin` capture to disk.
 *
 * Writes as it goes rather than buffering, so a capture interrupted by Ctrl-C
 * or a lost power supply still yields everything recorded up to that point -
 * which, in a vehicle, is a realistic way for a capture to end.
 *
 * Also samples the event loop delay periodically and records it as a `! loop`
 * line. That is what lets a reviewer tell a gap on the bus from a gap caused by
 * this process being busy, and it is the measurement that decides whether the
 * timing-critical half of this project can live in a Node-RED flow at all.
 */

import { createWriteStream, type WriteStream } from 'node:fs';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { formatEvent, formatHeader, type CaptureEvent } from './format.js';

export interface CaptureWriterOptions {
  path: string;
  /** Header fields, written before any data. */
  fields?: Record<string, string | number | undefined>;
  /** Stop recording once this many bytes of payload have been written. */
  maxBytes?: number;
  /** How often to sample event loop delay. Zero disables it. */
  loopSampleMs?: number;
  /**
   * Called when the underlying stream fails - a missing directory, a full or
   * read-only card, an I/O error mid-capture. Without a listener Node emits an
   * unhandled 'error' event, which in Node-RED is an uncaughtException that
   * takes the whole instance down.
   */
  onError?: (err: Error) => void;
}

export class CaptureWriter {
  private readonly stream: WriteStream;
  private readonly loopHistogram?: IntervalHistogram;
  private loopTimer?: ReturnType<typeof setInterval>;
  private closed = false;
  /** Set once the stream has failed; no further writes are attempted. */
  private failed?: Error;
  /** Timestamp of the most recent event, used to place generated notes. */
  private lastTMs = 0;

  /** Payload bytes recorded, not counting the text overhead. */
  bytesRecorded = 0;
  /** True once maxBytes stopped the capture early. */
  truncated = false;

  constructor(private readonly options: CaptureWriterOptions) {
    this.stream = createWriteStream(options.path, { flags: 'w' });
    this.stream.on('error', (err: Error) => {
      // Stop writing rather than keep throwing, and let the caller decide what
      // to do. A capture is a diagnostic; losing it must never take the
      // process with it.
      this.failed = err;
      this.closed = true;
      options.onError?.(err);
    });
    this.writeLines(formatHeader(options.fields ?? {}));

    const sampleMs = options.loopSampleMs ?? 1000;
    if (sampleMs > 0) {
      this.loopHistogram = monitorEventLoopDelay({ resolution: 1 });
      this.loopHistogram.enable();
      this.loopTimer = setInterval(() => this.sampleLoop(), sampleMs);
      this.loopTimer.unref();
    }
  }

  /** True once the byte limit has been reached and data is being dropped. */
  get isFull(): boolean {
    return this.options.maxBytes !== undefined && this.bytesRecorded >= this.options.maxBytes;
  }

  write(event: CaptureEvent): void {
    if (this.closed) return;
    this.lastTMs = event.tMs;
    if (event.kind !== 'event') {
      if (this.isFull) {
        this.truncated = true;
        return;
      }
      this.bytesRecorded += event.bytes.length;
    }
    this.writeLines(formatEvent(event));
  }

  /** Record a diagnostic line. */
  note(tMs: number, text: string): void {
    this.write({ kind: 'event', tMs, text });
  }

  private sampleLoop(): void {
    const h = this.loopHistogram;
    if (!h || this.closed) return;
    const ms = (ns: number) => (ns / 1e6).toFixed(1);
    this.note(this.lastTMs, `loop mean=${ms(h.mean)} p99=${ms(h.percentile(99))} max=${ms(h.max)}`);
    h.reset();
  }

  private writeLines(lines: string[]): void {
    if (lines.length === 0) return;
    this.stream.write(`${lines.join('\n')}\n`);
  }

  /** The error that stopped this capture, if any. */
  get error(): Error | undefined {
    return this.failed;
  }

  async close(): Promise<void> {
    if (this.loopTimer) clearInterval(this.loopTimer);
    this.loopHistogram?.disable();
    if (this.closed) {
      // Already closed, or stopped by a stream error. Release the handle
      // without writing anything further.
      this.closed = true;
      await new Promise<void>((resolve) => this.stream.end(() => resolve()));
      return;
    }
    this.closed = true;
    if (this.truncated) {
      this.stream.write(`# truncated: stopped at the ${this.options.maxBytes}-byte limit\n`);
    }
    await new Promise<void>((resolve, reject) => {
      this.stream.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  }
}
