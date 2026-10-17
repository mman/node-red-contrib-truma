/**
 * The status buffers Truma exchanges over the transport layer.
 *
 * Layout, from inetbox.py's own worked example:
 *
 *   00 1e 00 00 22 ff ff ff 54 01 | 14 | 33 | 00 | 3c | <payload>
 *   \__________ preamble _______/   len  cid  cnt   cs
 *
 * The checksum covers everything from offset 8 of the preamble onward except
 * itself - that is, the last two preamble bytes, the length, the command id,
 * the counter, and the payload. Verified arithmetically against the documented
 * example, which checksums to 0x3C exactly as recorded there.
 *
 * inetbox.py never checks an incoming checksum (`# todo: check the checksum`).
 * We do, because a buffer that fails it is the clearest possible signal that
 * either the capture is damaged or our understanding of the layout is wrong.
 */

import { classicChecksum } from '../lin/checksum.js';
import { CID_COMMAND_COUNTER_ONLY, commandMatchFor, type CommandSpec } from './fields.js';

/** Constant prefix every status buffer begins with. */
export const STATUS_BUFFER_PREAMBLE = Uint8Array.from([
  0x00, 0x1e, 0x00, 0x00, 0x22, 0xff, 0xff, 0xff, 0x54, 0x01,
]);

/** Offset within the buffer where the checksum's coverage starts. */
export const CHECKSUM_COVERAGE_START = 8;

export const OFFSET_LENGTH = 10;
export const OFFSET_CID = 11;
export const OFFSET_COUNTER = 12;
export const OFFSET_CHECKSUM = 13;
export const OFFSET_PAYLOAD = 14;

/**
 * Length a buffer is padded to before being uploaded. inetbox.py pads to this
 * and the CP Plus has been observed to accept it; the padding is not covered by
 * any length field, so it is presumably ignored.
 */
export const UPLOAD_BUFFER_LENGTH = 38;

export interface StatusBuffer {
  /** Command id as carried in the buffer. */
  cid: number;
  /** Advertised payload length. */
  length: number;
  commandCounter: number;
  checksum: number;
  checksumOk: boolean;
  /** Checksum we calculated, for reporting a mismatch. */
  checksumExpected: number;
  /** Payload, trimmed to the advertised length. */
  payload: Uint8Array;
  /** The layout for this command id, when we have one. */
  spec?: CommandSpec;
  /**
   * Whether this is the full layout the CP Plus sends, or the shorter writable
   * form sent back to it. Absent when the layout is unknown.
   */
  form?: 'read' | 'write';
  /**
   * True for the buffer whose only job is to advance the command counter; it
   * carries no settings.
   */
  counterOnly: boolean;
  /** Set when the payload is shorter than the length field claims. */
  truncated: boolean;
}

export class StatusBufferError extends Error {
  constructor(
    message: string,
    readonly buffer: Uint8Array,
  ) {
    super(message);
    this.name = 'StatusBufferError';
  }
}

/** Bytes the checksum is computed over, for a given header and payload. */
function checksumInput(
  length: number,
  cid: number,
  counter: number,
  payload: Uint8Array,
): number[] {
  return [
    ...STATUS_BUFFER_PREAMBLE.subarray(CHECKSUM_COVERAGE_START),
    length,
    cid,
    counter,
    ...payload,
  ];
}

export function hasStatusBufferPreamble(buffer: Uint8Array): boolean {
  if (buffer.length < STATUS_BUFFER_PREAMBLE.length) return false;
  return STATUS_BUFFER_PREAMBLE.every((b, i) => buffer[i] === b);
}

export function decodeStatusBuffer(buffer: Uint8Array): StatusBuffer {
  if (!hasStatusBufferPreamble(buffer)) {
    throw new StatusBufferError('status buffer does not start with the expected preamble', buffer);
  }
  if (buffer.length < OFFSET_PAYLOAD) {
    throw new StatusBufferError(
      `status buffer too short for its header: ${buffer.length} bytes`,
      buffer,
    );
  }

  const length = buffer[OFFSET_LENGTH]!;
  const cid = buffer[OFFSET_CID]!;
  const commandCounter = buffer[OFFSET_COUNTER]!;
  const checksum = buffer[OFFSET_CHECKSUM]!;
  const available = buffer.length - OFFSET_PAYLOAD;
  const payload = buffer.subarray(OFFSET_PAYLOAD, OFFSET_PAYLOAD + Math.min(length, available));
  const checksumExpected = classicChecksum(checksumInput(length, cid, commandCounter, payload));
  const match = commandMatchFor(cid);

  return {
    cid,
    length,
    commandCounter,
    checksum,
    checksumOk: checksum === checksumExpected,
    checksumExpected,
    payload,
    spec: match?.spec,
    form: match?.form,
    counterOnly: cid === CID_COMMAND_COUNTER_ONLY,
    truncated: available < length,
  };
}

export interface EncodeStatusBufferOptions {
  /** Command id to write. For a settings write this is the spec's cidWrite. */
  cid: number;
  commandCounter: number;
  payload: Uint8Array;
  /** Pad to the upload length. On by default, as inetbox.py does. */
  pad?: boolean;
}

export function encodeStatusBuffer({
  cid,
  commandCounter,
  payload,
  pad = true,
}: EncodeStatusBufferOptions): Uint8Array {
  const length = payload.length;
  const checksum = classicChecksum(checksumInput(length, cid, commandCounter, payload));
  const body = [...STATUS_BUFFER_PREAMBLE, length, cid, commandCounter, checksum, ...payload];
  if (!pad || body.length >= UPLOAD_BUFFER_LENGTH) return Uint8Array.from(body);
  const out = new Uint8Array(UPLOAD_BUFFER_LENGTH);
  out.set(body);
  return out;
}

/** The counter wraps at 0xFF, matching inetbox.py's `% 0xFF`. */
export function nextCommandCounter(counter: number): number {
  return (counter + 1) % 0xff;
}
