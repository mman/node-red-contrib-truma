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
 *  - The upload sequence is the box's choice, not the CP Plus's demand. One
 *    session's heating command was four uploads in a fixed order - the energy
 *    buffer (0x36), the settings buffer (0x32) twice, and the air-conditioning
 *    buffer (0x34) - and an AC change the 0x34 buffer twice; a later session's
 *    box sent no 0x36 at all, one 0x34 per AC change, and 0x32 then 0x34 for
 *    an energy change. The CP Plus accepted every variant. What is kept here:
 *    the four-buffer heating sequence, which this code has proven on the real
 *    bus, and the box's own shortest sequences for the rest. All three buffer
 *    kinds carry the new water setpoint and the same energy mix and power.
 *    The box writes the AC setpoint as zero for off and for vent, even while
 *    frame 0x17 still shows one, and the fan as 0x77 whenever the mode is
 *    auto - which only the captures could tell us.
 *
 * Pure: values in, validated values and byte buffers out.
 */

import { AC_FAN_SPEED, AC_MODE } from './ac.js';
import {
  EL_POWER_LEVELS,
  ENERGY_MIX,
  HEATING_MODE,
  TARGET_TEMP_WATER_VALUES,
  tempFromCode,
  tempToCode,
} from './conversions.js';
import {
  COMMAND_AC,
  COMMAND_ENERGY,
  COMMAND_STATUS,
  COMMAND_TIME,
  decodeFieldsToObject,
  encodeFields,
  type CommandSpec,
} from './fields.js';
import { encodeStatusBuffer } from './statusbuffer.js';

export type HeatingModeLabel = 'off' | 'eco' | 'high' | 'boost';
export type WaterLabel = 'off' | 'eco' | 'hot' | 'boost';
export type AcModeLabel = 'off' | 'vent' | 'cool' | 'hot' | 'auto';
export type AcFanLabel = 'low' | 'mid' | 'high' | 'night';
export type EnergySourceLabel = 'gas' | 'electricity' | 'mix';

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
  energy?: {
    source?: EnergySourceLabel;
    /** Watts, 900 or 1800; only with electricity or mix. */
    power?: number;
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
  /** Payload of the last clock buffer (cid 0x15) the CP Plus pushed. */
  time?: Uint8Array;
  timeTMs?: number;
  /**
   * The two setpoints frame 0x20 broadcasts, and when it last did. Not a
   * source for a write - the display carries neither the heating mode nor the
   * electric power - but a way to tell a settings buffer that is merely old
   * from one that is out of date; see seedCorroborated.
   */
  display?: { targetTempRoom: number | null; targetTempWater: number | null };
  displayTMs?: number;
}

/** A time of day to write to the CP Plus clock. */
export interface ClockTime {
  hours: number;
  minutes: number;
  seconds: number;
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
  touches: { heating: boolean; ac: boolean; energy: boolean };
  values: WriteValues;
  requested: TrumaCommandInput;
}

export interface ValidateOptions {
  /** Room setpoint to fall back on when a heating mode is asked for without one. */
  defaultTargetTempRoom?: number;
  /** AC setpoint to fall back on when a mode that carries one is asked for without one. */
  defaultTargetTempAc?: number;
  /** Oldest status buffer that may seed a write, in ms. */
  seedMaxAgeMs?: number;
  /** Oldest AC frame that may seed an AC write, in ms. */
  acSeedMaxAgeMs?: number;
  /** "Now", for the age checks. */
  tMs?: number;
}

export const DEFAULT_TARGET_TEMP_ROOM = 18;
/** The AC setpoint a cool, hot or auto switch-on gets when nothing names one. */
export const DEFAULT_TARGET_TEMP_AC = 25;
/**
 * How old an uncorroborated settings buffer may be and still seed a write.
 *
 * This was 180 s, on the understanding that the CP Plus pushes its settings
 * every 57-72 s at rest. Mostly it does - but not reliably. The gaps in a
 * 30-minute idle recording are 52, 632, 55, 2, 4, 2, 680, 60, 60 and 149
 * seconds: about a minute as a rule, with occasional holes of ten minutes or
 * more, and three idle recordings of four to ten minutes fall entirely inside
 * such a hole. Nine days of journal from a live installation put numbers on
 * how often that bites: of 44 commands, 42 found a buffer younger than 180 s
 * and two were refused with it 342 s and 610 s old. The panel was not broken
 * and nothing had changed - the limit was simply tighter than the hole.
 *
 * 900 s covers every gap measured so far, but the number is a backstop, not
 * the real test: seedCorroborated is what establishes that a buffer is still
 * current, and no recording is long enough to call any limit the maximum.
 */
