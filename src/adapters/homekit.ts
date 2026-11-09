/**
 * The heater as HomeKit accessories, for node-red-contrib-homekit-bridged.
 *
 * HomeKit has no heater with a fan level, no boiler, no notion of "eco", and
 * no control with named steps. What it has is a Thermostat (off/heat, a
 * setpoint, the current temperature), a HeaterCooler (on/off, auto/heat/cool,
 * thresholds, a fan speed), a Fan, a Switch and a TemperatureSensor. The
 * heater is spread over them like this:
 *
 *   room    Thermostat, off or heat, 5-30 °C, with three linked Switches for
 *           the level - Eco, High, Boost - of which at most one is on. All
 *           off is the heating off; "heat" on the thermostat is on at the
 *           last level.
 *   water   TemperatureSensor for the boiler, with three linked Switches for
 *           the level - Eco, Hot, Boost - likewise. The boiler's temperature
 *           is a level, not a dial, so there is no thermostat to turn.
 *   ac      HeaterCooler for auto, hot and cool with its fan speed, and a
 *           linked Fan which on its own is ventilation.
 *   sensors two more TemperatureSensors, for the room and the air
 *           conditioner's own sensor.
 *
 * A Thermostat rather than a HeaterCooler for the Combi because Siri can set
 * a Thermostat's temperature directly, and only a Thermostat has one; the
 * HeaterCooler has two thresholds, and "set it to 21" over Siri lands on the
 * wrong one often enough to be reported as a bug in every bridge.
 *
 * Switches rather than a fan speed for a level, because a fan is a slider
 * with no names on it, and one switch per level is the one way HomeKit shows
 * a choice of named states. The adapters keep them exclusive: switching one
 * on asks for that level, and the state that follows - the command in
 * flight is projected onto every adapter - turns the others off.
 *
 * Each role is one service node on the NRCHKB side and one adapter node on
 * this side. The mapping is a table in two directions over the control view;
 * the memory holds what HomeKit shows but the heater has no value for - the
 * setpoint of a thermostat that is off, the fan speed of a unit that is not
 * running - so that switching on brings back what was last chosen.
 *
 * Pure: control in, characteristics out, and back.
 */

import type { AcFanLabel, AcModeLabel, HeatingModeLabel, WaterLabel } from '../truma/command.js';
import type { TrumaControl } from '../truma/control.js';
import type { Intent } from '../truma/intent.js';
import { sameAsLastOut, type AdapterMapping, type OutValues } from './core.js';

export const HOMEKIT_ROLES = [
  'room-thermostat',
  'room-eco',
  'room-high',
  'room-boost',
  'sensor-water',
  'water-eco',
  'water-hot',
  'water-boost',
  'ac-heatercooler',
  'ac-fan',
  'sensor-room',
  'sensor-ac',
] as const;
export type HomekitRole = (typeof HOMEKIT_ROLES)[number];

export function isHomekitRole(v: unknown): v is HomekitRole {
  return typeof v === 'string' && (HOMEKIT_ROLES as readonly string[]).includes(v);
}

/** The HAP service each role is wired to. */
export const SERVICE_FOR_ROLE: Readonly<Record<HomekitRole, string>> = {
  'room-thermostat': 'Thermostat',
  'room-eco': 'Switch',
  'room-high': 'Switch',
  'room-boost': 'Switch',
  'water-eco': 'Switch',
  'water-hot': 'Switch',
  'water-boost': 'Switch',
  'ac-heatercooler': 'HeaterCooler',
  'ac-fan': 'Fanv2',
  'sensor-room': 'TemperatureSensor',
  'sensor-water': 'TemperatureSensor',
  'sensor-ac': 'TemperatureSensor',
};

/**
 * Roles that are linked services of another, with the parent they link to.
 * The water switches hang off the boiler's temperature sensor: that is the
 * "Hot Water" accessory, a reading and three levels.
 */
