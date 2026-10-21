/**
 * The heater on a Victron GX, through node-red-contrib-victron's virtual
 * switches and virtual temperature sensors.
 *
 * Venus OS 3.80's switch pane shows whatever Node-RED publishes as a
 * `com.victronenergy.switch` service: a toggle, a dropdown with labels, a
 * temperature setpoint slider that can display a measurement beside it. The
 * heater becomes a row of those, one per role, each its own virtual-switch
 * node on the Victron side and its own adapter node on this side:
 *
 *   heater   toggle on/off · dropdown Off/Eco/High/Boost · setpoint 0-30 °C
 *            with the room temperature shown on it
 *   water    dropdown Off/Eco/Hot/Boost, with the boiler temperature
 *   ac       toggle · dropdown Off/Vent/Cool/Hot/Auto · dropdown for the fan ·
 *            setpoint 16-30 °C with the unit's own sensor shown on it
 *   temps    three virtual temperature sensors, so VRM graphs them
 *
 * Messages to a virtual-switch node are `{ "<path>": value }` with the
 * path relative to the service, e.g. `SwitchableOutput/output_1/State`.
 * What a person does on the GX display comes out of that node's second
 * output as `{ payload, source_path: "/SwitchableOutput/output_1/Dimming" }`.
 * A setpoint of 0 on the heater slider means off, as asked for.
 *
 * Pure: control in, paths and values out, and back.
 */

import type { AcFanLabel, AcModeLabel, HeatingModeLabel, WaterLabel } from '../truma/command.js';
import type { TrumaControl } from '../truma/control.js';
import type { Intent } from '../truma/intent.js';
import { sameAsLastOut, type AdapterMapping, type OutValues } from './core.js';

export const VICTRON_ROLES = [
  'heater-switch',
  'heater-mode',
  'heater-setpoint',
  'water-mode',
  'ac-switch',
  'ac-mode',
  'ac-fan',
  'ac-setpoint',
  'temp-room',
  'temp-water',
  'temp-ac',
] as const;
export type VictronRole = (typeof VICTRON_ROLES)[number];

export function isVictronRole(v: unknown): v is VictronRole {
  return typeof v === 'string' && (VICTRON_ROLES as readonly string[]).includes(v);
}

/** Victron's `/Settings/Type` values for the switch types used here. */
export const SWITCH_TYPE = { toggle: 1, temperatureSetpoint: 3, dropdown: 6 } as const;
/** `/TemperatureType` on a virtual temperature sensor. */
export const TEMPERATURE_TYPE = { generic: 2, room: 3, waterHeater: 5 } as const;

/** How to configure the Victron node for each role; shown in the editor and the README. */
export interface VictronSpec {
  node: 'virtual-switch' | 'virtual-temperature';
  type?: (typeof SWITCH_TYPE)[keyof typeof SWITCH_TYPE];
  labels?: readonly string[];
  min?: number;
  max?: number;
  step?: number;
  /** The setpoint control can show a measurement; these roles send one. */
  measurement?: boolean;
  temperatureType?: (typeof TEMPERATURE_TYPE)[keyof typeof TEMPERATURE_TYPE];
}

const HEATING_MODES: readonly HeatingModeLabel[] = ['off', 'eco', 'high', 'boost'];
const WATER_MODES: readonly WaterLabel[] = ['off', 'eco', 'hot', 'boost'];
const AC_MODES: readonly AcModeLabel[] = ['off', 'vent', 'cool', 'hot', 'auto'];
// No "auto" here: the real box's auto fan is a code this node cannot ask
// for, so offering it would be offering a choice that is never honoured.
const AC_FANS: readonly AcFanLabel[] = ['low', 'mid', 'high', 'night'];
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

