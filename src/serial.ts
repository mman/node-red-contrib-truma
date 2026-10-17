/**
 * The serial port, behind a narrow interface so that everything above it can be
 * tested without a real one.
 *
 * Note what `SerialLike` does NOT have: any way to write. That is deliberate
 * and it is a safety property, not an oversight. A real Truma iNet box sits on
 * this bus at node address 0x03, and a second device answering the same address
 * would collide with it and corrupt frames - possibly leaving the CP Plus
 * confused about a gas appliance. While the only goal is to observe, the code
 * should not merely choose not to transmit; it should be unable to. Adding
 * transmission later means widening this interface, which is a visible,
 * reviewable change rather than a one-line slip.
 *
 * Wire the transceiver with its TX pin unconnected as well. Belt and braces.
 */

import type { EventEmitter } from 'node:events';

/** The bus runs at 9600 baud, 8N1. */
export const LIN_BAUD_RATE = 9600;

/**
 * The minimum we need from a serial port, and nothing more.
 *
 * Receiving happens through the inherited `on('data', ...)`.
 */
export interface SerialLike extends EventEmitter {
  readonly isOpen: boolean;
  open(cb?: (err: Error | null) => void): void;
  close(cb?: (err: Error | null) => void): void;
}

export interface PortOptions {
  path: string;
  baudRate?: number;
  /**
   * Ask the driver for low-latency reads. Only meaningful on Linux, where it
   * sets ASYNC_LOW_LATENCY - worth having on a Raspberry Pi, and essential on a
   * USB adapter whose default 16 ms latency timer would otherwise coalesce
   * whole frames together and destroy any chance of measuring response timing.
   */
  lowLatency?: boolean;
}

export type PortFactory = (options: PortOptions) => SerialLike;

function defaultFactory(options: PortOptions): SerialLike {
  // Required lazily so that the native binding stays out of unit tests, and so
  // that a failure to load it produces a clear message at open time rather than
  // at import time.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SerialPort } = require('serialport') as typeof import('serialport');
  return new SerialPort({
    path: options.path,
    baudRate: options.baudRate ?? LIN_BAUD_RATE,
    dataBits: 8,
    parity: 'none',
    stopBits: 1,
    autoOpen: false,
    // Only Linux accepts this option; passing it elsewhere would be rejected.
    ...(process.platform === 'linux' && (options.lowLatency ?? true) ? { lowLatency: true } : {}),
  }) as unknown as SerialLike;
}

let portFactory: PortFactory | undefined;

/** Test seam: replace the serial port implementation. */
export function setPortFactory(factory: PortFactory | undefined): void {
  portFactory = factory;
}

export function createPort(options: PortOptions): SerialLike {
  return (portFactory ?? defaultFactory)(options);
}

/** List the serial ports the system knows about, for diagnostics. */
export async function listPorts(): Promise<{ path: string; manufacturer?: string }[]> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { SerialPort } = require('serialport') as typeof import('serialport');
  const ports = await SerialPort.list();
  return ports.map((p) => ({ path: p.path, manufacturer: p.manufacturer }));
}