export const PARENT_FOR_ROLE: Readonly<Partial<Record<HomekitRole, HomekitRole>>> = {
  'room-eco': 'room-thermostat',
  'room-high': 'room-thermostat',
  'room-boost': 'room-thermostat',
  'water-eco': 'sensor-water',
  'water-hot': 'sensor-water',
  'water-boost': 'sensor-water',
  'ac-fan': 'ac-heatercooler',
};

/** The level each switch stands for. A level switch is on while the heater is at its level. */
const ROOM_LEVEL = {
  'room-eco': 'eco',
  'room-high': 'high',
  'room-boost': 'boost',
} as const satisfies Record<string, Exclude<HeatingModeLabel, 'off'>>;
const WATER_LEVEL = {
  'water-eco': 'eco',
  'water-hot': 'hot',
  'water-boost': 'boost',
} as const satisfies Record<string, Exclude<WaterLabel, 'off'>>;

/**
 * The "Characteristic Properties" JSON for each role's service node. This is
 * what makes the Home app offer only Off and Heat on the Combi, and a 5-30 °C
 * dial rather than HomeKit's 10-38. Keys with an object also add that
 * optional characteristic to the service.
 */
export const CHARACTERISTIC_PROPERTIES: Readonly<Record<HomekitRole, Record<string, unknown>>> = {
  'room-thermostat': {
    TargetHeatingCoolingState: { validValues: [0, 1] },
    CurrentHeatingCoolingState: { validValues: [0, 1] },
    TargetTemperature: { minValue: 5, maxValue: 30, minStep: 1 },
  },
  'room-eco': {},
  'room-high': {},
  'room-boost': {},
  'water-eco': {},
  'water-hot': {},
  'water-boost': {},
  'ac-heatercooler': {
    TargetHeaterCoolerState: { validValues: [0, 1, 2] },
    CoolingThresholdTemperature: { minValue: 16, maxValue: 30, minStep: 1 },
    HeatingThresholdTemperature: { minValue: 16, maxValue: 30, minStep: 1 },
    RotationSpeed: { minValue: 0, maxValue: 100, minStep: 25 },
  },
  'ac-fan': {
    RotationSpeed: { minValue: 0, maxValue: 100, minStep: 25 },
  },
  'sensor-room': { StatusActive: true, StatusFault: true },
  'sensor-water': { StatusActive: true, StatusFault: true },
  'sensor-ac': { StatusActive: true, StatusFault: true },
};

// HAP values, from hap-nodejs's definitions. Two traps: HeaterCooler's AUTO
// is 0 where Thermostat's is 3, and HeaterCooler's "current" has an IDLE.
const THERMOSTAT_OFF = 0;
const THERMOSTAT_HEAT = 1;
const HC_AUTO = 0;
const HC_HEAT = 1;
const HC_COOL = 2;
const HC_INACTIVE = 0;
const HC_HEATING = 2;
const HC_COOLING = 3;
const INACTIVE = 0;
const ACTIVE = 1;

/** The AC fan on the same slider, four levels in steps of 25. */
const AC_SPEED: Readonly<Record<AcFanLabel, number>> = { night: 25, low: 50, mid: 75, high: 100 };
function acFanFromSpeed(speed: number): AcFanLabel | null {
  if (speed <= 0) return null;
  if (speed <= 37) return 'night';
  if (speed <= 62) return 'low';
  if (speed <= 87) return 'mid';
  return 'high';
}

const HC_STATE_FOR_MODE: Readonly<Partial<Record<AcModeLabel, number>>> = {
  auto: HC_AUTO,
  hot: HC_HEAT,
  cool: HC_COOL,
};
const MODE_FOR_HC_STATE: Readonly<Record<number, Exclude<AcModeLabel, 'off' | 'vent'>>> = {
  [HC_AUTO]: 'auto',
  [HC_HEAT]: 'hot',
  [HC_COOL]: 'cool',
};

