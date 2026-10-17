import { describe, expect, it } from 'vitest';
import { LIN_ID, RAW_PID, pidParity, rawPid, validatePid } from '../src/lin/pid.js';

describe('rawPid', () => {
  it('reproduces the PID bytes observed in real LIN-logger captures', () => {
    // These are the raw PID bytes that appear in the WomoLIN/inetbox.py logs
    // for each frame ID, so they are an oracle for the parity formula rather
    // than a restatement of it.
    for (const [id, expected] of Object.entries(RAW_PID)) {
      expect(rawPid(Number(id)), `id 0x${Number(id).toString(16)}`).toBe(expected);
    }
  });

  it('leaves the low six bits untouched', () => {
    for (let id = 0; id < 0x40; id += 1) expect(rawPid(id) & 0x3f).toBe(id);
  });
});

describe('validatePid', () => {
  it('accepts every correctly protected identifier and recovers the id', () => {
    for (let id = 0; id < 0x40; id += 1) expect(validatePid(rawPid(id))).toBe(id);
  });

  it('rejects a byte whose parity bits are wrong', () => {
    for (let id = 0; id < 0x40; id += 1) {
      const good = rawPid(id);
      for (const flip of [0x40, 0x80, 0xc0]) {
        expect(validatePid(good ^ flip)).toBeUndefined();
      }
    }
  });

  it('rejects most random bytes, which is what makes it usable for syncing', () => {
    let accepted = 0;
    for (let b = 0; b < 256; b += 1) if (validatePid(b) !== undefined) accepted += 1;
    // Exactly one of the four parity combinations per id is valid.
    expect(accepted).toBe(64);
  });
});

describe('pidParity', () => {
  it('matches the LIN formulas P0 = ID0^ID1^ID2^ID4, P1 = !(ID1^ID3^ID4^ID5)', () => {
    for (let id = 0; id < 0x40; id += 1) {
      const bit = (n: number) => (id >> n) & 1;
      const p0 = bit(0) ^ bit(1) ^ bit(2) ^ bit(4);
      const p1 = 1 - (bit(1) ^ bit(3) ^ bit(4) ^ bit(5));
      expect(pidParity(id)).toBe((p1 << 7) | (p0 << 6));
    }
  });

  it('gives the diagnostic frame ids their documented PID bytes', () => {
    expect(rawPid(LIN_ID.TP_MASTER_TO_SLAVE)).toBe(0x3c);
    expect(rawPid(LIN_ID.TP_SLAVE_TO_MASTER)).toBe(0x7d);
  });
});
