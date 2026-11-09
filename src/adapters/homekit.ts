/**
 * The heater as HomeKit accessories, for node-red-contrib-homekit-bridged.
 *
 * HomeKit has no heater with a fan level, no boiler, no notion of "eco", and
 * no control with named steps: its mode pickers are Apple's own lists, and
 * the one thing an accessory can do to them is leave values out. What it has
 * is a Thermostat (off/heat, a setpoint, the current temperature), a
 * HeaterCooler (on/off, auto/heat/cool, thresholds, a fan speed), a Fan and a
 * TemperatureSensor. The heater is three plain cards:
 *
 *   room    Thermostat, off or heat, 5-30 °C, with a linked Fan whose speed
 *           is the level: 33 eco, 67 high, 100 boost. Heat on the thermostat
 *           is "on" at the level the heater is at, or eco from off; the
 *           fan's off is the heating off. The Home app folds the fan into
 *           the thermostat's accessory (it is reachable through the tile's
 *           settings), which is where it belongs.
 *   water   Thermostat, off or heat, with a dial of three: 40 eco, 50 hot,
 *           60 boost. Boost has no temperature on the bus (it is coded 200),
 *           so the dial's numbers are for the eye, evenly spaced.
 *   ac      HeaterCooler, off or cool, 16-30 °C, with the fan speed on the
 *           card. Hot and auto are left out of the picker; set at the
 *           panel, they show as cool, since there is nothing else to show
 *           them as. An optional Fan accessory of its own adds ventilation
 *           (the fan with the unit off); the example leaves it out. It
 *           cannot be a linked service: the Home app folds a fan linked to
 *           a HeaterCooler into the card and gives it no tile, where a fan
 *           linked to a Thermostat gets one.
 *   sensors three TemperatureSensors, for the room, the boiler and the air
 *           conditioner's own sensor.
 *
 * A Thermostat rather than a HeaterCooler for the Combi because Siri can set
 * a Thermostat's temperature directly, and only a Thermostat has one; the
 * HeaterCooler has two thresholds, and "set it to 21" over Siri lands on the
 * wrong one often enough to be reported as a bug in every bridge.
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
  'room-fan',
  'water-thermostat',
  'ac-heatercooler',
  'ac-fan',
  'sensor-room',
  'sensor-water',
  'sensor-ac',
] as const;
export type HomekitRole = (typeof HOMEKIT_ROLES)[number];

export function isHomekitRole(v: unknown): v is HomekitRole {
  return typeof v === 'string' && (HOMEKIT_ROLES as readonly string[]).includes(v);
}

/** The HAP service each role is wired to. */
export const SERVICE_FOR_ROLE: Readonly<Record<HomekitRole, string>> = {
  'room-thermostat': 'Thermostat',
  'room-fan': 'Fanv2',
  'water-thermostat': 'Thermostat',
  'ac-heatercooler': 'HeaterCooler',
  'ac-fan': 'Fanv2',
  'sensor-room': 'TemperatureSensor',
  'sensor-water': 'TemperatureSensor',
  'sensor-ac': 'TemperatureSensor',
};

/** Roles that are linked services of another, with the parent they link to. */
export const PARENT_FOR_ROLE: Readonly<Partial<Record<HomekitRole, HomekitRole>>> = {
  'room-fan': 'room-thermostat',
};

/**
 * The "Characteristic Properties" JSON for each role's service node. This is
 * what makes the Home app offer only Off and Heat on the Combi, only Off and
 * Cool on the Aventa, a 5-30 °C dial rather than HomeKit's 10-38, and three
 * stops for the water. Keys with an object also add that optional
 * characteristic to the service; the air conditioner gets only the cooling
 * threshold, so there is one setpoint for Siri to land on.
 */
