/**
 * Owns the serial port and turns it into a stream of LIN and Truma events.
 *
 * Receive-only. See the note in serial.ts about why that is enforced by the
 * interface rather than by discipline.
 *
 * Two watchdogs live here, both learned from inetbox.py's experience:
 *
 *  - A silent bus and a serial port that has quietly stopped delivering bytes
 *    are indistinguishable from in here: reads simply return nothing in both
 *    cases, without ever raising. Only the length of the silence separates
 *    them, so that is tracked and reported. The CP Plus pauses while idle and
 *    gaps of ten seconds are normal, so the threshold sits well above that.
 *  - Bytes that could not be framed are summarised separately, because "nothing
 *    is arriving" and "only garbage is arriving" have completely different
 *    causes - a dead bus versus wrong wiring or the wrong baud rate.
 *
 * Reconnection policy deliberately does not live here. The bus reports that the
 * port closed; deciding whether and when to try again belongs to the node or
 * the CLI, which know whether anyone still wants the data.
 */

import { EventEmitter } from 'node:events';
import { LinFramer, type LinEvent } from './lin/framer.js';
import { createPort, type PortOptions, type SerialLike } from './serial.js';
import { TrumaDecoder, type TrumaEvent } from './truma/decoder.js';

/** Log a warning after this long with no bytes at all. */
export const SILENCE_WARN_MS = 30_000;
/** Repeat the warning at most this often while the silence continues. */
export const SILENCE_REPEAT_MS = 60_000;

/** How often to summarise bytes that could not be framed. */
export const DISCARD_REPORT_MS = 10_000;
/**
 * Below this many bytes in a reporting window, stay quiet. A few stray bytes
 * after a resync are normal and reporting them would be noise.
 */
export const DISCARD_REPORT_MIN_BYTES = 64;

/**
 * How long a header may wait for a data field before the framer is asked to
 * settle it as unanswered. Comfortably longer than a frame takes at 9600 baud
 * (about 18 ms) so a merely slow slave is never mistaken for a silent one.
 */
export const IDLE_FLUSH_MS = 100;

export interface LinBusOptions extends PortOptions {
  /** Injected clock, so tests do not have to wait. Defaults to monotonic ms. */
  now?: () => number;
  /** Injected timer, so tests can drive the watchdogs. */
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
  clearTimer?: (handle: unknown) => void;
  silenceWarnMs?: number;
  discardReportMs?: number;
  idleFlushMs?: number;
  /**
   * How to obtain the port. The default is the receive-only port; the worker
   * that emulates the iNet box passes in a writable one, which this class
   * still treats as read-only - it only ever listens.
   */
  openPort?: (options: PortOptions) => SerialLike;
}

export interface LinBusEvents {
  /** Raw chunk as it arrived, for the capture writer. */
  chunk: [Uint8Array, number];
  lin: [LinEvent[]];
  truma: [TrumaEvent[]];
  silence: [{ forMs: number; recovered: boolean }];
  discarded: [{ bytes: number; runs: number; windowMs: number }];
  open: [];
  close: [];
  error: [Error];
}

function monotonicMs(): number {
  return Number(process.hrtime.bigint() / 1000n) / 1000;
}