export interface HomekitMemory {
  /** The room setpoint HomeKit shows while the heating is off. */
  roomTarget: number | null;
  /** The last temperature-controlled AC mode, for switching the unit on. */
  acMode: Exclude<AcModeLabel, 'off' | 'vent'>;
  acFan: AcFanLabel;
  acTarget: number | null;
  /** Last temperatures seen, held while the bus has none: HomeKit has no null. */
  temps: Partial<Record<'room' | 'water' | 'ac', number>>;
}

export function initialMemory(): HomekitMemory {
  return {
    roomTarget: null,
    acMode: 'auto',
    acFan: 'low',
    acTarget: null,
    temps: {},
  };
}

export interface HomekitOptions {
  /** Room setpoint to show, and to switch on at, before any has been seen. */
  defaultTarget: number;
}

/** Characteristics in, as NRCHKB delivers them: `{ Name: value }`. */
export type Characteristics = Record<string, unknown>;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round1 = (v: number) => Math.round(v * 10) / 10;

/** Remember what the control view says, where it says anything. */
function learn(control: TrumaControl, memory: HomekitMemory): HomekitMemory {
  const m: HomekitMemory = { ...memory, temps: { ...memory.temps } };
  if (control.heating.target !== null) m.roomTarget = control.heating.target;
  if (control.ac.mode === 'auto' || control.ac.mode === 'hot' || control.ac.mode === 'cool')
    m.acMode = control.ac.mode;
  // Only while running: switched off, frame 0x17 reports `low` whatever the
  // fan was, and the last speed actually chosen is the better memory.
  if (control.ac.on && control.ac.fan && control.ac.fan in AC_SPEED)
    m.acFan = control.ac.fan as AcFanLabel;
  if (control.ac.target !== null) m.acTarget = control.ac.target;
  if (control.heating.current !== null) m.temps.room = control.heating.current;
  if (control.water.current !== null) m.temps.water = control.water.current;
  if (control.ac.current !== null) m.temps.ac = control.ac.current;
  return m;
}

export function toCharacteristics(
  role: HomekitRole,
  control: TrumaControl,
  memory: HomekitMemory,
  options: HomekitOptions,
): { out: OutValues; memory: HomekitMemory } {
  const m = learn(control, memory);
  const out: OutValues = {};
  const temp = (key: 'room' | 'water' | 'ac') => {
    const v = m.temps[key];
    if (v !== undefined) out.CurrentTemperature = round1(v);
  };

  switch (role) {
    case 'room-thermostat':
      out.TargetHeatingCoolingState = control.heating.on ? THERMOSTAT_HEAT : THERMOSTAT_OFF;
      out.CurrentHeatingCoolingState = control.heating.active ? THERMOSTAT_HEAT : THERMOSTAT_OFF;
      out.TargetTemperature = Math.round(
        control.heating.target ?? m.roomTarget ?? options.defaultTarget,
      );
      out.TemperatureDisplayUnits = 0;
      temp('room');
      break;

    case 'room-eco':
    case 'room-high':
    case 'room-boost':
      out.On = control.heating.on === true && control.heating.mode === ROOM_LEVEL[role];
      break;

    case 'water-eco':
    case 'water-hot':
    case 'water-boost':
      out.On = control.water.mode === WATER_LEVEL[role];
      break;

    case 'ac-heatercooler': {
      const conditioning = control.ac.on === true && control.ac.mode !== 'vent';
      out.Active = conditioning ? ACTIVE : INACTIVE;
      out.TargetHeaterCoolerState =
        HC_STATE_FOR_MODE[control.ac.mode ?? 'off'] ?? HC_STATE_FOR_MODE[m.acMode]!;
      const target = control.ac.target ?? m.acTarget ?? 22;
      out.CoolingThresholdTemperature = Math.round(target);
      out.HeatingThresholdTemperature = Math.round(target);
      if (!conditioning) out.CurrentHeaterCoolerState = HC_INACTIVE;
      else if (control.ac.mode === 'hot') out.CurrentHeaterCoolerState = HC_HEATING;
      else if (control.ac.mode === 'cool') out.CurrentHeaterCoolerState = HC_COOLING;
      else
        out.CurrentHeaterCoolerState =
          control.ac.current !== null && control.ac.current > target ? HC_COOLING : HC_HEATING;
      out.RotationSpeed = AC_SPEED[m.acFan];
      temp('ac');
      break;
    }

    case 'ac-fan':
      out.Active = control.ac.on ? ACTIVE : INACTIVE;
      out.RotationSpeed = AC_SPEED[m.acFan];
      break;

    case 'sensor-room':
      temp('room');
      out.StatusActive = control.heating.current !== null && control.bus.live;
      out.StatusFault = control.fault.active ? 1 : 0;
      break;
    case 'sensor-water':
      temp('water');
      out.StatusActive = control.water.current !== null && control.bus.live;
      out.StatusFault = control.fault.active ? 1 : 0;
      break;
    case 'sensor-ac':
      temp('ac');
      out.StatusActive = control.ac.current !== null && control.bus.live;
      out.StatusFault = 0;
      break;
  }
  return { out, memory: m };
}

