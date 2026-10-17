/**
 * Field layouts of the Truma status buffers, as data.
 *
 * Transcribed from the bitstruct definitions in inetbox.py (`inetbox/inetbox.py`,
 * class InetboxApp), with two corrections that were verified against the example
 * buffer documented in that same file:
 *
 *  1. The 16-bit fields are LITTLE-endian. inetbox.py compiles its formats as
 *     `">" + fields + "<"`, where the leading ">" is bitstruct's bit order and
 *     the trailing "<" is its byte order. The example buffer settles it:
 *     current_temp_water reads `68 0b`, which little-endian is 2920 - 19.0 °C -
 *     where big-endian would claim 2390 °C.
 *
 *  2. The offsets in inetbox.py's own comments are off by one from `error_code`
 *     onward, because `r16` is a two-byte field. Correcting it makes the status
 *     command 20 (0x14) bytes long, which is exactly the length byte in the
 *     documented example, and makes its writable prefix 12 (0x0C) bytes, which
 *     matches the "ID 0x0C, 0x32" that the README describes for a write.
 *
 * Fields whose meaning is still unknown are listed rather than skipped. They are
 * the raw material for further reverse engineering, so the decoder passes them
 * through instead of hiding them.
 */

export type FieldType =
  /** One byte. */
  | 'u8'
  /** Two bytes, least significant first. */
  | 'u16'
  /** Two raw bytes, kept as-is because they are not a single integer. */
  | 'bytes2';

export interface FieldSpec {
  name: string;
  offset: number;
  type: FieldType;
  /**
   * Further offsets carrying the same value. The CP Plus repeats some settings
   * and expects a write to repeat them too; a decoder should check that the
   * copies agree, and an encoder must fill all of them.
   */
  mirrors?: readonly number[];
  /** True for bytes whose meaning has not been worked out. */
  unknown?: boolean;
}

export interface CommandSpec {
  /** Command id as it appears in a buffer sent by the CP Plus. */
  cid: number;
  /** Command id used when writing a buffer back. Always cid - 1. */
  cidWrite: number;
  name: string;
  /** Payload length of a buffer read from the CP Plus. */
  readLen: number;
  /**
   * Payload length of a buffer written back. The writable fields are exactly
   * those that start below this offset, which is how inetbox.py arranges them.
   */
  writeLen: number;
  /**
   * Set when the write form of this command is not simply a prefix of the read
   * form, so the layout below must not be applied to `cidWrite`. The timer is
   * the one known case: its read buffer carries seven extra bytes between the
   * settings and the schedule.
   */
  writeFormDiffers?: boolean;
  /**
   * Set when this layout describes the WRITE form only, and the read form the
   * CP Plus pushes back has a different one that has not been worked out. The
   * spec is then not applied to `cid`, so a read buffer reports an unknown
   * layout rather than being decoded with the wrong offsets.
   */
  writeFormOnly?: boolean;
  fields: readonly FieldSpec[];
}

export function fieldSize(type: FieldType): number {
  return type === 'u8' ? 1 : 2;
}

/** Heating and water settings, plus the measured temperatures. */
export const COMMAND_STATUS: CommandSpec = {
  cid: 0x33,
  cidWrite: 0x32,
  name: 'status',
  readLen: 0x14,
  writeLen: 0x0c,
  fields: [
    { name: 'target_temp_room', offset: 0x00, type: 'u16' },
    { name: 'heating_mode', offset: 0x02, type: 'u8' },
    { name: 'unknown_03', offset: 0x03, type: 'u8', unknown: true },
    { name: 'el_power_level', offset: 0x04, type: 'u16', mirrors: [0x08] },
    { name: 'target_temp_water', offset: 0x06, type: 'u16' },
    { name: 'energy_mix', offset: 0x0a, type: 'u8', mirrors: [0x0b] },
    // Read-only from here on: these offsets lie beyond writeLen.
    { name: 'current_temp_water', offset: 0x0c, type: 'u16' },
    { name: 'current_temp_room', offset: 0x0e, type: 'u16' },
    { name: 'operating_status', offset: 0x10, type: 'u8' },
    { name: 'error_code', offset: 0x11, type: 'bytes2' },
    { name: 'unknown_13', offset: 0x13, type: 'u8', unknown: true },
  ],
};