export const CHARACTERISTIC_PROPERTIES: Readonly<Record<HomekitRole, Record<string, unknown>>> = {
  'room-thermostat': {
    TargetHeatingCoolingState: { validValues: [0, 1] },
    CurrentHeatingCoolingState: { validValues: [0, 1] },
    TargetTemperature: { minValue: 5, maxValue: 30, minStep: 1 },
  },
  // A free slider: the adapter snaps it to the three levels, and the
  // snapped value comes straight back, so the slider shows 33, 67 or 100.
  'room-fan': {
    RotationSpeed: { minValue: 0, maxValue: 100, minStep: 1 },
  },
  'water-thermostat': {
    TargetHeatingCoolingState: { validValues: [0, 1] },
    CurrentHeatingCoolingState: { validValues: [0, 1] },
    TargetTemperature: { minValue: 40, maxValue: 60, minStep: 10 },
  },
  'ac-heatercooler': {
    TargetHeaterCoolerState: { validValues: [2] },
    CoolingThresholdTemperature: { minValue: 16, maxValue: 30, minStep: 1 },
    RotationSpeed: { minValue: 0, maxValue: 100, minStep: 25 },
  },
  'ac-fan': {
    RotationSpeed: { minValue: 0, maxValue: 100, minStep: 25 },
  },
  'sensor-room': { StatusActive: true, StatusFault: true },
  'sensor-water': { StatusActive: true, StatusFault: true },
  'sensor-ac': { StatusActive: true, StatusFault: true },
};

// HAP values, from hap-nodejs's definitions. A trap: HeaterCooler's target
// states are 0 auto, 1 heat, 2 cool, and its "current" has an idle at 1.
const THERMOSTAT_OFF = 0;
const THERMOSTAT_HEAT = 1;
const HC_COOL = 2;
const HC_INACTIVE = 0;
const HC_HEATING = 2;
const HC_COOLING = 3;
const INACTIVE = 0;
const ACTIVE = 1;

/** The heating level as a fan speed. Three levels on a percent slider. */
const HEATING_SPEED: Readonly<Record<HeatingModeLabel, number>> = {
  off: 0,
  eco: 33,
  high: 67,
  boost: 100,
};
function heatingModeFromSpeed(speed: number): HeatingModeLabel {
  if (speed <= 0) return 'off';
  if (speed < 50) return 'eco';
  if (speed < 84) return 'high';
  return 'boost';
}

/**
 * The water dial: three stops, one per level. Eco really is 40 °C and hot
 * really is 60 on the bus, and boost is coded 200, which is no temperature;
 * three evenly spaced numbers read better than 40/60/200 on a dial.
 */
type WaterLevel = Exclude<WaterLabel, 'off'>;
const WATER_DIAL: Readonly<Record<WaterLevel, number>> = { eco: 40, hot: 50, boost: 60 };
function waterLevelFromDial(temperature: number): WaterLevel {
  if (temperature < 45) return 'eco';
  if (temperature < 55) return 'hot';
  return 'boost';
}

/** The AC fan on the same slider, four levels in steps of 25. */
const AC_SPEED: Readonly<Record<AcFanLabel, number>> = { night: 25, low: 50, mid: 75, high: 100 };
function acFanFromSpeed(speed: number): AcFanLabel | null {
  if (speed <= 0) return null;
  if (speed <= 37) return 'night';
  if (speed <= 62) return 'low';
  if (speed <= 87) return 'mid';
  return 'high';
}

export interface HomekitMemory {
  /** The room setpoint HomeKit shows while the heating is off. */
  roomTarget: number | null;
  /** The water level the dial shows while the water is off, and "heat" asks for. */
  waterOnMode: WaterLevel;
  acFan: AcFanLabel;
  acTarget: number | null;
  /** Last temperatures seen, held while the bus has none: HomeKit has no null. */
  temps: Partial<Record<'room' | 'water' | 'ac', number>>;
}