export const SEED_MAX_AGE_MS = 900_000;
/** Frame 0x17 is broadcast every few hundred milliseconds. */
export const AC_SEED_MAX_AGE_MS = 10_000;
/** Frame 0x20 is broadcast several times a second, like 0x17. */
export const DISPLAY_MAX_AGE_MS = 10_000;
export const ROOM_TEMP_MIN = 5;
export const ROOM_TEMP_MAX = 30;
export const AC_TEMP_MIN = 16;
export const AC_TEMP_MAX = 30;
/** The electric power the heater runs at on shore power; 0 belongs to gas alone. */
export const EL_POWERS: readonly number[] = EL_POWER_LEVELS.filter((w) => w > 0);
/** The power an electric source gets when none was asked for and none is running. */
export const DEFAULT_EL_POWER = 900;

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
/** What the box writes for the fan in auto mode: the unit chooses. */
export const AC_FAN_AUTO = 0x77;
const ENERGY_SOURCE_CODES: Record<EnergySourceLabel, number> = {
  gas: 0b01,
  electricity: 0b10,
  mix: 0b11,
};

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
    energySource: ENERGY_MIX[v.energy_mix] ?? v.energy_mix,
    elPowerLevel: v.el_power_level,
    acMode: AC_MODE[v.ac_mode] ?? v.ac_mode,
    acFanSpeed: AC_FAN_SPEED[v.ac_fan_speed] ?? v.ac_fan_speed,
    acTargetTemp: tempFromCode(v.ac_target_temp),
  };
}

/** The writable values currently in force, read out of a seed. */
export function seedValues(seed: WriteSeed): WriteValues {
  const s = decodeFieldsToObject(COMMAND_STATUS, seed.status, 'read');
  const num = (v: unknown) => (typeof v === 'number' ? v : 0);
  const acMode = seed.ac?.mode ?? 0;
  return {
    target_temp_room: num(s.target_temp_room),
    heating_mode: num(s.heating_mode),
    target_temp_water: num(s.target_temp_water),
    energy_mix: num(s.energy_mix),
    el_power_level: num(s.el_power_level),
    ac_mode: acMode,
    // Frame 0x17 reports the speed the unit actually picked; the box writes
    // "let it pick" whenever the mode is auto, so a write merged into an auto
    // seed must carry that, not the momentary speed.
    ac_fan_speed: acMode === AC_MODE_CODES.auto ? AC_FAN_AUTO : (seed.ac?.fanSpeed ?? 0x71),
    ac_target_temp: seed.ac && acCarriesSetpoint(acMode) ? tempToCode(seed.ac.targetTemp) : 0,
  };
}

/**
 * Does the live bus still agree with the seed's setpoints?
 *
 * The age limit exists because a write merges into the last settings buffer,
 * so a buffer that no longer describes the appliance would carry the stale
 * fields back onto it. Age is a poor proxy for that. The CP Plus pushes within
 * seconds of anything changing - a write of ours is confirmed by a push 3 to
 * 94 s later, median 18 - and keeps pushing at about a minute once everything
 * is settled, but with holes that reach eleven minutes for no visible reason.
 * Nothing distinguishes a hole from a settled appliance except its length, and
 * a long run with no changes at all is the normal way these systems are used:
 * on the live installation the longest run with no change was 52 hours, and a
 * command 37 hours into one was accepted because a push with nothing in it had
 * arrived within the previous three minutes.
 *
 * So a buffer's age says something about the panel's mood and nothing about
 * whether the buffer is right.
 *
 * Frame 0x20, meanwhile, broadcasts the room and water setpoints several
 * times a second whatever else happens. If those still match the buffer, the
 * buffer is current regardless of how long ago it arrived, and a write may
 * safely merge into it. That is a test of the thing actually in question,
 * which no timeout can be.
 *
 * What it cannot cover: the heating mode and the electric power level are not
 * in any display frame, so a panel-side change to those with every one of its
 * pushes missed would still be overwritten. Each change pushes repeatedly, so
 * missing all of them takes a silent bus rather than a dropped frame - and an
 * uncorroborated buffer still has to pass the age limit.
 */