/**
 * The heating timer, as the CP Plus pushes it.
 *
 * inetbox.py declares this buffer 27 bytes with the schedule at 0x16-0x1A. The
 * real one is 24 bytes with the schedule at 0x13-0x17 - every schedule offset
 * is three too high there, which follows from the length being wrong.
 *
 * Decoded from a capture in which the operator set the timer to start at 05:23
 * and stop at 21:47 with a room target of 19 C, values chosen so that no byte
 * could be mistaken for another: 23 and 47 are both above 0x10, which rules out
 * BCD, and neither shares a digit with the wall clock.
 *
 * The write form 0x3C is 18 bytes and places the flag and schedule at 0x0C-0x10
 * instead, so it is deliberately not decoded with this layout.
 */
export const COMMAND_TIMER: CommandSpec = {
  cid: 0x3d,
  cidWrite: 0x3c,
  name: 'timer',
  readLen: 0x18,
  writeLen: 0x12,
  writeFormDiffers: true,
  fields: [
    // The first twelve bytes repeat the heating settings layout exactly.
    { name: 'timer_target_temp_room', offset: 0x00, type: 'u16' },
    { name: 'timer_heating_mode', offset: 0x02, type: 'u8' },
    { name: 'timer_unknown_03', offset: 0x03, type: 'u8', unknown: true },
    { name: 'timer_el_power_level', offset: 0x04, type: 'u16', mirrors: [0x08] },
    { name: 'timer_target_temp_water', offset: 0x06, type: 'u16' },
    { name: 'timer_energy_mix', offset: 0x0a, type: 'u8', mirrors: [0x0b] },
    // Seven bytes that were zero throughout; the read form's extras.
    { name: 'timer_unknown_0c', offset: 0x0c, type: 'u8', unknown: true },
    { name: 'timer_unknown_0d', offset: 0x0d, type: 'u8', unknown: true },
    { name: 'timer_unknown_0e', offset: 0x0e, type: 'u8', unknown: true },
    { name: 'timer_unknown_0f', offset: 0x0f, type: 'u8', unknown: true },
    { name: 'timer_unknown_10', offset: 0x10, type: 'u8', unknown: true },
    { name: 'timer_unknown_11', offset: 0x11, type: 'u8', unknown: true },
    { name: 'timer_unknown_12', offset: 0x12, type: 'u8', unknown: true },
    // Turning the timer off clears this and leaves the schedule in place.
    { name: 'timer_active', offset: 0x13, type: 'u8' },
    { name: 'timer_start_minutes', offset: 0x14, type: 'u8' },
    { name: 'timer_start_hours', offset: 0x15, type: 'u8' },
    { name: 'timer_stop_minutes', offset: 0x16, type: 'u8' },
    { name: 'timer_stop_hours', offset: 0x17, type: 'u8' },
  ],
};

/**
 * Air conditioning, plus the energy selection, as the iNet box UPLOADS it.
 * The one buffer that appears for every kind of change, heating or cooling.
 *
 * Worked out from two captures: one driving the air conditioner through vent
 * and cool at four fan speeds, another stepping the heater through gas,
 * electricity and mix at both power levels. Every named byte was observed
 * moving in step with the command given, across fourteen buffers.
 *
 * This is the twelve-byte write form only. The CP Plus also pushes an
 * eighteen-byte read form under cid 0x35 whose layout differs from offset 0x08
 * on - it carries temperatures where this has the electric power - so that cid
 * is deliberately left undecoded rather than read with these offsets.
 */
