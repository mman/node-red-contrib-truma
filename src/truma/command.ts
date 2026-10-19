/**
 * From a request such as "eco, 19 °C, water 40" to the buffers the iNet box
 * uploads for it.
 *
 * Two facts from the real captures shape this module:
 *
 *  - The CP Plus does not take a delta. Every buffer the box uploads is a
 *    complete write form, so a command must be merged into the current
 *    settings first - and those must come from a status buffer the CP Plus
 *    itself pushed this session, never from memory. inetbox.py enforces the
 *    same rule as `can_send_updates`. The write form zero-fills whatever is
 *    not supplied, which is why seeding is not optional.
 *  - One heating command is four uploads, in a fixed order the real box never
 *    varied: the energy buffer (0x36), the settings buffer (0x32) twice, and
 *    the air-conditioning buffer (0x34); all three carry the new water
 *    setpoint and the same energy mix. An AC change is the 0x34 buffer twice.
 *    The box writes the AC setpoint as zero for off and for vent, even while
 *    frame 0x17 still shows one - which only the captures could tell us.
 *
 * Pure: values in, validated values and byte buffers out.
 */

import { AC_FAN_SPEED, AC_MODE } from './ac.js';
import { HEATING_MODE, TARGET_TEMP_WATER_VALUES, tempFromCode, tempToCode } from './conversions.js';
import {
  COMMAND_AC,
  COMMAND_ENERGY,
  COMMAND_STATUS,
  decodeFieldsToObject,
  encodeFields,
  type CommandSpec,
} from './fields.js';
import { encodeStatusBuffer } from './statusbuffer.js';

export type HeatingModeLabel = 'off' | 'eco' | 'high' | 'boost';
export type WaterLabel = 'off' | 'eco' | 'hot' | 'boost';
export type AcModeLabel = 'off' | 'vent' | 'cool' | 'hot' | 'auto';
export type AcFanLabel = 'low' | 'mid' | 'high' | 'night';

/** What a flow may ask for. Every field optional; omitted ones keep their current value. */
export interface TrumaCommandInput {
  /** °C, or null/0 for off. */
  targetTempRoom?: number | null;
  heatingMode?: HeatingModeLabel;
  /** °C from {0, 40, 60, 200}, or a label. */
  targetTempWater?: number | WaterLabel | null;
  ac?: {
    mode?: AcModeLabel;
    fanSpeed?: AcFanLabel;
    /** °C, or null for none. */
    targetTemp?: number | null;
  };
}

/** The current values a write is merged into, and where they came from. */
export interface WriteSeed {
  /** Payload of the last status buffer (cid 0x33) the CP Plus pushed. */
  status: Uint8Array;
  statusTMs: number;
  /** The air conditioner as frame 0x17 last reported it. */
  ac?: { mode: number; fanSpeed: number; targetTemp: number | null };
  acTMs?: number;
}

/** The complete set of writable values, as protocol codes. */
export interface WriteValues {
  target_temp_room: number;
  heating_mode: number;
  target_temp_water: number;
  energy_mix: number;
  el_power_level: number;
  ac_mode: number;
  ac_fan_speed: number;
  ac_target_temp: number;
}

export interface ValidatedCommand {
  /** Which appliance the request touched; decides the upload sequence. */
  touches: { heating: boolean; ac: boolean };
  values: WriteValues;
  requested: TrumaCommandInput;
}

export interface ValidateOptions {
  /** Room setpoint to fall back on when a heating mode is asked for without one. */
  defaultTargetTempRoom?: number;
  /** Oldest status buffer that may seed a write, in ms. */
  seedMaxAgeMs?: number;
  /** Oldest AC frame that may seed an AC write, in ms. */
  acSeedMaxAgeMs?: number;
  /** "Now", for the age checks. */
  tMs?: number;
}

export const DEFAULT_TARGET_TEMP_ROOM = 18;
/** The CP Plus pushes its settings every 57-72 s at rest; three misses is stale. */
export const SEED_MAX_AGE_MS = 180_000;
/** Frame 0x17 is broadcast every few hundred milliseconds. */
export const AC_SEED_MAX_AGE_MS = 10_000;
export const ROOM_TEMP_MIN = 5;
export const ROOM_TEMP_MAX = 30;
export const AC_TEMP_MIN = 16;
export const AC_TEMP_MAX = 30;

const HEATING_MODE_CODES: Record<HeatingModeLabel, number> = {
  off: 0,
  eco: 1,
  high: 10,
  boost: 11,
};
const WATER_LABELS: Record<WaterLabel, number> = { off: 0, eco: 40, hot: 60, boost: 200 };
const AC_MODE_CODES: Record<AcModeLabel, number> = { off: 0, vent: 4, cool: 5, hot: 6, auto: 7 };
const AC_FAN_CODES: Record<AcFanLabel, number> = { low: 0x71, mid: 0x72, high: 0x73, night: 0x74 };
const AC_FAN_OFF = 0x70;

