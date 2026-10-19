/**
 * The serial port with a write path: the one widening of `SerialLike` that
 * serial.ts promises will be a visible, reviewable change.
 *
 * Only the worker that emulates the iNet box may import this module - an
 * eslint rule enforces it - so the node's passive mode, the CLI's sniff and
 * capture commands, and everything under src/lin and src/truma remain unable
 * to transmit by construction, not by discipline. The port is opened with an
 * exclusive lock so that a second process cannot also answer as the box.
 */

import { LIN_BAUD_RATE, type PortOptions, type SerialLike } from './serial.js';

/** A serial port that can also transmit. The write is non-blocking; see drain(). */
export interface WritableSerialLike extends SerialLike {
  write(data: Uint8Array, cb?: (err: Error | null | undefined) => void): boolean;
  /** Resolves once everything written has left the operating system's buffer. */
  drain(cb?: (err: Error | null) => void): void;
  /** Discard whatever has been received but not read, and written but not sent. */
  flush(cb?: (err: Error | null) => void): void;
}

export type WritablePortFactory = (options: PortOptions) => WritableSerialLike;

function defaultFactory(options: PortOptions): WritableSerialLike {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SerialPort } = require('serialport') as typeof import('serialport');
  return new SerialPort({
    path: options.path,
    baudRate: options.baudRate ?? LIN_BAUD_RATE,
    dataBits: 8,
    parity: 'none',
    stopBits: 1,
    autoOpen: false,
    // Nobody else may hold the device while something is answering as the
    // iNet box: two writers on one LIN line corrupt each other's frames.
    lock: true,
    ...(process.platform === 'linux' && (options.lowLatency ?? true) ? { lowLatency: true } : {}),
  }) as unknown as WritableSerialLike;
}

let factory: WritablePortFactory | undefined;

/** Test seam: replace the writable port implementation. */
export function setWritablePortFactory(next: WritablePortFactory | undefined): void {
  factory = next;
}

export function createWritablePort(options: PortOptions): WritableSerialLike {
  return (factory ?? defaultFactory)(options);
}
