import { describe, expect, it } from 'vitest';
import {
  ALL_COMMANDS,
  COMMAND_STATUS,
  COMMAND_TIMER,
  decodeFields,
  decodeFieldsToObject,
  encodeFields,
  encodeFieldsFull,
  fieldSize,
  isWritable,
  layoutOf,
  type FieldType,
} from '../src/truma/fields.js';
import {
  STATUS_BUFFER_PREAMBLE,
  UPLOAD_BUFFER_LENGTH,
  decodeStatusBuffer,
  encodeStatusBuffer,
  hasStatusBufferPreamble,
  nextCommandCounter,
} from '../src/truma/statusbuffer.js';
import { tempFromCode } from '../src/truma/conversions.js';
import { hex, toHex } from './helpers.js';

/**
 * The example status buffer documented in inetbox.py's own source, used here as
 * ground truth. Its recorded checksum is 0x3C, which is what pins down both the
 * layout and the checksum's coverage.
 */
const EXAMPLE = hex(
  '00 1e 00 00 22 ff ff ff 54 01 14 33 00 3c ' +
    '00 00 00 00 00 00 00 00 00 00 01 01 68 0b a6 0b 00 00 00 00 ' +
    '00 00 00 00',
);

describe('decodeStatusBuffer', () => {
  it('decodes the documented example and confirms its recorded checksum', () => {
    const got = decodeStatusBuffer(EXAMPLE);
    expect(got).toMatchObject({
      cid: 0x33,
      length: 0x14,
      commandCounter: 0x00,
      checksum: 0x3c,
      checksumExpected: 0x3c,
      checksumOk: true,
      counterOnly: false,
      truncated: false,
    });
    expect(got.spec).toBe(COMMAND_STATUS);
    expect(got.payload).toHaveLength(0x14);
  });

  it('reads the temperatures out of the example as plausible °C', () => {
    // This is the assertion that proves the fields are little-endian: read
    // big-endian, current_temp_water would come out as 2390 °C.
    const { payload } = decodeStatusBuffer(EXAMPLE);
    const fields = decodeFieldsToObject(COMMAND_STATUS, payload);
    expect(tempFromCode(fields.current_temp_water as number)).toBe(19);
    expect(tempFromCode(fields.current_temp_room as number)).toBe(25.2);
  });

  it('reads the example’s remaining fields', () => {
    const { payload } = decodeStatusBuffer(EXAMPLE);
    const fields = decodeFieldsToObject(COMMAND_STATUS, payload);
    expect(fields.target_temp_room).toBe(0x0000); // not set
    expect(tempFromCode(fields.target_temp_room as number)).toBeNull();
    expect(fields.heating_mode).toBe(0);
    expect(fields.el_power_level).toBe(0);
    expect(fields.energy_mix).toBe(1);
    expect(fields.operating_status).toBe(0);
    expect(toHex(fields.error_code as Uint8Array)).toBe('00 00');
  });

  it('rejects a buffer without the preamble', () => {
    expect(() => decodeStatusBuffer(hex('01 02 03 04 05 06 07 08 09 0a 0b 0c 0d 0e'))).toThrow(
      /preamble/,
    );
  });

  it('rejects a buffer too short to hold its header', () => {
    expect(() => decodeStatusBuffer(STATUS_BUFFER_PREAMBLE)).toThrow(/too short/);
  });

  it('reports a bad checksum rather than throwing', () => {
    const damaged = Uint8Array.from(EXAMPLE);
    damaged[13] = 0x00;
    const got = decodeStatusBuffer(damaged);
    expect(got.checksumOk).toBe(false);
    expect(got.checksumExpected).toBe(0x3c);
  });

  it('notices a payload shorter than the length field claims', () => {
    const short = EXAMPLE.slice(0, 20);
    const got = decodeStatusBuffer(short);
    expect(got.truncated).toBe(true);
    expect(got.payload).toHaveLength(6);
  });

  it('recognises the counter-only buffer', () => {
    const buf = encodeStatusBuffer({ cid: 0x0d, commandCounter: 7, payload: new Uint8Array(0) });
    const got = decodeStatusBuffer(buf);
    expect(got.counterOnly).toBe(true);
    expect(got.commandCounter).toBe(7);
    expect(got.checksumOk).toBe(true);
  });

  it('decodes a buffer for an unknown command id without a spec', () => {
    const buf = encodeStatusBuffer({ cid: 0x77, commandCounter: 1, payload: hex('01 02') });
    const got = decodeStatusBuffer(buf);
    expect(got.spec).toBeUndefined();
    expect(got.checksumOk).toBe(true);
  });
});