/** A command id and the 12-byte write-form payload to upload under it. Counter assigned later. */
export interface UploadBuffer {
  cid: number;
  payload: Uint8Array;
}

/** Labels for a result, so a consumer can read what was decided. */
export function describeValues(v: WriteValues): Record<string, unknown> {
  return {
    targetTempRoom: tempFromCode(v.target_temp_room),
    heatingMode: HEATING_MODE[v.heating_mode] ?? v.heating_mode,
    targetTempWater: tempFromCode(v.target_temp_water),
    acMode: AC_MODE[v.ac_mode] ?? v.ac_mode,
    acFanSpeed: AC_FAN_SPEED[v.ac_fan_speed] ?? v.ac_fan_speed,
    acTargetTemp: tempFromCode(v.ac_target_temp),
  };
}

/** The writable values currently in force, read out of a seed. */
export function seedValues(seed: WriteSeed): WriteValues {
  const s = decodeFieldsToObject(COMMAND_STATUS, seed.status);
  const num = (v: unknown) => (typeof v === 'number' ? v : 0);
  return {
    target_temp_room: num(s.target_temp_room),
    heating_mode: num(s.heating_mode),
    target_temp_water: num(s.target_temp_water),
    energy_mix: num(s.energy_mix),
    el_power_level: num(s.el_power_level),
    ac_mode: seed.ac?.mode ?? 0,
    ac_fan_speed: seed.ac?.fanSpeed ?? 0x71,
    ac_target_temp: seed.ac && acCarriesSetpoint(seed.ac.mode) ? tempToCode(seed.ac.targetTemp) : 0,
  };
}

/**
 * The box uploads a zero setpoint for off and for vent - a vent command sent
 * while frame 0x17 still showed 22 °C went up as `04 00 71 01 00 00 …`. Only
 * the temperature-controlled modes carry one.
 */
function acCarriesSetpoint(mode: number): boolean {
  return mode === AC_MODE_CODES.cool || mode === AC_MODE_CODES.hot || mode === AC_MODE_CODES.auto;
}

/**
 * Check a request against the seed and the rules, and merge it.
 *
 * The rules are inetbox.py's, learned on real hardware: a room target below
 * 5 °C means off; off means a zero target; a heating mode without a usable
 * target gets the default; water takes only the four values the panel
 * offers. A boost at a low target is sent as asked - the panel refused one at
 * 17 °C once, but the threshold is unknown, so its answer is reported rather
 * than guessed.
 */
