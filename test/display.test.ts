import { describe, expect, it } from 'vitest';
import { LIN_ID } from '../src/lin/pid.js';
import { decodeDisplayFrame, isDisplayFrame, packTempPair } from '../src/truma/display.js';
import { tempToCode } from '../src/truma/conversions.js';
import { hex } from './helpers.js';

/** Build a 0x20 or 0x21 frame carrying a pair of temperatures. */
function tempPairFrame(first: number | null, second: number | null, rest: number[]): Uint8Array {
  const packed = packTempPair(tempToCode(first), tempToCode(second));
  return Uint8Array.from([...packed, ...rest]);
}

describe('isDisplayFrame', () => {
  it('covers 0x20 through 0x22 and nothing else', () => {
    expect([0x20, 0x21, 0x22].every(isDisplayFrame)).toBe(true);
    expect([LIN_ID.DATA_PENDING, LIN_ID.TP_MASTER_TO_SLAVE, 0x19, 0x23].some(isDisplayFrame)).toBe(
      false,
    );
  });
});

describe('packTempPair', () => {
  it('inverts the twelve-bit unpacking for every representable pair', () => {
    for (let first = 0; first < 0x1000; first += 37) {
      for (let second = 0; second < 0x1000; second += 53) {
        const data = Uint8Array.from([...packTempPair(first, second), 0, 0, 0, 0, 0]);
        const got = decodeDisplayFrame(LIN_ID.DISPLAY_1, data)!;
        // Compare against the scaling applied to the code we packed in: if the
        // nibble packing were wrong, the two would disagree.
        const expected = (code: number) =>
          code === 0 || code === 0xaaa ? null : Math.round((code / 10 - 273) * 10) / 10;
        expect(got.currentTempRoom, `first=${first}`).toBe(expected(first));
        expect(got.currentTempWater, `second=${second}`).toBe(expected(second));
      }
    }
  });
});

describe('decodeDisplayFrame 0x20', () => {
  it('reads the setpoints and the energy selection', () => {
    const data = tempPairFrame(21.5, 60, [0xfa, 0x09, 0x23, 0xaa, 0xbb]);
    const got = decodeDisplayFrame(LIN_ID.DISPLAY_0, data)!;
    expect(got.targetTempRoom).toBe(21.5);
    expect(got.targetTempWater).toBe(60);
    expect(got.energyMix).toMatchObject({ code: 0xfa, label: 'gas/mix', known: true });
    expect(got.energyMode).toMatchObject({ code: 0x09, label: 'mix/electricity 1' });
    // The low nibble is the energy mode, the high nibble the vent mode.
    expect(got.energyMode2).toMatchObject({ code: 0x3, label: 'gas/electricity' });
    expect(got.ventMode).toMatchObject({ code: 0x2, label: 'vent 2' });
  });

  it('keeps the bytes nobody has identified', () => {
    const data = tempPairFrame(21.5, 60, [0x00, 0x00, 0x00, 0xaa, 0xbb]);
    const got = decodeDisplayFrame(LIN_ID.DISPLAY_0, data)!;
    expect(got.unknown).toEqual({ frame_20_byte_6: 0xaa, frame_20_byte_7: 0xbb });
  });

  it('reports an off setpoint as null rather than a nonsense temperature', () => {
    const data = tempPairFrame(null, null, [0, 0, 0, 0, 0]);
    const got = decodeDisplayFrame(LIN_ID.DISPLAY_0, data)!;
    expect(got.targetTempRoom).toBeNull();
    expect(got.targetTempWater).toBeNull();
  });

  it('labels an unrecognised code without discarding it', () => {
    const data = tempPairFrame(21.5, 60, [0x77, 0x00, 0x00, 0, 0]);
    const got = decodeDisplayFrame(LIN_ID.DISPLAY_0, data)!;
    expect(got.energyMix).toEqual({ code: 0x77, label: 'unknown (0x77)', known: false });
  });
});

describe('decodeDisplayFrame 0x21', () => {
  it('reads the measured temperatures and the vent status', () => {
    const data = tempPairFrame(19, 42.5, [0x11, 0x22, 0x22, 0x33, 0x44]);
    const got = decodeDisplayFrame(LIN_ID.DISPLAY_1, data)!;
    expect(got.currentTempRoom).toBe(19);
    expect(got.currentTempWater).toBe(42.5);
    // Byte 5 is two nibbles, not one enumeration: 0x22 is level 2 and state
    // "on", not the single "on + airvent" code inetbox.py's table implies.
    expect(got.ventOrOperatingLevel).toMatchObject({ code: 0x2, label: 'level 2' });
    expect(got.ventOrOperatingState).toMatchObject({ code: 0x2, label: 'on' });
    expect(got.unknown).toEqual({
      frame_21_byte_3: 0x11,
      frame_21_byte_4: 0x22,
      frame_21_byte_6: 0x33,
      frame_21_byte_7: 0x44,
    });
  });
});

describe('decodeDisplayFrame 0x22', () => {
  it('reads the supply voltage and the status bytes', () => {
    const got = decodeDisplayFrame(LIN_ID.DISPLAY_2, hex('85 f0 31 04 01 02 03 04'))!;
    expect(got.voltage).toBe(13.3); // 0x85 = 133 tenths of a volt
    expect(got.cpPlusDisplayStatus).toMatchObject({ code: 0xf0, label: 'heating on' });
    expect(got.heatingStatus).toMatchObject({ code: 0x31, label: 'boiler hot heating' });
    expect(got.heatingStatus2).toMatchObject({ code: 0x04, label: 'normal' });
    expect(got.unknown).toEqual({
      frame_22_byte_4: 0x01,
      frame_22_byte_5: 0x02,
      frame_22_byte_6: 0x03,
      frame_22_byte_7: 0x04,
    });
  });

  it('reports a plausible voltage for a resting lead-acid battery', () => {
    expect(decodeDisplayFrame(LIN_ID.DISPLAY_2, hex('80 00 00 00 00 00 00 00'))!.voltage).toBe(
      12.8,
    );
  });
});

describe('decodeDisplayFrame', () => {
  it('returns undefined for an id it does not handle', () => {
    expect(decodeDisplayFrame(LIN_ID.DATA_PENDING, new Uint8Array(8))).toBeUndefined();
  });

  it('returns undefined for a short frame rather than reading past the end', () => {
    expect(decodeDisplayFrame(LIN_ID.DISPLAY_0, new Uint8Array(4))).toBeUndefined();
  });
});