describe('encodeStatusBuffer', () => {
  it('round-trips through the decoder', () => {
    const payload = Uint8Array.from({ length: 12 }, (_, i) => i);
    const buf = encodeStatusBuffer({ cid: 0x32, commandCounter: 42, payload });
    const got = decodeStatusBuffer(buf);
    expect(got).toMatchObject({ cid: 0x32, commandCounter: 42, checksumOk: true, length: 12 });
    expect(toHex(got.payload)).toBe(toHex(payload));
  });

  it('pads to the length inetbox.py uploads', () => {
    const buf = encodeStatusBuffer({ cid: 0x32, commandCounter: 0, payload: new Uint8Array(12) });
    expect(buf).toHaveLength(UPLOAD_BUFFER_LENGTH);
  });

  it('reproduces the documented example byte for byte', () => {
    // Rebuilding the example from its own parts must give the example back,
    // which exercises the checksum in the writing direction too.
    const { payload, cid, commandCounter } = decodeStatusBuffer(EXAMPLE);
    const rebuilt = encodeStatusBuffer({ cid, commandCounter, payload });
    expect(toHex(rebuilt)).toBe(toHex(EXAMPLE));
  });

  it('can be told not to pad', () => {
    const buf = encodeStatusBuffer({
      cid: 0x32,
      commandCounter: 0,
      payload: new Uint8Array(2),
      pad: false,
    });
    expect(buf).toHaveLength(16);
  });
});

describe('hasStatusBufferPreamble', () => {
  it('is false for anything shorter than the preamble', () => {
    expect(hasStatusBufferPreamble(hex('00 1e 00'))).toBe(false);
  });

  it('is true for the example', () => {
    expect(hasStatusBufferPreamble(EXAMPLE)).toBe(true);
  });
});

describe('nextCommandCounter', () => {
  it('wraps at 0xFF, as inetbox.py does', () => {
    expect(nextCommandCounter(0)).toBe(1);
    expect(nextCommandCounter(0xfd)).toBe(0xfe);
    expect(nextCommandCounter(0xfe)).toBe(0);
  });
});

describe('field layouts', () => {
  it('gives the status command the length recorded in the example buffer', () => {
    // The example's length byte is 0x14, and the README describes a write as
    // "ID 0x0C, 0x32" - so these two numbers are independently attested.
    expect(COMMAND_STATUS.readLen).toBe(0x14);
    expect(COMMAND_STATUS.writeLen).toBe(0x0c);
    expect(COMMAND_STATUS.cidWrite).toBe(0x32);
  });

  /** Every byte of a form claimed by exactly one field or mirror. */
  const tiles = (
    fields: readonly {
      name: string;
      offset: number;
      type: FieldType;
      mirrors?: readonly number[];
    }[],
    length: number,
  ) => {
    const covered = new Array<string | undefined>(length).fill(undefined);
    for (const field of fields) {
      for (const offset of [field.offset, ...(field.mirrors ?? [])]) {
        for (let i = 0; i < fieldSize(field.type); i += 1) {
          expect(offset + i, `${field.name} runs past the end`).toBeLessThan(length);
          expect(covered[offset + i], `overlap at 0x${(offset + i).toString(16)}`).toBeUndefined();
          covered[offset + i] = field.name;
        }
      }
    }
    expect(
      covered.map((n, i) => (n ? null : i)).filter((i) => i !== null),
      'unclaimed offsets',
    ).toEqual([]);
  };

  for (const spec of ALL_COMMANDS) {
    describe(spec.name, () => {
      it('has fields that exactly tile its read length without overlapping', () => {
        tiles(spec.fields, spec.readLen);
      });

      it('has a write form that exactly tiles its write length', () => {
        // Where the write form is the read form's prefix, only the fields
        // within it belong to the write; the rest are read-only.
        tiles(
          layoutOf(spec, 'write').filter((f) => isWritable(spec, f)),
          spec.writeLen,
        );
      });

      it('writes cid - 1', () => {
        expect(spec.cidWrite).toBe(spec.cid - 1);
      });

      if (spec.writeFields) {
        it('has a write form of its own, of a length that tells it apart', () => {
          // The decoder infers the form from the length when not told.
          expect(spec.writeLen).not.toBe(spec.readLen);
          for (const field of spec.writeFields!) expect(isWritable(spec, field)).toBe(true);
          const writable = new Set(spec.writeFields!.map((f) => f.name));
          for (const field of spec.fields) {
            expect(isWritable(spec, field), field.name).toBe(writable.has(field.name));
          }
        });
      } else {
        it('has a writable prefix that ends on a field boundary', () => {
          for (const field of spec.fields) {
            const ends = field.offset + fieldSize(field.type);
            // A field must be wholly writable or wholly not; a field straddling
            // writeLen would mean the layout is wrong.
            if (field.offset < spec.writeLen) expect(ends).toBeLessThanOrEqual(spec.writeLen);
            expect(isWritable(spec, field)).toBe(ends <= spec.writeLen);
          }
        });
      }
    });
  }
});