// Merged with the typed-event interface at the bottom of this file; see the
// comment there for why that is safe here.
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class LinBus extends EventEmitter {
  readonly framer = new LinFramer();
  readonly decoder = new TrumaDecoder();

  private port?: SerialLike;
  private closing = false;
  /**
   * Settles once an in-flight open() has finished, including any port close
   * the open path performs itself. close() waits on it; see open() for why.
   */
  private opening?: Promise<void>;
  private readonly now: () => number;
  private readonly options: LinBusOptions;

  private startedAt = 0;
  private lastRxAt: number | null = null;
  private silenceWarnedAt: number | null = null;

  private discardWindowStart = 0;
  private discardBytes = 0;
  private discardRuns = 0;

  private idleTimer?: ReturnType<NonNullable<LinBusOptions['setTimer']>>;
  private watchdogTimer?: ReturnType<NonNullable<LinBusOptions['setTimer']>>;

  constructor(options: LinBusOptions) {
    super();
    this.options = options;
    this.now = options.now ?? monotonicMs;
    // Events are taken from the framer eagerly rather than from push()'s
    // return value, so that everything framed ahead of a header has been
    // handled - decoded, and seen by a slave - before the header hook fires.
    // For a listener the order is the same either way.
    this.framer.onEvents = (events) => this.handleLin(events);
  }

  /** Milliseconds since the capture started; the capture file's time base. */
  elapsedMs(): number {
    return this.now() - this.startedAt;
  }

  /** Milliseconds since the last byte, or null if none has ever arrived. */
  silenceMs(): number | null {
    return this.lastRxAt === null ? null : this.now() - this.lastRxAt;
  }

  get isOpen(): boolean {
    return this.port?.isOpen ?? false;
  }

  async open(): Promise<void> {
    if (this.port) throw new Error('bus is already open');
    this.closing = false;
    this.startedAt = this.now();
    this.discardWindowStart = this.startedAt;

    const port = (this.options.openPort ?? createPort)(this.options);
    this.port = port;

    port.on('data', (chunk: Buffer | Uint8Array) => this.onData(chunk));
    port.on('error', (err: Error) => this.emit('error', err));
    port.on('close', () => {
      this.port = undefined;
      this.stopTimers();
      if (!this.closing) this.emit('close');
    });

    // Opening is not instant - a USB adapter takes tens of milliseconds - and
    // close() can be called in the gap. serialport reports isOpen false until
    // the open completes, so a close() that merely checked isOpen would skip
    // port.close() and the device would stay held by this process for good:
    // every later open fails EBUSY, and the orphaned port keeps delivering
    // data into a node that has been torn down. So the open path checks for a
    // close that landed meanwhile and releases the port itself.
    const inFlight = (async () => {
      try {
        await new Promise<void>((resolve, reject) => {
          port.open((err) => (err ? reject(err) : resolve()));
        });
      } catch (err) {
        if (this.port === port) this.port = undefined;
        throw err;
      }
      if (this.closing || this.port !== port) {
        await new Promise<void>((resolve) => port.close(() => resolve()));
        throw new Error('bus closed while the port was opening');
      }
    })();
    this.opening = inFlight.catch(() => undefined);
    try {
      await inFlight;
    } finally {
      this.opening = undefined;
    }

    this.startWatchdog();
    this.emit('open');
  }

  async close(): Promise<void> {
    this.closing = true;
    this.stopTimers();
    const port = this.port;
    this.port = undefined;
    if (this.opening) {
      // The open path sees `closing` once the port's callback fires, closes
      // the port, and settles `opening` only after that - so the port really
      // is released by the time this returns.
      await this.opening;
      return;
    }
    if (!port) return;
    await new Promise<void>((resolve) => {
      if (!port.isOpen) return resolve();
      port.close(() => resolve());
    });
  }

  private onData(chunk: Buffer | Uint8Array): void {
    const bytes = chunk instanceof Uint8Array ? chunk : Uint8Array.from(chunk);
    if (bytes.length === 0) return;
    const tMs = this.elapsedMs();

    const wasSilent = this.silenceWarnedAt !== null;
    const silenceFor = this.silenceMs();
    this.lastRxAt = this.now();
    if (wasSilent) {
      // Report the recovery too: a gap that healed by itself is otherwise
      // indistinguishable in a log from one that never did, and the length of
      // the gap is the interesting part.
      this.silenceWarnedAt = null;
      this.emit('silence', { forMs: silenceFor ?? 0, recovered: true });
    }

    this.emit('chunk', bytes, tMs);

    const linEvents = this.framer.push(bytes, tMs);
    this.handleLin(linEvents);
    this.armIdleFlush();
  }

  private handleLin(linEvents: LinEvent[]): void {
    for (const event of linEvents) {
      if (event.kind === 'discarded') {
        this.discardBytes += event.bytes.length;
        this.discardRuns += 1;
      }
    }
    if (linEvents.length > 0) {
      this.emit('lin', linEvents);
      const trumaEvents = this.decoder.push(linEvents);
      if (trumaEvents.length > 0) this.emit('truma', trumaEvents);
    }
    this.reportDiscards();
  }

  /**
   * Ask the framer to settle a header whose data field never came, once the bus
   * has been quiet for a moment. Without this, the last poll of a burst waits
   * for the next one - which on an idle CP Plus can be ten seconds away.
   */
  private armIdleFlush(): void {
    const setTimer = this.options.setTimer ?? setTimeoutHandle;
    const clearTimer = this.options.clearTimer ?? clearTimeoutHandle;
    if (this.idleTimer) clearTimer(this.idleTimer);
    if (this.framer.pending === 0) {
      this.idleTimer = undefined;
      return;
    }
    this.idleTimer = setTimer(() => {
      this.idleTimer = undefined;
      this.handleLin(this.framer.flushIdle(this.elapsedMs()));
    }, this.options.idleFlushMs ?? IDLE_FLUSH_MS);
    this.idleTimer?.unref?.();
  }

  private startWatchdog(): void {
    const setTimer = this.options.setTimer ?? setTimeoutHandle;
    const tick = () => {
      this.checkSilence();
      this.reportDiscards();
      if (this.port) {
        this.watchdogTimer = setTimer(tick, 1000);
        this.watchdogTimer?.unref?.();
      }
    };
    this.watchdogTimer = setTimer(tick, 1000);
    this.watchdogTimer?.unref?.();
  }

  private stopTimers(): void {
    const clearTimer = this.options.clearTimer ?? clearTimeoutHandle;
    if (this.idleTimer) clearTimer(this.idleTimer);
    if (this.watchdogTimer) clearTimer(this.watchdogTimer);
    this.idleTimer = undefined;
    this.watchdogTimer = undefined;
  }

  /** Public so the CLI and the node can run it on their own schedule. */
  checkSilence(): void {
    const warnMs = this.options.silenceWarnMs ?? SILENCE_WARN_MS;
    // Before the first byte, measure from when the port opened: a bus that
    // never said anything is the most important case to report.
    const since = this.lastRxAt ?? this.startedAt;
    const forMs = this.now() - since;
    if (forMs < warnMs) return;
    if (this.silenceWarnedAt !== null && this.now() - this.silenceWarnedAt < SILENCE_REPEAT_MS) {
      return;
    }
    this.silenceWarnedAt = this.now();
    this.emit('silence', { forMs, recovered: false });
  }

  private reportDiscards(): void {
    const windowMs = this.options.discardReportMs ?? DISCARD_REPORT_MS;
    const elapsed = this.now() - this.discardWindowStart;
    if (elapsed < windowMs) return;
    const bytes = this.discardBytes;
    const runs = this.discardRuns;
    this.discardWindowStart = this.now();
    this.discardBytes = 0;
    this.discardRuns = 0;
    if (bytes < DISCARD_REPORT_MIN_BYTES) return;
    this.emit('discarded', { bytes, runs, windowMs: elapsed });
  }
}

function setTimeoutHandle(fn: () => void, ms: number): { unref?: () => void } {
  return setTimeout(fn, ms);
}

function clearTimeoutHandle(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

/*
 * Give the inherited emitter methods the event names and payloads from
 * LinBusEvents, so a typo in an event name is a compile error rather than a
 * listener that silently never fires. Declaration merging is flagged as unsafe
 * in general because an interface can promise members the class does not have;
 * here it only narrows on/once/emit, all of which EventEmitter does provide.
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export declare interface LinBus {
  on<K extends keyof LinBusEvents>(event: K, listener: (...args: LinBusEvents[K]) => void): this;
  once<K extends keyof LinBusEvents>(event: K, listener: (...args: LinBusEvents[K]) => void): this;
  emit<K extends keyof LinBusEvents>(event: K, ...args: LinBusEvents[K]): boolean;
}
