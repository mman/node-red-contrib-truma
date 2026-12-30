/**
 * The heater as something to control, derived from the state.
 *
 * `TrumaState` is faithful to the bus: two sections for two sources, every
 * field as the protocol names it, enumerations as code-and-label pairs. That
 * is the right shape for understanding the bus and the wrong one for a
 * thermostat tile, which wants to know three things - is the heating on, what
 * is it set to, is it actually heating right now - and does not want to learn
 * that the answer to the third is bit 7 of frame 0x22 byte 1.
 *
 * So this is a second view over the same state, flat and in the vocabulary
 * of intent.ts, with the signals chosen from the captures:
 *
 *  - `heating.active` is the panel's "heating on" status and nothing else.
 *    `operating_status` reports 7 for water-only and fan-only vent too, so it
 *    cannot tell whether the room is being heated. It is read as a bit, not a
 *    whole byte: the same state arrives as 0xf0 or 0xd0 depending on a second
 *    flag in that byte, and comparing the byte missed the 0xd0 half - see
 *    CP_PLUS_DISPLAY_ROOM_HEATING.
 *  - `water.active` is the boiler status reporting "heating" rather than
 *    "done" - 0x11 for eco, 0x31 for hot and for boost.
 *  - `fault.active` holds while the error code is non-zero or the panel's
 *    second status byte says error. The code alternates with zero during a
 *    fault, so on its own it would flicker; the status byte is steady, and
 *    it appears in no healthy capture.
 *
 * Values are null until the bus has said what they are, as everywhere else.
 * `pending` is the command in flight, so that a consumer can show what was
 * asked for while the CP Plus takes its half a minute to confirm it.
 *
 * Pure: state in, control out.
 */

import type {
  AcFanLabel,
  AcModeLabel,
  EnergySourceLabel,
  HeatingModeLabel,
  WaterLabel,
} from './command.js';
import { CP_PLUS_DISPLAY_ROOM_HEATING, type Enumerated } from './conversions.js';
import { AC_MODES, ENERGY_SOURCES, HEATING_MODES, WATER_MODES, type Intent } from './intent.js';
import type { CommandPhase } from './slave.js';
import type { TrumaState } from './state.js';

/** Fan as reported; `off` and `auto` are seen on the bus but cannot be asked for. */
export type AcFan = 'off' | 'low' | 'mid' | 'high' | 'night' | 'auto';
const AC_FANS_SEEN: readonly AcFan[] = ['off', 'low', 'mid', 'high', 'night', 'auto'];

export type ControlMode = 'passive' | 'dry-run' | 'active';

export interface PendingCommand {
  id: string;
  phase: CommandPhase;
  intent: Intent;
  /** How long ago it was asked for, in ms. */
  sinceMs: number;
}

export interface TrumaControl {
  heating: {
    on: boolean | null;
    mode: HeatingModeLabel | null;
    /** °C; null when off or unknown - `on` tells which. */
    target: number | null;
    /**
     * The setpoint switching on will use: the last one a UI chose while the
     * heating was off, else the last one it ran at. Held by the truma node,
     * so every adapter switches on at the same temperature.
     */
    nextTarget: number | null;
    current: number | null;
    /** The room is being heated right now. */
    active: boolean | null;
  };
  water: {
    mode: WaterLabel | null;
    /** °C as the panel reports it; 200 means boost. */
    target: number | null;
    current: number | null;
    /** The boiler is heating right now. */
    active: boolean | null;
  };
  ac: {
    /** Any mode but off, vent included. */
    on: boolean | null;
    mode: AcModeLabel | null;
    fan: AcFan | null;
    target: number | null;
    /** As for the heating; the Aventa reports a target while off, this may differ from it. */
    nextTarget: number | null;
    /** The fan switching on will use: the one the unit last ran at, held by the truma node. */
    nextFan: AcFanLabel | null;
    /** The air conditioner's own sensor. */
    current: number | null;
    /** No better signal than `on` is decoded yet. */
    active: boolean | null;
  };
  energy: {
    /** Which fuel the heater runs on; null until known. */
    source: EnergySourceLabel | null;
    /** Electric power in watts: 0 on gas, 900 or 1800 otherwise. */
    power: number | null;
  };
  fault: {
    /** The panel's error code, e.g. 632; null when none. */
    code: number | null;
    active: boolean;
  };
  bus: {
    /** Frames are arriving and the master is polling. */
    live: boolean;
    settingsKnown: boolean;
    acKnown: boolean;
    txEnabled: boolean;
    inetboxPresent: boolean;
    mode: ControlMode;
    persistedAgeMs: number | null;
  };
  pending: PendingCommand | null;
}

export interface ControlInputs {
  state: TrumaState;
  live: boolean;
  txEnabled: boolean;
  mode: ControlMode;
  persistedAgeMs: number | null;
  pending: PendingCommand | null;
  /** What the node holds as the next values; see TrumaControl.heating.nextTarget. */
  remembered?: { heating: number | null; ac: number | null; acFan?: AcFanLabel | null };
}

/** The boiler status codes that mean "heating" rather than "done". */
const WATER_HEATING_CODES: readonly number[] = [0x11, 0x31];
/** Frame 0x22 byte 3: the panel's own word for a fault. */
const HEATING_STATUS_2_ERROR = 0x05;

/** The water setpoint behind each mode; `off` is "not set". */
export const WATER_MODE_TARGETS: Readonly<Record<WaterLabel, number | null>> = {
  off: null,
  eco: 40,
  hot: 60,
  boost: 200,
};