describe('encodeFields', () => {
  it('fills mirrored offsets', () => {
    const out = encodeFields(COMMAND_STATUS, { el_power_level: 1800, energy_mix: 0b11 });
    // el_power_level lives at 0x04 and is mirrored at 0x08; 1800 = 0x0708.
    expect(toHex(out)).toBe('00 00 00 00 08 07 00 00 08 07 03 03');
  });

  it('produces exactly the writable prefix', () => {
    expect(encodeFields(COMMAND_STATUS, {})).toHaveLength(COMMAND_STATUS.writeLen);
  });

  it('ignores read-only fields', () => {
    const out = encodeFields(COMMAND_STATUS, { current_temp_room: 2920 });
    expect(toHex(out)).toBe('00 00 00 00 00 00 00 00 00 00 00 00');
  });

  it('round-trips writable values through the decoder', () => {
    const values = { target_temp_room: 2930, heating_mode: 1, target_temp_water: 3130 };
    const encoded = encodeFields(COMMAND_STATUS, values);
    const decoded = decodeFieldsToObject(COMMAND_STATUS, encoded);
    expect(decoded).toMatchObject(values);
  });

  it('refuses to encode a raw field', () => {
    expect(() => encodeFields({ ...COMMAND_STATUS, writeLen: 0x14 }, { error_code: 1 })).toThrow(
      /cannot encode raw field/,
    );
  });

  it('encodes the timer write form the real box uploaded, schedule at 0x0C', () => {
    const out = encodeFields(COMMAND_TIMER, {
      timer_target_temp_room: 2920,
      timer_heating_mode: 1,
      timer_energy_mix: 1,
      timer_active: 1,
      timer_start_minutes: 23,
      timer_start_hours: 5,
      timer_stop_minutes: 47,
      timer_stop_hours: 21,
    });
    expect(toHex(out)).toBe('68 0b 01 00 00 00 00 00 00 00 01 01 01 17 05 2f 15 00');
    expect(out).toHaveLength(COMMAND_TIMER.writeLen);
  });

  it('decodes each form with its own layout, told or inferred from the length', () => {
    const write = hex('68 0b 01 00 00 00 00 00 00 00 01 01 01 17 05 2f 15 00');
    expect(decodeFieldsToObject(COMMAND_TIMER, write, 'write')).toMatchObject({
      timer_active: 1,
      timer_start_hours: 5,
      timer_stop_hours: 21,
    });
    expect(decodeFieldsToObject(COMMAND_TIMER, write)).toMatchObject({ timer_start_hours: 5 });
    // The read form has the schedule seven bytes further on.
    const read = encodeFieldsFull(COMMAND_TIMER, { timer_active: 1, timer_start_hours: 5 });
    expect(read[0x13]).toBe(1);
    expect(read[0x15]).toBe(5);
    expect(decodeFieldsToObject(COMMAND_TIMER, read)).toMatchObject({ timer_start_hours: 5 });
  });
});

describe('decodeFields', () => {
  it('flags mirrored copies that disagree', () => {
    const payload = new Uint8Array(COMMAND_STATUS.readLen);
    payload[0x0a] = 1;
    payload[0x0b] = 2; // the mirror disagrees
    // decodeFieldsToObject drops the mismatch report, so it cannot show that
    // the check ran at all; go through decodeFields, which keeps it.
    const field = decodeFields(COMMAND_STATUS, payload).find((f) => f.name === 'energy_mix')!;
    expect(field.value).toBe(1);
    expect(field.mirrorMismatch).toEqual([0x0b]);
    // And a payload whose mirror agrees reports nothing.
    payload[0x0b] = 1;
    const agreed = decodeFields(COMMAND_STATUS, payload).find((f) => f.name === 'energy_mix')!;
    expect(agreed.mirrorMismatch).toBeUndefined();
  });

  it('skips fields that do not fit a short payload instead of throwing', () => {
    const fields = decodeFieldsToObject(COMMAND_STATUS, new Uint8Array(4));
    expect(Object.keys(fields)).toEqual(['target_temp_room', 'heating_mode', 'unknown_03']);
  });
});