export function seedCorroborated(
  seed: WriteSeed,
  now: number | undefined,
  maxAgeMs: number = DISPLAY_MAX_AGE_MS,
): boolean {
  if (seed.status.length === 0 || !seed.display || seed.displayTMs === undefined) return false;
  // A display reading as old as the buffer corroborates nothing.
  if (now === undefined || now - seed.displayTMs > maxAgeMs) return false;
  const values = seedValues(seed);
  const same = (a: number | null, b: number | null) =>
    a === null || b === null ? a === b : Math.abs(a - b) < 0.05;
  return (
    same(seed.display.targetTempRoom, tempFromCode(values.target_temp_room)) &&
    same(seed.display.targetTempWater, tempFromCode(values.target_temp_water))
  );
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
 * Whether frame 0x17 reports what an AC write asked for. The fan is compared
 * only where the write chose it: not when the unit is off, and not in auto,
 * where the write says "choose" and the frame reports the choice.
 */
export function acReportMatches(
  v: WriteValues,
  report: { mode: number; fanSpeed: number; targetTemp: number | null },
): boolean {
  const wantTarget = v.ac_target_temp === 0 ? null : tempFromCode(v.ac_target_temp);
  const fanChosen = v.ac_mode !== 0 && v.ac_fan_speed !== AC_FAN_AUTO;
  return (
    report.mode === v.ac_mode &&
    (!fanChosen || report.fanSpeed === v.ac_fan_speed) &&
    (wantTarget === null || report.targetTemp === wantTarget)
  );
}

/**
 * Check a request against the seed and the rules, and merge it.
 *
 * The rules are inetbox.py's, learned on real hardware: a room target below
 * 5 °C means off; off means a zero target; a heating mode without a usable
 * target gets the default; water takes only the four values the panel
 * offers. A boost at a low target is sent as asked - the panel refused one at
 * 17 °C once, but the threshold is unknown, so its answer is reported rather
 * than guessed. Gas takes no electric power and the electric sources need
 * one, as the app sends them; the fan cannot be chosen in auto, as the app
 * will not let it be.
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
    energy: input.energy !== undefined && Object.keys(input.energy).length > 0,
  };
  if (!touches.heating && !touches.ac && !touches.energy) errors.push('nothing to set');

  if (!seed) {
    errors.push('no settings buffer from the CP Plus yet; a write needs one to merge into');
  } else if (
    now !== undefined &&
    now - seed.statusTMs > (options.seedMaxAgeMs ?? SEED_MAX_AGE_MS) &&
    !seedCorroborated(seed, now)
  ) {
    errors.push(
      `the last settings buffer is ${((now - seed.statusTMs) / 1000).toFixed(0)}s old and frame 0x20 does not confirm its setpoints; refusing to write on top of stale values`,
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
  if (input.energy) {
    if (input.energy.source !== undefined && !(input.energy.source in ENERGY_SOURCE_CODES)) {
      errors.push(
        `energy.source must be one of gas, electricity, mix; got ${JSON.stringify(input.energy.source)}`,
      );
    }
    if (input.energy.power !== undefined && !EL_POWERS.includes(input.energy.power)) {
      errors.push(
        `energy.power must be one of ${EL_POWERS.join(', ')} W; got ${JSON.stringify(input.energy.power)}`,
      );
    }
    if (input.energy.source === 'gas' && input.energy.power !== undefined) {
      errors.push('energy.power cannot be set with energy.source gas; gas takes no electric power');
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

  if (input.energy) {
    // Source and power are coupled the way the app sends them: gas is always
    // 0 W, and the electric sources carry the power already running, or the
    // default when none was. A power alone needs an electric source to apply to.
    if (input.energy.source !== undefined) {
      values.energy_mix = ENERGY_SOURCE_CODES[input.energy.source];
    }
    const electric = values.energy_mix !== ENERGY_SOURCE_CODES.gas;
    if (input.energy.power !== undefined) {
      if (!electric) {
        return {
          ok: false,
          errors: ['energy.power needs energy.source electricity or mix; the heater is on gas'],
        };
      }
      values.el_power_level = input.energy.power;
    } else if (!electric) {
      values.el_power_level = 0;
    } else if (values.el_power_level === 0) {
      values.el_power_level = DEFAULT_EL_POWER;
    }
  }

  if (input.ac) {
    if (input.ac.mode !== undefined) values.ac_mode = AC_MODE_CODES[input.ac.mode];
    if (input.ac.fanSpeed !== undefined) values.ac_fan_speed = AC_FAN_CODES[input.ac.fanSpeed];
    // Switching the AC off also writes the fan as off (0x70): every "AC off"
    // upload in the captures carried it, while a heating command with the AC
    // already off carried whatever fan speed frame 0x17 showed.
    if (input.ac.mode === 'off') values.ac_fan_speed = AC_FAN_OFF;
    if (values.ac_mode === AC_MODE_CODES.auto) {
      // The app greys the fan out in auto, and every auto upload ever seen
      // - two from the panel, two from the app - carried 0x77.
      if (input.ac.fanSpeed !== undefined) {
        return {
          ok: false,
          errors: ['ac.fanSpeed cannot be set in auto mode; the unit chooses its own speed'],
        };
      }
      values.ac_fan_speed = AC_FAN_AUTO;
    } else if (values.ac_fan_speed === AC_FAN_AUTO) {
      // Leaving auto for a mode that needs a speed, without naming one.
      values.ac_fan_speed = input.ac.mode === 'off' ? AC_FAN_OFF : AC_FAN_CODES.low;
    }
    // A mode that carries a setpoint must carry one: the request's, else the
    // one running (the seed's; zero while the unit is off), else the default.
    // Without this a switch-on from a unit that was off would write 0 °C.
    let acTarget =
      input.ac.targetTemp === undefined ? tempFromCode(values.ac_target_temp) : input.ac.targetTemp;
    if (acCarriesSetpoint(values.ac_mode) && (acTarget === null || acTarget === 0))
      acTarget = options.defaultTargetTempAc ?? DEFAULT_TARGET_TEMP_AC;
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
 * `full` reproduces the box; `minimal` is inetbox.py's single buffer, kept as
 * an experiment to learn what the extra buffers are for.
 */
export function planUploads(
  command: ValidatedCommand,
  sequence: 'full' | 'minimal' = 'full',
): UploadBuffer[] {
  const v = command.values;
  if (command.touches.heating) {
    if (sequence === 'minimal') return [writeForm(COMMAND_STATUS, v)];
    return [
      writeForm(COMMAND_ENERGY, v),
      writeForm(COMMAND_STATUS, v),
      writeForm(COMMAND_STATUS, v),
      writeForm(COMMAND_AC, v),
    ];
  }
  if (command.touches.energy) {
    // An energy change from the app went up as the settings buffer and then
    // the AC buffer, the new mix and power in both.
    if (sequence === 'minimal') return [writeForm(COMMAND_STATUS, v)];
    return [writeForm(COMMAND_STATUS, v), writeForm(COMMAND_AC, v)];
  }
  // Every AC command in the first session's captures went up as the same
  // 0x34 twice, 2.2 s apart - the same doubling as the settings buffer in a
  // heating command. The box of a later session sent it once; both worked.
  return sequence === 'minimal'
    ? [writeForm(COMMAND_AC, v)]
    : [writeForm(COMMAND_AC, v), writeForm(COMMAND_AC, v)];
}

/** The 38-byte status buffer for one planned upload, once a counter is known. */
export function uploadBuffer(upload: UploadBuffer, commandCounter: number): Uint8Array {
  return encodeStatusBuffer({ cid: upload.cid, commandCounter, payload: upload.payload });
}

/**
 * How far the panel's clock may read from what a write would have left it
 * at, for the write to count as landed: the time sent plus the time since the
 * upload, give or take the panel's own delay in applying the buffer. Wide
 * enough for that, narrow enough that a panel which ignored the write is
 * caught unless it was already right to within this.
 */
export const CLOCK_CONFIRM_TOLERANCE_MS = 10_000;

const SECONDS_PER_DAY = 86_400;

/**
 * The clock write: the last clock buffer the CP Plus pushed with the time of
 * day replaced and everything else - the constant bytes, the display mode, the
 * clock source - echoed as it came. inetbox.py sends the same, and the panel
 * takes it; the real box has never been seen writing cid 0x14 at all.
 */
export function clockUpload(seedTime: Uint8Array, time: ClockTime): UploadBuffer {
  const payload = new Uint8Array(COMMAND_TIME.writeLen);
  payload.set(seedTime.subarray(0, COMMAND_TIME.writeLen));
  payload[0] = time.hours;
  payload[1] = time.minutes;
  payload[2] = time.seconds;
  return { cid: COMMAND_TIME.cidWrite, payload };
}

/**
 * Whether a clock push, `elapsedMs` after the write went out, reads what the
 * write would have left the panel at. Only a push after the upload can say so:
 * one from before it tells nothing about whether the panel took the write.
 */
export function clockMatches(sent: ClockTime, pushed: Uint8Array, elapsedMs: number): boolean {
  if (pushed.length < 3) return false;
  const sentS = sent.hours * 3600 + sent.minutes * 60 + sent.seconds;
  const pushedS = pushed[0]! * 3600 + pushed[1]! * 60 + pushed[2]!;
  const expectedS = sentS + elapsedMs / 1000;
  // The signed distance around the day, so a push just past midnight is
  // judged against a write just before it.
  let delta = (pushedS - expectedS) % SECONDS_PER_DAY;
  if (delta > SECONDS_PER_DAY / 2) delta -= SECONDS_PER_DAY;
  if (delta < -SECONDS_PER_DAY / 2) delta += SECONDS_PER_DAY;
  return Math.abs(delta) * 1000 <= CLOCK_CONFIRM_TOLERANCE_MS;
}

/** "HH:MM:SS", for notices. */
export function describeClock(time: ClockTime): string {
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return `${pad2(time.hours)}:${pad2(time.minutes)}:${pad2(time.seconds)}`;
}