/**
 * What HomeKit asked for. One message may carry several characteristics -
 * switching on in a mode arrives as Active and TargetHeaterCoolerState
 * together - so they are read as one request.
 */
export function fromCharacteristics(
  role: HomekitRole,
  chars: Characteristics,
  control: TrumaControl,
  memory: HomekitMemory,
  options: HomekitOptions,
): { intent: Intent | null; memory: HomekitMemory; note?: string } {
  // What the heater is doing now is the best memory of all: a request to
  // change one thing keeps everything else as it is.
  const m = learn(control, memory);
  const targetState = num(chars.TargetHeatingCoolingState);
  const targetTemp = num(chars.TargetTemperature);
  const active = num(chars.Active);
  const speed = num(chars.RotationSpeed);

  switch (role) {
    case 'room-thermostat': {
      if (targetTemp !== null) m.roomTarget = Math.round(targetTemp);
      if (targetState === THERMOSTAT_OFF) return { intent: { heating: { on: false } }, memory: m };
      const target = m.roomTarget ?? options.defaultTarget;
      if (targetState === THERMOSTAT_HEAT) {
        return { intent: { heating: { on: true, target } }, memory: m };
      }
      if (targetTemp !== null) {
        // A new temperature on a thermostat that is off is kept for when it
        // is switched on; a thermostat does not start heating from the dial.
        if (!control.heating.on)
          return { intent: null, memory: m, note: `remembered ${target} °C` };
        return { intent: { heating: { target } }, memory: m };
      }
      return { intent: null, memory: m };
    }

    // A level switch: on is a request for that level, at the setpoint the
    // thermostat shows. Off on the switch that is lit is the heating off; off
    // on one that is not lit changes nothing - another level is on, and the
    // Home app only sends that when it is catching up with a switch-over.
    case 'room-eco':
    case 'room-high':
    case 'room-boost': {
      const level = ROOM_LEVEL[role];
      if (chars.On === true) {
        const target = m.roomTarget ?? options.defaultTarget;
        return { intent: { heating: { mode: level, target } }, memory: m };
      }
      if (chars.On === false) {
        if (control.heating.on === true && control.heating.mode === level)
          return { intent: { heating: { on: false } }, memory: m };
        return { intent: null, memory: m, note: `not at ${level}; nothing to switch off` };
      }
      return { intent: null, memory: m };
    }

    case 'water-eco':
    case 'water-hot':
    case 'water-boost': {
      const level = WATER_LEVEL[role];
      if (chars.On === true) return { intent: { water: { mode: level } }, memory: m };
      if (chars.On === false) {
        if (control.water.mode === level) return { intent: { water: { mode: 'off' } }, memory: m };
        return { intent: null, memory: m, note: `not at ${level}; nothing to switch off` };
      }
      return { intent: null, memory: m };
    }

    case 'ac-heatercooler': {
      const hcState = num(chars.TargetHeaterCoolerState);
      const threshold =
        num(chars.CoolingThresholdTemperature) ?? num(chars.HeatingThresholdTemperature);
      if (hcState !== null && MODE_FOR_HC_STATE[hcState]) m.acMode = MODE_FOR_HC_STATE[hcState]!;
      if (threshold !== null) m.acTarget = Math.round(threshold);
      if (speed !== null) {
        const fan = acFanFromSpeed(speed);
        if (fan) m.acFan = fan;
      }
      if (active === INACTIVE) return { intent: { ac: { on: false } }, memory: m };
      const conditioning = control.ac.on === true && control.ac.mode !== 'vent';
      if (
        active === ACTIVE ||
        (conditioning && (hcState !== null || threshold !== null || speed !== null))
      ) {
        const ac: NonNullable<Intent['ac']> = { mode: m.acMode, fan: m.acFan };
        if (m.acTarget !== null) ac.target = m.acTarget;
        return { intent: { ac }, memory: m };
      }
      if (hcState !== null || threshold !== null || speed !== null) {
        return { intent: null, memory: m, note: 'remembered for when it is switched on' };
      }
      return { intent: null, memory: m };
    }

    case 'ac-fan': {
      if (speed !== null) {
        const fan = acFanFromSpeed(speed);
        if (fan) m.acFan = fan;
        else return { intent: { ac: { on: false } }, memory: m };
      }
      if (active === INACTIVE) return { intent: { ac: { on: false } }, memory: m };
      if (control.ac.on) {
        if (speed !== null) return { intent: { ac: { fan: m.acFan } }, memory: m };
        return { intent: null, memory: m };
      }
      // The fan on its own, with the unit otherwise off: that is ventilation.
      if (active === ACTIVE || speed !== null) {
        return { intent: { ac: { mode: 'vent', fan: m.acFan } }, memory: m };
      }
      return { intent: null, memory: m };
    }

    case 'sensor-room':
    case 'sensor-water':
    case 'sensor-ac':
      return { intent: null, memory: m };
  }
}

