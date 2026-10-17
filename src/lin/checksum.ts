/**
 * LIN frame checksums.
 *
 * The checksum is the inverted eight-bit sum with carry. Which bytes it covers
 * depends on the frame ID: the diagnostic frames 0x3C and 0x3D always use the
 * "classic" form over the data bytes alone, every other frame uses the
 * "enhanced" form that also includes the protected identifier.
 */

import { LIN_ID } from './pid.js';

export type ChecksumKind = 'classic' | 'enhanced';

/**
 * Eight-bit sum with carry: whenever the running total overflows a byte, the
 * carry is added back in. Equivalently, arithmetic modulo 255 - except that a
 * total of exactly 255 stays 255 rather than folding to 0, which is why this is
 * written as an explicit fold rather than `% 255`.
 */
export function sumWithCarry(bytes: Iterable<number>): number {
  let sum = 0;
  for (const b of bytes) {
    sum += b & 0xff;
    if (sum > 0xff) sum -= 0xff;
  }
  return sum;
}

/** Checksum over the data bytes only. Used by frame IDs 0x3C and 0x3D. */
export function classicChecksum(data: Iterable<number>): number {
  return ~sumWithCarry(data) & 0xff;
}

/** Checksum over the protected identifier followed by the data bytes. */
export function enhancedChecksum(pidByte: number, data: Iterable<number>): number {
  return ~sumWithCarry([pidByte & 0xff, ...data]) & 0xff;
}

/** Which checksum form a given six-bit frame ID uses. */
export function checksumKindFor(id: number): ChecksumKind {
  return id === LIN_ID.TP_MASTER_TO_SLAVE || id === LIN_ID.TP_SLAVE_TO_MASTER
    ? 'classic'
    : 'enhanced';
}

/** Compute the expected checksum for a frame, picking the form from its ID. */
export function checksumFor(id: number, pidByte: number, data: Iterable<number>): number {
  return checksumKindFor(id) === 'classic'
    ? classicChecksum(data)
    : enhancedChecksum(pidByte, data);
}

/**
 * The checksum as inetbox.py computes it (`inetbox/tools.py`), kept so that a
 * mismatch can be re-checked against it and counted separately.
 *
 * That implementation uses `(sum + b) % 0xFF` and then maps a result of 0xFF
 * back to 0, which reproduces proper sum-with-carry for every input except a
 * total of exactly zero: there the standard says the checksum is 0xFF and this
 * says 0x00. Reaching that case needs an all-zero data field with a classic
 * checksum, i.e. a diagnostic frame addressed to NAD 0 - not a legal frame. The
 * divergence is therefore expected to be unreachable, and the counter in
 * stats.ts exists to confirm that empirically rather than by assertion.
 */
export function pythonCompatChecksum(bytes: Iterable<number>): number {
  let sum = 0;
  for (const b of bytes) sum = (sum + (b & 0xff)) % 0xff;
  const cs = ~sum & 0xff;
  return cs === 0xff ? 0 : cs;
}