export function waterModeOf(target: number | null): WaterLabel | null {
  if (target === null || target === 0) return 'off';
  for (const mode of WATER_MODES) if (WATER_MODE_TARGETS[mode] === target) return mode;
  return null;
}

/** A label from an enumeration, but only when it is one of the known set. */
function labelIn<T extends string>(e: Enumerated | null, known: readonly T[]): T | null {
  if (!e || !e.known) return null;
  return (known as readonly string[]).includes(e.label) ? (e.label as T) : null;
}

export function deriveControl(inputs: ControlInputs): TrumaControl {
  const { settings, display, ac, meta } = inputs.state;
  const known = meta.settingsKnown;

  const heatingMode = known ? labelIn(settings.heatingMode, HEATING_MODES) : null;
  const waterMode = known ? waterModeOf(settings.targetTempWater) : null;
  const acMode = labelIn(ac.mode, AC_MODES);
  const errorCode =
    settings.errorCode !== null && settings.errorCode > 0 ? settings.errorCode : null;

  return {
    heating: {
      on: heatingMode === null ? null : heatingMode !== 'off',
      mode: heatingMode,
      target: known ? settings.targetTempRoom : null,
      nextTarget: inputs.remembered?.heating ?? null,
      current: settings.currentTempRoom ?? display.currentTempRoom,
      active:
        display.cpPlusDisplayStatus === null
          ? null
          : (display.cpPlusDisplayStatus.code & CP_PLUS_DISPLAY_ROOM_HEATING) !== 0,
    },
    water: {
      mode: waterMode,
      target: known ? settings.targetTempWater : null,
      current: settings.currentTempWater ?? display.currentTempWater,
      active:
        display.heatingStatus === null
          ? null
          : WATER_HEATING_CODES.includes(display.heatingStatus.code),
    },
    ac: {
      on: acMode === null ? null : acMode !== 'off',
      mode: acMode,
      fan: labelIn(ac.fanSpeed, AC_FANS_SEEN),
      target: ac.targetTemp,
      nextTarget: inputs.remembered?.ac ?? null,
      nextFan: inputs.remembered?.acFan ?? null,
      current: ac.ambientTemp,
      active: acMode === null ? null : acMode !== 'off',
    },
    energy: {
      source: known ? labelIn(settings.energyMix, ENERGY_SOURCES) : null,
      power: known ? settings.elPowerLevel : null,
    },
    fault: {
      code: errorCode,
      active: errorCode !== null || display.heatingStatus2?.code === HEATING_STATUS_2_ERROR,
    },
    bus: {
      live: inputs.live,
      settingsKnown: known,
      acKnown: ac.mode !== null,
      txEnabled: inputs.txEnabled,
      inetboxPresent: meta.inetboxPresent,
      mode: inputs.mode,
      persistedAgeMs: inputs.persistedAgeMs,
    },
    pending: inputs.pending,
  };
}

/**
 * The control view as it will look once an intent has been carried out, with
 * the exclusivity policy applied the way the planner will apply it. For
 * showing a request as done before the CP Plus confirms it - which takes
 * half a minute, longer than any dashboard will wait. The `active` fields are
 * left as they are: they report what is happening, not what was asked.
 */
export function projectIntent(control: TrumaControl, intent: Intent): TrumaControl {
  const next: TrumaControl = {
    ...control,
    heating: { ...control.heating },
    water: { ...control.water },
    ac: { ...control.ac },
    energy: { ...control.energy },
  };
  const e = intent.energy;
  if (e) {
    // The planner's coupling: gas is 0 W, an electric source keeps or defaults its power.
    if (e.source !== undefined) next.energy.source = e.source;
    if (next.energy.source === 'gas') next.energy.power = 0;
    else if (e.power !== undefined) next.energy.power = e.power;
    else if (!next.energy.power) next.energy.power = 900;
  }
  const h = intent.heating;
  if (h) {
    if (h.on === false || h.mode === 'off') {
      next.heating.on = false;
      next.heating.mode = 'off';
      next.heating.target = null;
    } else {
      if (h.mode !== undefined) next.heating.mode = h.mode;
      else if (!next.heating.mode || next.heating.mode === 'off') next.heating.mode = 'eco';
      next.heating.on = true;
      if (h.target !== undefined) next.heating.target = h.target;
    }
  }
  const w = intent.water;
  if (w?.mode !== undefined) {
    next.water.mode = w.mode;
    next.water.target = WATER_MODE_TARGETS[w.mode];
  }
  const a = intent.ac;
  if (a) {
    if (a.on === false || a.mode === 'off') {
      next.ac.on = false;
      next.ac.mode = 'off';
      next.ac.fan = 'off';
      next.ac.target = null;
    } else {
      if (a.mode !== undefined) next.ac.mode = a.mode;
      else if (!next.ac.mode || next.ac.mode === 'off') next.ac.mode = 'auto';
      next.ac.on = true;
      if (a.fan !== undefined) next.ac.fan = a.fan;
      if (a.target !== undefined) next.ac.target = a.target;
      // The box writes no setpoint for vent.
      if (next.ac.mode === 'vent') next.ac.target = null;
    }
  }
  // The policy: one appliance switching on switches the other off.
  if (h && next.heating.on && (!a || a.on !== true) && next.ac.on) {
    next.ac.on = false;
    next.ac.mode = 'off';
    next.ac.fan = 'off';
    next.ac.target = null;
  }
  if (a && next.ac.on && (!h || h.on !== true) && next.heating.on) {
    next.heating.on = false;
    next.heating.mode = 'off';
    next.heating.target = null;
  }
  return next;
}