export const VICTRON_SPECS: Readonly<Record<VictronRole, VictronSpec>> = {
  'heater-switch': { node: 'virtual-switch', type: SWITCH_TYPE.toggle },
  'heater-mode': {
    node: 'virtual-switch',
    type: SWITCH_TYPE.dropdown,
    labels: HEATING_MODES.map(cap),
  },
  'heater-setpoint': {
    node: 'virtual-switch',
    type: SWITCH_TYPE.temperatureSetpoint,
    min: 0,
    max: 30,
    step: 1,
    measurement: true,
  },
  'water-mode': {
    node: 'virtual-switch',
    type: SWITCH_TYPE.dropdown,
    labels: WATER_MODES.map(cap),
  },
  'ac-switch': { node: 'virtual-switch', type: SWITCH_TYPE.toggle },
  'ac-mode': { node: 'virtual-switch', type: SWITCH_TYPE.dropdown, labels: AC_MODES.map(cap) },
  'ac-fan': { node: 'virtual-switch', type: SWITCH_TYPE.dropdown, labels: AC_FANS.map(cap) },
  'ac-setpoint': {
    node: 'virtual-switch',
    type: SWITCH_TYPE.temperatureSetpoint,
    min: 16,
    max: 30,
    step: 1,
    measurement: true,
  },
  'temp-room': { node: 'virtual-temperature', temperatureType: TEMPERATURE_TYPE.room },
  'temp-water': { node: 'virtual-temperature', temperatureType: TEMPERATURE_TYPE.waterHeater },
  'temp-ac': { node: 'virtual-temperature', temperatureType: TEMPERATURE_TYPE.generic },
};

export interface VictronOptions {
  /** The switchable output on the virtual switch, `output_1` unless renamed. */
  output: string;
  /** The path on a virtual temperature sensor. */
  temperaturePath: string;
}

export interface VictronMemory {
  /** The room setpoint to come back to when the heater is switched on. */
  roomTarget: number | null;
  acTarget: number | null;
  /** The fan the unit last ran at; while off, frame 0x17 says `low` regardless. */
  acFan: AcFanLabel;
}

export function initialMemory(): VictronMemory {
  return { roomTarget: null, acTarget: null, acFan: 'low' };
}

/** What the virtual-switch node emits when somebody changes a value on the GX. */
export interface VictronMessage {
  source_path?: unknown;
  payload?: unknown;
}