export function initialMemory(): HomekitMemory {
  return {
    roomTarget: null,
    waterOnMode: 'hot',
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
  if (control.water.mode !== null && control.water.mode !== 'off')
    m.waterOnMode = control.water.mode;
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

    case 'room-fan':
      out.Active = control.heating.on ? ACTIVE : INACTIVE;
      out.RotationSpeed = HEATING_SPEED[control.heating.mode ?? 'off'];
      break;

    case 'water-thermostat': {
      const on = control.water.mode !== null && control.water.mode !== 'off';
      out.TargetHeatingCoolingState = on ? THERMOSTAT_HEAT : THERMOSTAT_OFF;
      out.CurrentHeatingCoolingState = control.water.active ? THERMOSTAT_HEAT : THERMOSTAT_OFF;
      // Off, the dial shows the level "heat" would ask for.
      out.TargetTemperature = WATER_DIAL[on ? (control.water.mode as WaterLevel) : m.waterOnMode];
      out.TemperatureDisplayUnits = 0;
      temp('water');
      break;
    }

    case 'ac-heatercooler': {
      const conditioning = control.ac.on === true && control.ac.mode !== 'vent';
      out.Active = conditioning ? ACTIVE : INACTIVE;
      // Cool is the one value the picker has; hot and auto from the panel show as it.
      out.TargetHeaterCoolerState = HC_COOL;
      out.CoolingThresholdTemperature = Math.round(control.ac.target ?? m.acTarget ?? 22);
      const target = out.CoolingThresholdTemperature;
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
        // The Home app does not offer the dial while a thermostat is off, so
        // a temperature arriving then is the second half of "heat, at this"
        // whose first half was refused a moment ago, or an automation
        // asking for both. Either way it means on, at that temperature -
        // and if it is refused again, the dial goes back with the mode.
        if (!control.heating.on) return { intent: { heating: { on: true, target } }, memory: m };
        return { intent: { heating: { target } }, memory: m };
      }
      return { intent: null, memory: m };
    }

    case 'room-fan': {
      // The level, at the setpoint the thermostat shows; off is the heating off.
      const target = m.roomTarget ?? options.defaultTarget;
      if (active === INACTIVE) return { intent: { heating: { on: false } }, memory: m };
      if (speed !== null) {
        const mode = heatingModeFromSpeed(speed);
        if (mode === 'off') return { intent: { heating: { on: false } }, memory: m };
        return { intent: { heating: { mode, target } }, memory: m };
      }
      if (active === ACTIVE) return { intent: { heating: { on: true, target } }, memory: m };
      return { intent: null, memory: m };
    }

    case 'water-thermostat': {
      if (targetTemp !== null) m.waterOnMode = waterLevelFromDial(targetTemp);
      if (targetState === THERMOSTAT_OFF) return { intent: { water: { mode: 'off' } }, memory: m };
      if (targetState === THERMOSTAT_HEAT) {
        return { intent: { water: { mode: m.waterOnMode } }, memory: m };
      }
      // The dial is the level, on or off: a stop chosen while off is the
      // water on at that level, for the same reason as the room's dial.
      if (targetTemp !== null) return { intent: { water: { mode: m.waterOnMode } }, memory: m };
      return { intent: null, memory: m };
    }

    case 'ac-heatercooler': {
      // The picker only has cool, so its value says nothing; the setpoint
      // and the fan do. A change while the unit runs keeps the mode it is in,
      // even hot or auto from the panel; switching on from off is cool.
      const threshold = num(chars.CoolingThresholdTemperature);
      if (threshold !== null) m.acTarget = Math.round(threshold);
      if (speed !== null) {
        const fan = acFanFromSpeed(speed);
        if (fan) m.acFan = fan;
      }
      if (active === INACTIVE) return { intent: { ac: { on: false } }, memory: m };
      const conditioning = control.ac.on === true && control.ac.mode !== 'vent';
      if (active === ACTIVE || (conditioning && (threshold !== null || speed !== null))) {
        const mode: AcModeLabel = conditioning ? (control.ac.mode as AcModeLabel) : 'cool';
        const ac: NonNullable<Intent['ac']> = { mode, fan: m.acFan };
        if (m.acTarget !== null) ac.target = m.acTarget;
        return { intent: { ac }, memory: m };
      }
      if (threshold !== null || speed !== null) {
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
    case 'room-fan':
    case 'water-thermostat':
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
