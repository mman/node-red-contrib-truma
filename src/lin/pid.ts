/**
 * LIN protected identifier (PID) handling.
 *
 * A LIN frame header is BREAK, SYNC (0x55), then the protected identifier: the
 * low six bits are the frame ID, the top two are parity over those bits.
 * Because we cannot see the break condition itself (see framer.ts), a valid
 * sync byte followed by a parity-valid PID is what we use to declare sync - so
 * the parity check here is load-bearing, not a nicety.
 */

/** Frame IDs seen between a Truma CP Plus and an iNet box. */
export const LIN_ID = {
  /**
   * Air conditioning, sent only in bursts when something changes. Carries the
   * same setpoint, fan speed and mode as AC_STATUS.
   */
  AC_CHANGE: 0x08,
  /** Air conditioning status, broadcast continuously. */
  AC_STATUS: 0x17,
  /** Data-pending flag: bit 0 of the answer says "the iNet box has an update ready". */
  DATA_PENDING: 0x18,
  /** Display snapshots, broadcast by the CP Plus; read-only. */
  DISPLAY_0: 0x20,
  DISPLAY_1: 0x21,
  DISPLAY_2: 0x22,
  /** Diagnostic transport layer, master to slave. */
  TP_MASTER_TO_SLAVE: 0x3c,
  /** Diagnostic transport layer, slave to master. */
  TP_SLAVE_TO_MASTER: 0x3d,
} as const;

/** Every frame ID we expect to see; anything else is reported as unknown. */
export const KNOWN_IDS: readonly number[] = Object.values(LIN_ID);

/**
 * Parity bits for a six-bit frame ID, as the two high bits of the PID byte.
 *
 *   P0 = ID0 ^ ID1 ^ ID2 ^ ID4
 *   P1 = !(ID1 ^ ID3 ^ ID4 ^ ID5)
 */
export function pidParity(id: number): number {
  const bit = (n: number) => (id >> n) & 1;
  const p0 = bit(0) ^ bit(1) ^ bit(2) ^ bit(4);
  const p1 = 1 - (bit(1) ^ bit(3) ^ bit(4) ^ bit(5));
  return (p1 << 7) | (p0 << 6);
}

/** The on-the-wire PID byte for a six-bit frame ID. */
export function rawPid(id: number): number {
  return (id & 0x3f) | pidParity(id & 0x3f);
}

/**
 * Validate a PID byte and return the six-bit frame ID, or undefined if the
 * parity does not check out. Returning undefined rather than throwing matters:
 * the framer calls this on every 0x55 it finds while hunting for sync, and a
 * coincidental 0x55 inside a data field is an expected, non-exceptional event.
 */
export function validatePid(byte: number): number | undefined {
  const id = byte & 0x3f;
  return pidParity(id) === (byte & 0xc0) ? id : undefined;
}

/**
 * Precomputed PID bytes for the IDs we care about. These exact values appear in
 * the LIN-logger captures that WomoLIN and inetbox.py were built from, so they
 * double as a test oracle for pidParity().
 */
export const RAW_PID: Readonly<Record<number, number>> = {
  0x18: 0xd8,
  0x20: 0x20,
  0x21: 0x61,
  0x22: 0xe2,
  0x3c: 0x3c,
  0x3d: 0x7d,
};