export const COMMAND_AC: CommandSpec = {
  cid: 0x35,
  cidWrite: 0x34,
  name: 'air conditioning',
  readLen: 0x0c,
  writeLen: 0x0c,
  writeFormOnly: true,
  fields: [
    { name: 'ac_mode', offset: 0x00, type: 'u8' },
    { name: 'ac_unknown_01', offset: 0x01, type: 'u8', unknown: true },
    { name: 'ac_fan_speed', offset: 0x02, type: 'u8' },
    { name: 'energy_mix', offset: 0x03, type: 'u8' },
    { name: 'ac_target_temp', offset: 0x04, type: 'u16' },
    { name: 'ac_unknown_06', offset: 0x06, type: 'u8', unknown: true },
    { name: 'ac_unknown_07', offset: 0x07, type: 'u8', unknown: true },
    { name: 'el_power_level', offset: 0x08, type: 'u16' },
    { name: 'target_temp_water', offset: 0x0a, type: 'u16' },
  ],
};

/**
 * The energy selection: which fuel, at what electric power, and the water
 * setpoint alongside it. Uploaded by the iNet box for heating and water
 * changes, but never for an air-conditioning change.
 *
 * Both of its substantive fields are mirrored, the same way the status buffer
 * mirrors them. Confirmed across nine buffers spanning gas, electricity and
 * mix at 0, 900 and 1800 W.
 *
 * Write form only, like COMMAND_AC: the read form under cid 0x37 is eighteen
 * bytes with a different layout, so that cid is left undecoded.
 */
export const COMMAND_ENERGY: CommandSpec = {
  cid: 0x37,
  cidWrite: 0x36,
  name: 'energy',
  readLen: 0x0c,
  writeLen: 0x0c,
  writeFormOnly: true,
  fields: [
    { name: 'energy_mix', offset: 0x00, type: 'u8', mirrors: [0x02] },
    { name: 'energy_unknown_01', offset: 0x01, type: 'u8', unknown: true },
    { name: 'energy_unknown_03', offset: 0x03, type: 'u8', unknown: true },
    { name: 'energy_unknown_04', offset: 0x04, type: 'u8', unknown: true },
    { name: 'energy_unknown_05', offset: 0x05, type: 'u8', unknown: true },
    { name: 'el_power_level', offset: 0x06, type: 'u16', mirrors: [0x0a] },
    { name: 'target_temp_water', offset: 0x08, type: 'u16' },
  ],
};

/**
 * The air-conditioning timer, as the CP Plus pushes it.
 *
 * Structurally identical to the heating timer: the matching settings buffer,
 * some read-only padding, then an active flag and a schedule stored as
 * (minutes, hours) pairs. Only the amount of padding differs - five bytes here
 * against the heating timer's seven - which is why each needs its own layout
 * rather than one shared one.
 *
 * Decoded from a timer set to cool at 24 C with the fan on mid, starting 04:17
 * and stopping 20:39. As with the heating timer the values were chosen so that
 * no byte could be mistaken for another.
 *
 * The write form 0x3E is 18 bytes and puts the flag and schedule at 0x0C-0x10,
 * so it is deliberately not decoded with this layout.
 */
export const COMMAND_AC_TIMER: CommandSpec = {
  cid: 0x3f,
  cidWrite: 0x3e,
  name: 'air conditioning timer',
  readLen: 0x16,
  writeLen: 0x12,
  writeFormDiffers: true,
  fields: [
    { name: 'ac_timer_mode', offset: 0x00, type: 'u8' },
    { name: 'ac_timer_unknown_01', offset: 0x01, type: 'u8', unknown: true },
    { name: 'ac_timer_fan_speed', offset: 0x02, type: 'u8' },
    { name: 'ac_timer_energy_mix', offset: 0x03, type: 'u8' },
    { name: 'ac_timer_target_temp', offset: 0x04, type: 'u16' },
    { name: 'ac_timer_unknown_06', offset: 0x06, type: 'u8', unknown: true },
    { name: 'ac_timer_unknown_07', offset: 0x07, type: 'u8', unknown: true },
    { name: 'ac_timer_el_power_level', offset: 0x08, type: 'u16' },
    { name: 'ac_timer_target_temp_water', offset: 0x0a, type: 'u16' },
    { name: 'ac_timer_unknown_0c', offset: 0x0c, type: 'u8', unknown: true },
    { name: 'ac_timer_unknown_0d', offset: 0x0d, type: 'u8', unknown: true },
    { name: 'ac_timer_unknown_0e', offset: 0x0e, type: 'u8', unknown: true },
    { name: 'ac_timer_unknown_0f', offset: 0x0f, type: 'u8', unknown: true },
    { name: 'ac_timer_unknown_10', offset: 0x10, type: 'u8', unknown: true },
    { name: 'ac_timer_active', offset: 0x11, type: 'u8' },
    { name: 'ac_timer_start_minutes', offset: 0x12, type: 'u8' },
    { name: 'ac_timer_start_hours', offset: 0x13, type: 'u8' },
    { name: 'ac_timer_stop_minutes', offset: 0x14, type: 'u8' },
    { name: 'ac_timer_stop_hours', offset: 0x15, type: 'u8' },
  ],
};