/** Whether this role can say anything yet. Sensors can speak as soon as there is a reading. */
export function homekitReady(role: HomekitRole, control: TrumaControl): boolean {
  switch (role) {
    case 'room-thermostat':
    case 'room-eco':
    case 'room-high':
    case 'room-boost':
    case 'water-eco':
    case 'water-hot':
    case 'water-boost':
      return control.bus.settingsKnown;
    case 'ac-heatercooler':
    case 'ac-fan':
      return control.bus.acKnown;
    case 'sensor-room':
      return control.heating.current !== null;
    case 'sensor-water':
      return control.water.current !== null;
    case 'sensor-ac':
      return control.ac.current !== null;
  }
}

/**
 * Whether a message came from the Home app or a hub, rather than from a flow.
 * NRCHKB attaches `hap.session` only to those; `hap.context` is the older
 * idiom and is empty now, so it is no longer a test of anything.
 */
export function isFromHomekit(msg: unknown, acceptUnsessioned: boolean): boolean {
  if (typeof msg !== 'object' || msg === null) return false;
  const m = msg as { hap?: { session?: unknown }; payload?: unknown };
  if (typeof m.payload !== 'object' || m.payload === null) return false;
  if (!m.hap) return acceptUnsessioned;
  return acceptUnsessioned || m.hap.session !== undefined;
}

export function homekitMapping(
  role: HomekitRole,
  options: HomekitOptions,
): AdapterMapping<Characteristics, HomekitMemory> {
  return {
    ready: (control) => homekitReady(role, control),
    toOut: (control, memory) => toCharacteristics(role, control, memory, options),
    fromIn: (chars, control, memory) => fromCharacteristics(role, chars, control, memory, options),
    echo: (chars, lastOut) => sameAsLastOut(chars, lastOut),
  };
}