export function isFromVictron(msg: unknown): boolean {
  return (
    typeof msg === 'object' &&
    msg !== null &&
    typeof (msg as VictronMessage).source_path === 'string'
  );
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round1 = (v: number) => Math.round(v * 10) / 10;

function learn(control: TrumaControl, memory: VictronMemory): VictronMemory {
  const m = { ...memory };
  if (control.heating.target !== null) m.roomTarget = control.heating.target;
  if (control.ac.target !== null) m.acTarget = control.ac.target;
  if (control.ac.on && control.ac.fan && (AC_FANS as readonly string[]).includes(control.ac.fan))
    m.acFan = control.ac.fan as AcFanLabel;
  return m;
}

export function toDbus(
  role: VictronRole,
  control: TrumaControl,
  memory: VictronMemory,
  options: VictronOptions,
): { out: OutValues; memory: VictronMemory } {
  const m = learn(control, memory);
  const out: OutValues = {};
  const prefix = `SwitchableOutput/${options.output}/`;
  const state = (on: boolean | null) => {
    out[`${prefix}State`] = on ? 1 : 0;
  };
  const dimming = (v: number) => {
    out[`${prefix}Dimming`] = v;
  };
  const measurement = (v: number | null) => {
    if (v !== null) out[`${prefix}Measurement`] = round1(v);
  };
  const temperature = (v: number | null) => {
    if (v !== null) out[options.temperaturePath] = round1(v);
  };

  switch (role) {
    case 'heater-switch':
      state(control.heating.on);
      break;
    case 'heater-mode':
      dimming(Math.max(0, HEATING_MODES.indexOf(control.heating.mode ?? 'off')));
      break;
    case 'heater-setpoint':
      dimming(control.heating.on ? Math.round(control.heating.target ?? 0) : 0);
      measurement(control.heating.current);
      break;
    case 'water-mode':
      dimming(Math.max(0, WATER_MODES.indexOf(control.water.mode ?? 'off')));
      break;
    case 'ac-switch':
      state(control.ac.on);
      break;
    case 'ac-mode':
      dimming(Math.max(0, AC_MODES.indexOf(control.ac.mode ?? 'off')));
      break;
    case 'ac-fan':
      dimming(AC_FANS.indexOf(m.acFan));
      break;
    case 'ac-setpoint':
      dimming(Math.round(control.ac.target ?? m.acTarget ?? 22));
      measurement(control.ac.current);
      break;
    case 'temp-room':
      temperature(control.heating.current);
      break;
    case 'temp-water':
      temperature(control.water.current);
      break;
    case 'temp-ac':
      temperature(control.ac.current);
      break;
  }
  return { out, memory: m };
}

/** What a change on the GX asks for. */
export function fromDbus(
  role: VictronRole,
  msg: VictronMessage,
  control: TrumaControl,
  memory: VictronMemory,
): { intent: Intent | null; memory: VictronMemory; note?: string } {
  const m = learn(control, memory);
  const path = String(msg.source_path);
  const value = num(msg.payload);
  const isState = path.endsWith('/State');
  const isDimming = path.endsWith('/Dimming');
  if (value === null || (!isState && !isDimming)) return { intent: null, memory: m };
  const index = Math.round(value);

  switch (role) {
    case 'heater-switch':
      if (!isState) return { intent: null, memory: m };
      if (index === 0) return { intent: { heating: { on: false } }, memory: m };
      return {
        intent: {
          heating: m.roomTarget === null ? { on: true } : { on: true, target: m.roomTarget },
        },
        memory: m,
      };
    case 'heater-mode': {
      if (!isDimming) return { intent: null, memory: m };
      const mode = HEATING_MODES[index];
      if (mode === undefined) return { intent: null, memory: m, note: `no heating mode ${index}` };
      if (mode === 'off') return { intent: { heating: { on: false } }, memory: m };
      return {
        intent: { heating: m.roomTarget === null ? { mode } : { mode, target: m.roomTarget } },
        memory: m,
      };
    }
    case 'heater-setpoint':
      if (!isDimming) return { intent: null, memory: m };
      // The slider runs from 0: anything below the panel's minimum is off.
      if (index < 5) return { intent: { heating: { on: false } }, memory: m };
      m.roomTarget = index;
      return { intent: { heating: { target: index } }, memory: m };
    case 'water-mode': {
      if (!isDimming) return { intent: null, memory: m };
      const mode = WATER_MODES[index];
      if (mode === undefined) return { intent: null, memory: m, note: `no water mode ${index}` };
      return { intent: { water: { mode } }, memory: m };
    }
    case 'ac-switch':
      if (!isState) return { intent: null, memory: m };
      return { intent: { ac: { on: index !== 0 } }, memory: m };
    case 'ac-mode': {
      if (!isDimming) return { intent: null, memory: m };
      const mode = AC_MODES[index];
      if (mode === undefined) return { intent: null, memory: m, note: `no AC mode ${index}` };
      if (mode === 'off') return { intent: { ac: { on: false } }, memory: m };
      return { intent: { ac: { mode, fan: m.acFan } }, memory: m };
    }
    case 'ac-fan': {
      if (!isDimming) return { intent: null, memory: m };
      const fan = AC_FANS[index];
      if (fan === undefined) return { intent: null, memory: m, note: `no fan speed ${index}` };
      m.acFan = fan;
      if (!control.ac.on) return { intent: null, memory: m, note: `remembered ${fan}` };
      return { intent: { ac: { fan } }, memory: m };
    }
    case 'ac-setpoint':
      if (!isDimming) return { intent: null, memory: m };
      m.acTarget = index;
      if (!control.ac.on || control.ac.mode === 'vent')
        return { intent: null, memory: m, note: `remembered ${index} °C` };
      return { intent: { ac: { target: index } }, memory: m };
    case 'temp-room':
    case 'temp-water':
    case 'temp-ac':
      return { intent: null, memory: m };
  }
}

export function victronReady(role: VictronRole, control: TrumaControl): boolean {
  switch (role) {
    case 'heater-switch':
    case 'heater-mode':
    case 'heater-setpoint':
    case 'water-mode':
      return control.bus.settingsKnown;
    case 'ac-switch':
    case 'ac-mode':
    case 'ac-fan':
    case 'ac-setpoint':
      return control.bus.acKnown;
    case 'temp-room':
      return control.heating.current !== null;
    case 'temp-water':
      return control.water.current !== null;
    case 'temp-ac':
      return control.ac.current !== null;
  }
}

export function victronMapping(
  role: VictronRole,
  options: VictronOptions,
): AdapterMapping<VictronMessage, VictronMemory> {
  return {
    ready: (control) => victronReady(role, control),
    toOut: (control, memory) => toDbus(role, control, memory, options),
    fromIn: (msg, control, memory) => fromDbus(role, msg, control, memory),
    // A change we made comes back without the leading slash we never sent.
    echo: (msg, lastOut) =>
      sameAsLastOut({ [String(msg.source_path).replace(/^\//, '')]: msg.payload }, lastOut),
  };
}