/** The CP Plus wall clock. */
export const COMMAND_TIME: CommandSpec = {
  cid: 0x15,
  cidWrite: 0x14,
  name: 'time',
  readLen: 0x0a,
  writeLen: 0x0a,
  fields: [
    { name: 'wall_time_hours', offset: 0x00, type: 'u8' },
    { name: 'wall_time_minutes', offset: 0x01, type: 'u8' },
    { name: 'wall_time_seconds', offset: 0x02, type: 'u8' },
    { name: 'time_unknown_03', offset: 0x03, type: 'u8', unknown: true },
    { name: 'time_unknown_04', offset: 0x04, type: 'u8', unknown: true },
    { name: 'time_unknown_05', offset: 0x05, type: 'u8', unknown: true },
    { name: 'clock_mode', offset: 0x06, type: 'u8' },
    { name: 'clock_source', offset: 0x07, type: 'u8' },
    { name: 'time_unknown_08', offset: 0x08, type: 'u8', unknown: true },
    { name: 'time_unknown_09', offset: 0x09, type: 'u8', unknown: true },
  ],
};

/**
 * A buffer carrying this command id updates nothing but the command counter.
 * It is how the CP Plus keeps the counter in step without sending settings.
 */
export const CID_COMMAND_COUNTER_ONLY = 0x0d;

/** Every layout this project knows, write-form-only ones included. */
export const ALL_COMMANDS: readonly CommandSpec[] = [
  COMMAND_STATUS,
  COMMAND_AC,
  COMMAND_ENERGY,
  COMMAND_TIMER,
  COMMAND_AC_TIMER,
  COMMAND_TIME,
];

/** Layouts reachable by the command id the CP Plus pushes. */
export const COMMANDS: Readonly<Record<number, CommandSpec>> = Object.fromEntries(
  ALL_COMMANDS.filter((spec) => !spec.writeFormOnly).map((spec) => [spec.cid, spec]),
);

const COMMANDS_BY_WRITE_CID: Readonly<Record<number, CommandSpec>> = Object.fromEntries(
  ALL_COMMANDS.filter((spec) => !spec.writeFormDiffers).map((spec) => [spec.cidWrite, spec]),
);

/** Which layout, and whether the buffer is the read or the write form of it. */
export interface CommandMatch {
  spec: CommandSpec;
  /**
   * `read` is a buffer the CP Plus sends, carrying the full layout. `write` is
   * the form sent back to it, which carries only the writable prefix - so the
   * same layout applies, but the read-only fields are simply absent.
   */
  form: 'read' | 'write';
}

/**
 * Find the layout for a command id, in either direction.
 *
 * Looking up the write ids matters more than it might seem: a buffer uploaded
 * by the iNet box uses cid - 1, and that upload is the control path. Without
 * this, the one direction we most need to understand would decode as an
 * unknown layout.
 */
export function commandMatchFor(cid: number): CommandMatch | undefined {
  const read = COMMANDS[cid];
  if (read) return { spec: read, form: 'read' };
  const write = COMMANDS_BY_WRITE_CID[cid];
  if (write) return { spec: write, form: 'write' };
  return undefined;
}

export function commandFor(cid: number): CommandSpec | undefined {
  return commandMatchFor(cid)?.spec;
}

/** True when a field can be written back to the CP Plus. */
export function isWritable(spec: CommandSpec, field: FieldSpec): boolean {
  return field.offset + fieldSize(field.type) <= spec.writeLen;
}

