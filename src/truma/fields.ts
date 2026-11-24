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
 * Every command has two forms: the one the CP Plus pushes (the read form, under
 * `cid`) and the one uploaded back to it (the write form, under `cid - 1`). For
 * the heating settings and the clock the write form is simply the first bytes
 * of the read form; for the other four it is a layout of its own, which is why
 * a spec can carry `writeFields` beside `fields`. Both forms of every command
 * are now known from real captures - the four write forms from the iNet box's
 * own uploads, the read forms from the CP Plus's pushes, and each cross-checked
 * against the heating settings buffer pushed in the same second.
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

export type BufferForm = 'read' | 'write';

export interface CommandSpec {
  /** Command id as it appears in a buffer sent by the CP Plus. */
  cid: number;
  /** Command id used when writing a buffer back. Always cid - 1. */
  cidWrite: number;
  name: string;
  /** Payload length of a buffer read from the CP Plus. */
  readLen: number;
  /** Payload length of a buffer written back. */
  writeLen: number;
  /** Layout of the read form: the buffer the CP Plus pushes under `cid`. */
  fields: readonly FieldSpec[];
  /**
   * Layout of the write form, the buffer uploaded under `cidWrite`, when it is
   * not simply the first `writeLen` bytes of the read form. Absent for the
   * heating settings and the clock, whose writable fields are exactly those
   * that start below `writeLen` - which is how inetbox.py arranges them.
   */
  writeFields?: readonly FieldSpec[];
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

/** The first twelve bytes of the heating timer, in both forms: the settings layout exactly. */
const TIMER_SETTINGS: readonly FieldSpec[] = [
  { name: 'timer_target_temp_room', offset: 0x00, type: 'u16' },
  { name: 'timer_heating_mode', offset: 0x02, type: 'u8' },
  { name: 'timer_unknown_03', offset: 0x03, type: 'u8', unknown: true },
  { name: 'timer_el_power_level', offset: 0x04, type: 'u16', mirrors: [0x08] },
  { name: 'timer_target_temp_water', offset: 0x06, type: 'u16' },
  { name: 'timer_energy_mix', offset: 0x0a, type: 'u8', mirrors: [0x0b] },
];

/**
 * The heating timer.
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
 * The write form is 18 bytes: the same twelve bytes of settings, then the flag
 * and the schedule at 0x0C-0x10 with none of the read form's seven bytes of
 * padding. Read off the box's own uploads for the same 05:23-21:47 timer, set
 * from the app, then changed one field at a time: only the stop time moved
 * when the stop time was changed, only the room target when that was.
 */
export const COMMAND_TIMER: CommandSpec = {
  cid: 0x3d,
  cidWrite: 0x3c,
  name: 'timer',
  readLen: 0x18,
  writeLen: 0x12,
  fields: [
    ...TIMER_SETTINGS,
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
  writeFields: [
    ...TIMER_SETTINGS,
    { name: 'timer_active', offset: 0x0c, type: 'u8' },
    { name: 'timer_start_minutes', offset: 0x0d, type: 'u8' },
    { name: 'timer_start_hours', offset: 0x0e, type: 'u8' },
    { name: 'timer_stop_minutes', offset: 0x0f, type: 'u8' },
    { name: 'timer_stop_hours', offset: 0x10, type: 'u8' },
    { name: 'timer_unknown_11', offset: 0x11, type: 'u8', unknown: true },
  ],
};

/** The first twelve bytes of the air-conditioning buffer, shared by its write form and both timers. */
const AC_SETTINGS = (prefix: string): readonly FieldSpec[] => [
  { name: `${prefix}mode`, offset: 0x00, type: 'u8' },
  { name: `${prefix}unknown_01`, offset: 0x01, type: 'u8', unknown: true },
  { name: `${prefix}fan_speed`, offset: 0x02, type: 'u8' },
  { name: prefix === 'ac_' ? 'energy_mix' : `${prefix}energy_mix`, offset: 0x03, type: 'u8' },
  { name: `${prefix}target_temp`, offset: 0x04, type: 'u16' },
  { name: `${prefix}unknown_06`, offset: 0x06, type: 'u8', unknown: true },
  { name: `${prefix}unknown_07`, offset: 0x07, type: 'u8', unknown: true },
];

/**
 * Air conditioning, plus the energy selection.
 *
 * The write form was worked out from two captures: one driving the air
 * conditioner through vent and cool at four fan speeds, another stepping the
 * heater through gas, electricity and mix at both power levels. Every named
 * byte was observed moving in step with the command given, across fourteen
 * buffers. The modes hot and auto were then set on their own from the app and
 * uploaded as 0x06 and 0x07, with the fan written as 0x77 for auto every time.
 *
 * The read form is six bytes longer and is not an extension of the write form:
 * from 0x08 on it carries the air conditioner's own sensor, then the electric
 * power at 0x0C and the boiler temperature at 0x10, where the write form has
 * the electric power at 0x08 and the water setpoint at 0x0A. Every one of
 * those was pinned by the heating settings buffer or the frame 0x17 pushed in
 * the same second, across forty-eight buffers with the unit off, venting,
 * cooling, heating and in auto, on gas and on 900 W.
 */
export const COMMAND_AC: CommandSpec = {
  cid: 0x35,
  cidWrite: 0x34,
  name: 'air conditioning',
  readLen: 0x12,
  writeLen: 0x0c,
  fields: [
    ...AC_SETTINGS('ac_'),
    /** The air conditioner's own sensor, as frame 0x17 bytes 0-1 report it. */
    { name: 'ac_current_temp', offset: 0x08, type: 'u16' },
    { name: 'ac_unknown_0a', offset: 0x0a, type: 'u8', unknown: true },
    { name: 'ac_unknown_0b', offset: 0x0b, type: 'u8', unknown: true },
    { name: 'el_power_level', offset: 0x0c, type: 'u16' },
    { name: 'ac_unknown_0e', offset: 0x0e, type: 'u8', unknown: true },
    { name: 'ac_unknown_0f', offset: 0x0f, type: 'u8', unknown: true },
    { name: 'current_temp_water', offset: 0x10, type: 'u16' },
  ],
  writeFields: [
    ...AC_SETTINGS('ac_'),
    { name: 'el_power_level', offset: 0x08, type: 'u16' },
    { name: 'target_temp_water', offset: 0x0a, type: 'u16' },
  ],
};

/** The energy selection's first six bytes, in both forms. */
const ENERGY_SETTINGS: readonly FieldSpec[] = [
  { name: 'energy_mix', offset: 0x00, type: 'u8', mirrors: [0x02] },
  { name: 'energy_unknown_01', offset: 0x01, type: 'u8', unknown: true },
  { name: 'energy_unknown_03', offset: 0x03, type: 'u8', unknown: true },
  { name: 'energy_unknown_04', offset: 0x04, type: 'u8', unknown: true },
  { name: 'energy_unknown_05', offset: 0x05, type: 'u8', unknown: true },
];

/**
 * The energy selection: which fuel, at what electric power, and the water
 * setpoint alongside it.
 *
 * Both of its substantive fields are mirrored, the same way the status buffer
 * mirrors them. The write form was confirmed across nine uploads spanning gas,
 * electricity and mix at 0, 900 and 1800 W - all from one session: the box has
 * been seen uploading it for heating and water changes, and then, in a later
 * session, not uploading it at all for the very same changes. The CP Plus
 * accepted both.
 *
 * The read form is the write form with two bytes inserted at 0x06 and the
 * measured room and water temperatures appended, each pinned by the status
 * buffer pushed beside it in twenty-two buffers. The inserted pair was zero in
 * every push but one, which read 22.0 °C as a temperature while an AC timer
 * was being set; what it is for is open.
 */
export const COMMAND_ENERGY: CommandSpec = {
  cid: 0x37,
  cidWrite: 0x36,
  name: 'energy',
  readLen: 0x12,
  writeLen: 0x0c,
  fields: [
    ...ENERGY_SETTINGS,
    { name: 'energy_unknown_06', offset: 0x06, type: 'u16', unknown: true },
    { name: 'el_power_level', offset: 0x08, type: 'u16', mirrors: [0x0c] },
    { name: 'target_temp_water', offset: 0x0a, type: 'u16' },
    { name: 'current_temp_room', offset: 0x0e, type: 'u16' },
    { name: 'current_temp_water', offset: 0x10, type: 'u16' },
  ],
  writeFields: [
    ...ENERGY_SETTINGS,
    { name: 'el_power_level', offset: 0x06, type: 'u16', mirrors: [0x0a] },
    { name: 'target_temp_water', offset: 0x08, type: 'u16' },
  ],
};

/** The air-conditioning timer's first twelve bytes, in both forms: the AC write form exactly. */
const AC_TIMER_SETTINGS: readonly FieldSpec[] = [
  ...AC_SETTINGS('ac_timer_'),
  { name: 'ac_timer_el_power_level', offset: 0x08, type: 'u16' },
  { name: 'ac_timer_target_temp_water', offset: 0x0a, type: 'u16' },
];

/**
 * The air-conditioning timer.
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
 * The write form is 18 bytes with the flag and schedule at 0x0C-0x10, exactly
 * as the heating timer's; read off the box's uploads of a cool-22-mid timer
 * with the same 04:17-20:39 schedule, set from the app.
 */
export const COMMAND_AC_TIMER: CommandSpec = {
  cid: 0x3f,
  cidWrite: 0x3e,
  name: 'air conditioning timer',
  readLen: 0x16,
  writeLen: 0x12,
  fields: [
    ...AC_TIMER_SETTINGS,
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
  writeFields: [
    ...AC_TIMER_SETTINGS,
    { name: 'ac_timer_active', offset: 0x0c, type: 'u8' },
    { name: 'ac_timer_start_minutes', offset: 0x0d, type: 'u8' },
    { name: 'ac_timer_start_hours', offset: 0x0e, type: 'u8' },
    { name: 'ac_timer_stop_minutes', offset: 0x0f, type: 'u8' },
    { name: 'ac_timer_stop_hours', offset: 0x10, type: 'u8' },
    { name: 'ac_timer_unknown_11', offset: 0x11, type: 'u8', unknown: true },
  ],
};

/**
 * The CP Plus wall clock. The write form has the read form's layout, but no
 * capture of the real box has ever carried one: the clock is set on the panel,
 * and the iNet box never writes it, not even when the app reconnects over
 * Bluetooth. This project does write it, on request, the way inetbox.py does:
 * the last push with the time of day replaced; see command.ts `clockUpload`.
 */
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

/** Every layout this project knows. */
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
  ALL_COMMANDS.map((spec) => [spec.cid, spec]),
);

const COMMANDS_BY_WRITE_CID: Readonly<Record<number, CommandSpec>> = Object.fromEntries(
  ALL_COMMANDS.map((spec) => [spec.cidWrite, spec]),
);

/** Which layout, and whether the buffer is the read or the write form of it. */
export interface CommandMatch {
  spec: CommandSpec;
  /**
   * `read` is a buffer the CP Plus sends, carrying the full layout. `write` is
   * the form sent back to it, which carries only what can be written - the
   * same layout's prefix for some commands, a layout of its own for others.
   */
  form: BufferForm;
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

/** The fields of one form of a command. */
export function layoutOf(spec: CommandSpec, form: BufferForm): readonly FieldSpec[] {
  return form === 'write' ? (spec.writeFields ?? spec.fields) : spec.fields;
}

/** The payload length of one form of a command. */
export function lengthOf(spec: CommandSpec, form: BufferForm): number {
  return form === 'write' ? spec.writeLen : spec.readLen;
}

/**
 * True when a field can be written back to the CP Plus: it lies within the
 * writable prefix, or the write form carries a field of the same name.
 */
export function isWritable(spec: CommandSpec, field: FieldSpec): boolean {
  if (spec.writeFields) return spec.writeFields.some((f) => f.name === field.name);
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
 * Which form a payload is, when the caller did not say. The two forms of a
 * command have different lengths whenever they have different layouts, so a
 * payload of exactly the write length is the write form; anything else is
 * taken as the read form, whose decoder tolerates a short payload.
 */
function formOf(spec: CommandSpec, payload: Uint8Array, form?: BufferForm): BufferForm {
  if (form) return form;
  if (spec.writeFields && payload.length === spec.writeLen) return 'write';
  return 'read';
}

/**
 * Decode a buffer payload into its fields.
 *
 * A payload shorter than the layout expects yields only the fields that fit,
 * rather than throwing: a truncated buffer still tells us something, and on a
 * bus this poorly documented an unexpected length is a thing to report, not a
 * reason to drop the data.
 */
export function decodeFields(
  spec: CommandSpec,
  payload: Uint8Array,
  form?: BufferForm,
): DecodedField[] {
  const out: DecodedField[] = [];
  for (const field of layoutOf(spec, formOf(spec, payload, form))) {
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
  form?: BufferForm,
): Record<string, number | Uint8Array> {
  return Object.fromEntries(decodeFields(spec, payload, form).map((f) => [f.name, f.value]));
}

/**
 * Build a write-form payload from field values, filling mirrors.
 *
 * Returns `writeLen` bytes. Any field not supplied is left at zero, which is
 * why the caller has to have seen a buffer from the CP Plus first: writing a
 * partially filled buffer would reset settings nobody asked to change.
 */
export function encodeFields(spec: CommandSpec, values: Record<string, number>): Uint8Array {
  return encodeInto(spec, values, 'write');
}

/**
 * Build a complete read-form payload, read-only fields included.
 *
 * Not used when talking to a real CP Plus - it decides those values, not us -
 * but needed to construct fixtures and to stand in for a CP Plus in tests.
 */
export function encodeFieldsFull(spec: CommandSpec, values: Record<string, number>): Uint8Array {
  return encodeInto(spec, values, 'read');
}

function encodeInto(
  spec: CommandSpec,
  values: Record<string, number>,
  form: BufferForm,
): Uint8Array {
  const out = new Uint8Array(lengthOf(spec, form));
  for (const field of layoutOf(spec, form)) {
    if (form === 'write' && !isWritable(spec, field)) continue;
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
