import { describe, expect, it } from 'vitest';
import {
  checksumFor,
  checksumKindFor,
  classicChecksum,
  enhancedChecksum,
  pythonCompatChecksum,
  sumWithCarry,
} from '../src/lin/checksum.js';
import { LIN_ID, rawPid } from '../src/lin/pid.js';
import { hex } from './helpers.js';

describe('classicChecksum', () => {
  // Both frames are taken verbatim from the LIN-logger sample in the
  // inetbox.py README, including the checksum the logger itself recorded, so
  // these are real frames off a real bus rather than constructed cases.
  it('matches a logged "Read by Identifier" request', () => {
    expect(classicChecksum(hex('7f 06 b2 00 17 46 00 1f'))).toBe(0x4b);
  });

  it('matches a logged diagnostic frame', () => {
    expect(classicChecksum(hex('01 06 b8 40 03 00 00 ff'))).toBe(0xfc);
  });

  it('is the inversion of the sum with carry', () => {
    const data = hex('01 02 03 04 05 06 07 08');
    expect(classicChecksum(data)).toBe(~sumWithCarry(data) & 0xff);
  });
});

describe('sumWithCarry', () => {
  it('folds the carry back in rather than truncating', () => {
    // 0xFF + 0x02 = 0x101; the carry comes back as 1, giving 2.
    expect(sumWithCarry([0xff, 0x02])).toBe(2);
  });

  it('leaves a total of exactly 255 alone', () => {
    expect(sumWithCarry([0xff])).toBe(0xff);
    expect(sumWithCarry([0x80, 0x7f])).toBe(0xff);
  });

  it('is zero only for an all-zero input', () => {
    expect(sumWithCarry([])).toBe(0);
    expect(sumWithCarry([0, 0, 0])).toBe(0);
  });
});

describe('checksumKindFor', () => {
  it('uses the classic form for the diagnostic frames only', () => {
    expect(checksumKindFor(LIN_ID.TP_MASTER_TO_SLAVE)).toBe('classic');
    expect(checksumKindFor(LIN_ID.TP_SLAVE_TO_MASTER)).toBe('classic');
    for (const id of [LIN_ID.DATA_PENDING, LIN_ID.DISPLAY_0, LIN_ID.DISPLAY_1, LIN_ID.DISPLAY_2]) {
      expect(checksumKindFor(id)).toBe('enhanced');
    }
  });
});

describe('checksumFor', () => {
  it('includes the protected identifier for an enhanced frame', () => {
    const data = hex('1a 0b 0b 00 00 01 04 20');
    const pid = rawPid(LIN_ID.DISPLAY_0);
    expect(checksumFor(LIN_ID.DISPLAY_0, pid, data)).toBe(enhancedChecksum(pid, data));
    expect(checksumFor(LIN_ID.DISPLAY_0, pid, data)).not.toBe(classicChecksum(data));
  });

  it('excludes the protected identifier for a diagnostic frame', () => {
    const data = hex('7f 06 b2 00 17 46 00 1f');
    const pid = rawPid(LIN_ID.TP_MASTER_TO_SLAVE);
    expect(checksumFor(LIN_ID.TP_MASTER_TO_SLAVE, pid, data)).toBe(0x4b);
  });
});

describe('pythonCompatChecksum', () => {
  it('agrees with the standard for every input except an all-zero field', () => {
    // Exhaustive over pairs plus the logged frames: the only divergence should
    // be a total of exactly zero, which needs an all-zero data field.
    const divergent: number[][] = [];
    for (let a = 0; a < 256; a += 1) {
      for (let b = 0; b < 256; b += 1) {
        if (pythonCompatChecksum([a, b]) !== classicChecksum([a, b])) divergent.push([a, b]);
      }
    }
    expect(divergent).toEqual([[0, 0]]);
  });

  it('returns 0x00 where the standard says 0xFF for an all-zero field', () => {
    expect(classicChecksum([0, 0, 0, 0, 0, 0, 0, 0])).toBe(0xff);
    expect(pythonCompatChecksum([0, 0, 0, 0, 0, 0, 0, 0])).toBe(0x00);
  });

  it('is unreachable for an enhanced frame, because the PID is never zero', () => {
    // Any valid PID byte is non-zero for the ids we handle, so the sum can
    // never be zero and the divergence cannot be hit.
    for (const id of [LIN_ID.DATA_PENDING, LIN_ID.DISPLAY_0, LIN_ID.DISPLAY_1, LIN_ID.DISPLAY_2]) {
      const pid = rawPid(id);
      expect(pid).not.toBe(0);
      const zeros = [0, 0, 0, 0, 0, 0, 0, 0];
      expect(pythonCompatChecksum([pid, ...zeros])).toBe(enhancedChecksum(pid, zeros));
    }
  });
});