export interface DecodedField {
  name: string;
  /** Integer value, or the raw bytes for a `bytes2` field. */
  value: number | Uint8Array;
  unknown: boolean;
  writable: boolean;
  /**
   * Set when a mirrored field's copies disagree. Worth surfacing: it would mean
   * either the layout is wrong or the buffer is corrupt.
   */
  mirrorMismatch?: number[];
}

function readAt(payload: Uint8Array, offset: number, type: FieldType): number | Uint8Array {
  switch (type) {
    case 'u8':
      return payload[offset]!;
    case 'u16':
      // Least significant byte first; see the note at the top of this file.
      return payload[offset]! | (payload[offset + 1]! << 8);
    case 'bytes2':
      return payload.slice(offset, offset + 2);
  }
}

/**
 * Decode a buffer payload into its fields.
 *
 * A payload shorter than the layout expects yields only the fields that fit,
 * rather than throwing: a truncated buffer still tells us something, and on a
 * bus this poorly documented an unexpected length is a thing to report, not a
 * reason to drop the data.
 */
export function decodeFields(spec: CommandSpec, payload: Uint8Array): DecodedField[] {
  const out: DecodedField[] = [];
  for (const field of spec.fields) {
    const size = fieldSize(field.type);
    if (field.offset + size > payload.length) continue;
    const value = readAt(payload, field.offset, field.type);
    const decoded: DecodedField = {
      name: field.name,
      value,
      unknown: field.unknown ?? false,
      writable: isWritable(spec, field),
    };
    for (const mirror of field.mirrors ?? []) {
      if (mirror + size > payload.length) continue;
      const other = readAt(payload, mirror, field.type);
      if (typeof other === 'number' && typeof value === 'number' && other !== value) {
        decoded.mirrorMismatch = [...(decoded.mirrorMismatch ?? []), mirror];
      }
    }
    out.push(decoded);
  }
  return out;
}

/** Decode into a plain object, which is what consumers usually want. */
export function decodeFieldsToObject(
  spec: CommandSpec,
  payload: Uint8Array,
): Record<string, number | Uint8Array> {
  return Object.fromEntries(decodeFields(spec, payload).map((f) => [f.name, f.value]));
}

/**
 * Build a writable payload from field values, filling mirrors.
 *
 * Returns the writable prefix only - `writeLen` bytes. Any field not supplied
 * is left at zero, which is why the caller has to have seen a buffer from the
 * CP Plus first: writing a partially filled buffer would reset settings nobody
 * asked to change.
 */
export function encodeFields(spec: CommandSpec, values: Record<string, number>): Uint8Array {
  if (spec.writeFormDiffers) {
    // isWritable decides from readLen offsets, which are not the write form's
    // for these, so it would silently drop or misplace every field.
    throw new Error(
      `${spec.name}: the write form has a different layout, so this spec cannot encode it`,
    );
  }
  return encodeInto(spec, values, spec.writeLen, true);
}

/**
 * Build a complete buffer payload, read-only fields included.
 *
 * Not used when talking to a real CP Plus - it decides those values, not us -
 * but needed to construct fixtures and to stand in for a CP Plus in tests.
 */
export function encodeFieldsFull(spec: CommandSpec, values: Record<string, number>): Uint8Array {
  return encodeInto(spec, values, spec.readLen, false);
}

function encodeInto(
  spec: CommandSpec,
  values: Record<string, number>,
  size: number,
  writableOnly: boolean,
): Uint8Array {
  const out = new Uint8Array(size);
  for (const field of spec.fields) {
    if (writableOnly && !isWritable(spec, field)) continue;
    const value = values[field.name];
    if (value === undefined) continue;
    if (field.type === 'bytes2') {
      throw new Error(`cannot encode raw field ${field.name}`);
    }
    for (const offset of [field.offset, ...(field.mirrors ?? [])]) {
      if (offset + fieldSize(field.type) > out.length) continue;
      out[offset] = value & 0xff;
      if (field.type === 'u16') out[offset + 1] = (value >> 8) & 0xff;
    }
  }
  return out;
}
