/**
 * An in-memory stand-in for the serial port.
 *
 * Deliberately awkward on purpose: it can deliver a capture in arbitrary
 * chunks, inject noise, drop bytes, go silent, and fail to open. Those are the
 * conditions a LIN bus in a vehicle actually produces, and the framer's job is
 * to survive them.
 *
 * Like the real transport it has no write method - see src/serial.ts.
 */

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCapture } from '../src/capture/format.js';
import type { PortOptions, SerialLike } from '../src/serial.js';

export interface FakePortOptions {
  /** Bytes to deliver once open. */
  bytes?: Uint8Array | number[];
  /** Deliver a committed fixture by name, without the `.lin` suffix. */
  fixture?: string;
  /**
   * How to split the stream. A number gives fixed-size chunks; 'as-recorded'
   * uses the fixture's own chunk boundaries; 'random' varies them.
   */
  chunking?: number | 'as-recorded' | { random: number };
  /** Milliseconds between chunks. Zero delivers everything in one go. */
  intervalMs?: number;
  /** Fail the open call with this error. */
  openError?: Error;
  /** Emit an error once open. */
  errorAfterOpen?: Error;
  /**
   * Complete the open asynchronously, this many milliseconds later - as a USB
   * adapter does. Like the real serialport, `isOpen` stays false until then,
   * which is the window a close() can land in.
   */
  openDelayMs?: number;
}

export class FakePort extends EventEmitter implements SerialLike {
  isOpen = false;
  /** Options the port was constructed with, so tests can assert on them. */
  readonly openOptions: PortOptions;
  /** Chunks still waiting to be delivered. */
  private queue: Uint8Array[] = [];
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    portOptions: PortOptions,
    private readonly fake: FakePortOptions = {},
  ) {
    super();
    this.openOptions = portOptions;
    this.queue = chunksFor(fake);
  }

  open(cb?: (err: Error | null) => void): void {
    if (this.fake.openError) {
      cb?.(this.fake.openError);
      return;
    }
    const complete = () => {
      this.isOpen = true;
      cb?.(null);
      if (this.fake.errorAfterOpen) {
        queueMicrotask(() => this.emit('error', this.fake.errorAfterOpen));
      }
      const interval = this.fake.intervalMs ?? 0;
      if (interval === 0) {
        queueMicrotask(() => this.flushAll());
      } else {
        this.timer = setInterval(() => this.deliverOne(), interval);
      }
    };
    if (this.fake.openDelayMs) setTimeout(complete, this.fake.openDelayMs);
    else complete();
  }

  close(cb?: (err: Error | null) => void): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.isOpen = false;
    cb?.(null);
    queueMicrotask(() => this.emit('close'));
  }

  /** Deliver everything still queued, right now - unless the port has closed meanwhile. */
  flushAll(): void {
    // deliverOne() returns without dequeuing when the port is closed, so a
    // close that lands between open and this flush would otherwise spin here
    // forever - a synchronous hang that no test timeout can interrupt.
    while (this.isOpen && this.queue.length > 0) this.deliverOne();
  }

  /** Deliver the next chunk, if the port is open. */
  deliverOne(): void {
    if (!this.isOpen) return;
    const chunk = this.queue.shift();
    if (!chunk) {
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    this.emit('data', Buffer.from(chunk));
  }

  /** Push extra bytes at any time, e.g. to simulate noise arriving. */
  inject(bytes: Uint8Array | number[]): void {
    this.emit('data', Buffer.from(Uint8Array.from(bytes)));
  }

  get pending(): number {
    return this.queue.length;
  }

  /** Simulate the cable being pulled. */
  disconnect(): void {
    this.isOpen = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.emit('close');
  }
}

function fixtureBytes(name: string): { bytes: Uint8Array; chunks: Uint8Array[] } {
  const text = readFileSync(join(__dirname, 'fixtures', `${name}.lin`), 'utf8');
  const { events } = parseCapture(text);
  const chunks = events
    .filter((e) => e.kind === 'rx')
    .map((e) => (e as { bytes: Uint8Array }).bytes);
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, chunks };
}

function chunksFor(options: FakePortOptions): Uint8Array[] {
  let bytes: Uint8Array;
  let recorded: Uint8Array[] | undefined;

  if (options.fixture) {
    const loaded = fixtureBytes(options.fixture);
    bytes = loaded.bytes;
    recorded = loaded.chunks;
  } else {
    bytes = Uint8Array.from(options.bytes ?? []);
  }

  const chunking = options.chunking ?? 'as-recorded';
  if (chunking === 'as-recorded') return recorded ?? (bytes.length ? [bytes] : []);

  if (typeof chunking === 'number') {
    const out: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += chunking) out.push(bytes.slice(i, i + chunking));
    return out;
  }

  let state = chunking.random >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
  const out: Uint8Array[] = [];
  let i = 0;
  while (i < bytes.length) {
    const size = 1 + Math.floor(next() * 13);
    out.push(bytes.slice(i, i + size));
    i += size;
  }
  return out;
}

/**
 * Install a factory producing FakePorts, and collect them so a test can assert
 * on how the port was opened and push bytes into it.
 */
export function fakePortFactory(fake: FakePortOptions = {}): {
  factory: (options: PortOptions) => SerialLike;
  ports: FakePort[];
} {
  const ports: FakePort[] = [];
  return {
    factory: (options: PortOptions) => {
      const port = new FakePort(options, fake);
      ports.push(port);
      return port;
    },
    ports,
  };
}