export function validateCommand(
  input: TrumaCommandInput,
  seed: WriteSeed | undefined,
  options: ValidateOptions = {},
): { ok: true; command: ValidatedCommand } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const now = options.tMs;

  const touches = {
    heating:
      input.targetTempRoom !== undefined ||
      input.heatingMode !== undefined ||
      input.targetTempWater !== undefined,
    ac: input.ac !== undefined && Object.keys(input.ac).length > 0,
  };
  if (!touches.heating && !touches.ac) errors.push('nothing to set');

  if (!seed) {
    errors.push('no settings buffer from the CP Plus yet; a write needs one to merge into');
  } else if (
    now !== undefined &&
    now - seed.statusTMs > (options.seedMaxAgeMs ?? SEED_MAX_AGE_MS)
  ) {
    errors.push(
      `the last settings buffer is ${((now - seed.statusTMs) / 1000).toFixed(0)}s old; refusing to write on top of stale values`,
    );
  }
  if (touches.ac && seed) {
    if (!seed.ac || seed.acTMs === undefined) {
      errors.push('no air-conditioning frame seen yet; an AC write needs one to merge into');
    } else if (
      now !== undefined &&
      now - seed.acTMs > (options.acSeedMaxAgeMs ?? AC_SEED_MAX_AGE_MS)
    ) {
      errors.push('the air-conditioning state is stale; refusing to write on top of it');
    }
  }

  if (input.heatingMode !== undefined && !(input.heatingMode in HEATING_MODE_CODES)) {
    errors.push(
      `heatingMode must be one of off, eco, high, boost; got ${JSON.stringify(input.heatingMode)}`,
    );
  }
  if (input.targetTempRoom !== undefined && input.targetTempRoom !== null) {
    const t = input.targetTempRoom;
    if (typeof t !== 'number' || !Number.isFinite(t)) {
      errors.push(`targetTempRoom must be a number of °C or null; got ${JSON.stringify(t)}`);
    } else if (t !== 0 && (t < ROOM_TEMP_MIN || t > ROOM_TEMP_MAX)) {
      errors.push(
        `targetTempRoom must be ${ROOM_TEMP_MIN}-${ROOM_TEMP_MAX} °C, or 0/null for off; got ${t}`,
      );
    }
  }
  let water: number | undefined;
  if (input.targetTempWater !== undefined) {
    const w = input.targetTempWater;
    water = w === null ? 0 : typeof w === 'string' ? WATER_LABELS[w] : w;
    if (water === undefined || !TARGET_TEMP_WATER_VALUES.includes(water)) {
      errors.push(
        `targetTempWater must be one of ${TARGET_TEMP_WATER_VALUES.join(', ')} °C (off, eco, hot, boost); got ${JSON.stringify(w)}`,
      );
    }
  }
  if (input.ac) {
    if (input.ac.mode !== undefined && !(input.ac.mode in AC_MODE_CODES)) {
      errors.push(
        `ac.mode must be one of off, vent, cool, hot, auto; got ${JSON.stringify(input.ac.mode)}`,
      );
    }
    if (input.ac.fanSpeed !== undefined && !(input.ac.fanSpeed in AC_FAN_CODES)) {
      errors.push(
        `ac.fanSpeed must be one of low, mid, high, night; got ${JSON.stringify(input.ac.fanSpeed)}`,
      );
    }
    if (input.ac.targetTemp !== undefined && input.ac.targetTemp !== null) {
      const t = input.ac.targetTemp;
      if (typeof t !== 'number' || !Number.isFinite(t) || t < AC_TEMP_MIN || t > AC_TEMP_MAX) {
        errors.push(
          `ac.targetTemp must be ${AC_TEMP_MIN}-${AC_TEMP_MAX} °C or null; got ${JSON.stringify(t)}`,
        );
      }
    }
  }
  if (errors.length > 0 || !seed) return { ok: false, errors };

  const values = seedValues(seed);
  const defaultRoom = options.defaultTargetTempRoom ?? DEFAULT_TARGET_TEMP_ROOM;

  // Room target and heating mode are coupled; resolve them together.
  let roomC: number | null =
    input.targetTempRoom === undefined
      ? tempFromCode(values.target_temp_room)
      : input.targetTempRoom === 0
        ? null
        : input.targetTempRoom;
  let mode =
    input.heatingMode === undefined ? values.heating_mode : HEATING_MODE_CODES[input.heatingMode];
  if (input.targetTempRoom !== undefined && input.heatingMode === undefined) {
    // A target alone switches the heating on (with the current or default mode) or off.
    if (roomC === null) mode = 0;
    else if (mode === 0) mode = HEATING_MODE_CODES.eco;
  }
  if (mode === 0) roomC = null;
  else if (roomC === null) roomC = defaultRoom;
  values.target_temp_room = tempToCode(roomC === null ? null : Math.round(roomC));
  values.heating_mode = mode;

  if (water !== undefined) values.target_temp_water = tempToCode(water === 0 ? null : water);

  if (input.ac) {
    if (input.ac.mode !== undefined) values.ac_mode = AC_MODE_CODES[input.ac.mode];
    if (input.ac.fanSpeed !== undefined) values.ac_fan_speed = AC_FAN_CODES[input.ac.fanSpeed];
    // Switching the AC off also writes the fan as off (0x70): every "AC off"
    // upload in the captures carried it, while a heating command with the AC
    // already off carried whatever fan speed frame 0x17 showed.
    if (input.ac.mode === 'off') values.ac_fan_speed = AC_FAN_OFF;
    const acTarget =
      input.ac.targetTemp === undefined ? tempFromCode(values.ac_target_temp) : input.ac.targetTemp;
    values.ac_target_temp = acCarriesSetpoint(values.ac_mode)
      ? tempToCode(acTarget === null ? null : Math.round(acTarget))
      : 0;
  }

  return { ok: true, command: { touches, values, requested: input } };
}

function writeForm(spec: CommandSpec, values: WriteValues): UploadBuffer {
  return {
    cid: spec.cidWrite,
    payload: encodeFields(spec, values as unknown as Record<string, number>),
  };
}

/**
 * The buffers to upload for a command, in the order the real box sends them.
 * `full` reproduces the box; `minimal` is inetbox.py's single settings buffer,
 * kept as an experiment to learn what the extra buffers are for.
 */
export function planUploads(
  command: ValidatedCommand,
  sequence: 'full' | 'minimal' = 'full',
): UploadBuffer[] {
  const v = command.values;
  // Every AC command in the captures went up as the same 0x34 twice, 2.2 s
  // apart - the same doubling as the settings buffer in a heating command.
  if (!command.touches.heating) {
    return sequence === 'minimal'
      ? [writeForm(COMMAND_AC, v)]
      : [writeForm(COMMAND_AC, v), writeForm(COMMAND_AC, v)];
  }
  if (sequence === 'minimal') return [writeForm(COMMAND_STATUS, v)];
  return [
    writeForm(COMMAND_ENERGY, v),
    writeForm(COMMAND_STATUS, v),
    writeForm(COMMAND_STATUS, v),
    writeForm(COMMAND_AC, v),
  ];
}

/** The 38-byte status buffer for one planned upload, once a counter is known. */
export function uploadBuffer(upload: UploadBuffer, commandCounter: number): Uint8Array {
  return encodeStatusBuffer({ cid: upload.cid, commandCounter, payload: upload.payload });
}
