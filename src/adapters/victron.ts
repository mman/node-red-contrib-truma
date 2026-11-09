/**
 * The heater on a Victron GX, through node-red-contrib-victron's virtual
 * switches and virtual temperature sensors.
 *
 * Venus OS 3.80's switch pane shows whatever Node-RED publishes as a
 * `com.victronenergy.switch` service: a toggle, a stepped switch - an on/off
 * control with a row of segments beside it - and a temperature setpoint
 * slider that can display a measurement. The heater becomes a row of those,
 * one per role, each its own virtual-switch node on the Victron side and its
 * own adapter node on this side:
 *
 *   heater   toggle on/off · segments Eco/High/Boost · setpoint 0-30 °C with
 *            the room temperature shown on it
 *   water    segments Eco/Hot/Boost, with off on the control's own switch
 *   ac       toggle · segments Vent/Cool/Hot/Auto · segments for the fan ·
 *            setpoint 16-30 °C with the unit's own sensor shown on it
 *   temps    three virtual temperature sensors, so VRM graphs them
 *
 * A stepped switch's segments are numbered, not labelled - the GX draws
 * `Dimming` 1 to `DimmingMax`, and the on/off is `State` - so each one's name
 * carries its legend. Tapping a segment while the control is off switches
 * the appliance on at that level, which is what a person tapping it means.
 *
 * Messages to a virtual-switch node are `{ "<path>": value }` with the path
 * relative to the service, e.g. `SwitchableOutput/output_1/State`. What a
 * person does on the GX comes out of that node's later outputs as
 * `{ payload, source_path: "/SwitchableOutput/output_1/Dimming" }`. A
 * setpoint of 0 on the heater slider means off, as asked for.
 *
 * Pure: control in, paths and values out, and back.
 */

import type { AcFanLabel, AcModeLabel, HeatingModeLabel, WaterLabel } from '../truma/command.js';
import type { TrumaControl } from '../truma/control.js';
import type { Intent, RememberRequest } from '../truma/intent.js';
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
export const SWITCH_TYPE = { toggle: 1, temperatureSetpoint: 3, stepped: 4 } as const;
/** `/TemperatureType` on a virtual temperature sensor. */
export const TEMPERATURE_TYPE = { generic: 2, room: 3, waterHeater: 5 } as const;

/** How to configure the Victron node for each role; shown in the editor and the README. */
export interface VictronSpec {
  node: 'virtual-switch' | 'virtual-temperature';
  type?: (typeof SWITCH_TYPE)[keyof typeof SWITCH_TYPE];
  /** The segments of a stepped switch, first to last. `/Dimming` numbers them from 1. */
  steps?: readonly string[];
  /**
   * `/Settings/Labels` for a stepped switch: indexed by the `/Dimming` value,
   * so `labels[1..n]` name the steps and `labels[0]` names the off state. A
   * GUI that reads them shows the names on the segments; one that also honours
   * the off name renders the control as a single choice - the off button
   * highlighted while off, the steps only while on, a tapped step switching on.
   * A GUI that knows neither numbers the segments, which is why the legend
   * also goes in the switch's name. Harmless to set everywhere.
   */
  labels?: readonly string[];
  min?: number;
  max?: number;
  step?: number;
  /** The setpoint control can show a measurement; these roles send one. */
  measurement?: boolean;
  temperatureType?: (typeof TEMPERATURE_TYPE)[keyof typeof TEMPERATURE_TYPE];
}

/** The levels behind the segments; off is the control's own switch. */
const HEATING_LEVELS: readonly Exclude<HeatingModeLabel, 'off'>[] = ['eco', 'high', 'boost'];
const WATER_LEVELS: readonly Exclude<WaterLabel, 'off'>[] = ['eco', 'hot', 'boost'];
const AC_MODE_LEVELS: readonly Exclude<AcModeLabel, 'off'>[] = ['vent', 'cool', 'hot', 'auto'];
// No "auto" here: the real box's auto fan is a code this node cannot ask
// for, so offering it would be offering a choice that is never honoured.
const AC_FANS: readonly AcFanLabel[] = ['low', 'mid', 'high', 'night'];
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

/**
 * The off-state label. A "/keyword" is translated by the GUI into the user's
 * language (`/off`, `/on`, `/low`, `/high` are among those it knows); a plain
 * word would show as written. The step names stay plain words - the GUI has
 * no keywords for eco, boost, vent or night.
 */
export const OFF_LABEL = '/off';

/** `/Settings/Labels` for a stepped switch with these steps. */
export function steppedLabels(steps: readonly string[]): string[] {
  return [OFF_LABEL, ...steps];
}

const stepped = (steps: readonly string[]): VictronSpec => ({
  node: 'virtual-switch',
  type: SWITCH_TYPE.stepped,
  steps,
  labels: steppedLabels(steps),
});

/**
 * The level controls are the on/off as well: a stepped switch has its own
 * off, so `heater-mode` and `ac-mode` carry the appliance's whole state and
 * the example flow uses nothing else to switch it. The two toggles remain for
 * a layout that wants a separate, large on/off beside them; they say the same
 * thing twice.
 */
export const VICTRON_SPECS: Readonly<Record<VictronRole, VictronSpec>> = {
  'heater-switch': { node: 'virtual-switch', type: SWITCH_TYPE.toggle },
  'heater-mode': stepped(HEATING_LEVELS.map(cap)),
  'heater-setpoint': {
    node: 'virtual-switch',
    type: SWITCH_TYPE.temperatureSetpoint,
    min: 5,
    max: 30,
    step: 1,
    measurement: true,
  },
  'water-mode': stepped(WATER_LEVELS.map(cap)),
  'ac-switch': { node: 'virtual-switch', type: SWITCH_TYPE.toggle },
  'ac-mode': stepped(AC_MODE_LEVELS.map(cap)),
  'ac-fan': stepped(AC_FANS.map(cap)),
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

/**
 * The legend for a stepped switch's name, e.g. "1 Eco · 2 High · 3 Boost", for
 * GUIs that number the segments rather than reading `/Settings/Labels`.
 */
export function stepLegend(steps: readonly string[]): string {
  return steps.map((s, i) => `${i + 1} ${s}`).join(' · ');
}

export interface VictronOptions {
  /** The switchable output on the virtual switch, `output_1` unless renamed. */
  output: string;
  /** The path on a virtual temperature sensor. */
  temperaturePath: string;
  /**
   * Room setpoint to show, and to switch on at, before any has been seen.
   *
   * The heating setpoint used to show a hard 0 whenever the heating was off,
   * which on the GX reads as an empty control rather than "this is what On
   * would give you" - and it overwrote whatever initial value the virtual
   * switch was configured with. Now the control always shows the temperature
   * that switching on would use: the live one, else the last one seen, else
   * this.
   */
  defaultTarget: number;
  /** The same for the air conditioner, which had 22 hard-coded. */
  defaultAcTarget: number;
}

export interface VictronMemory {
  /** The room setpoint to come back to when the heater is switched on. */
  roomTarget: number | null;
  acTarget: number | null;
  /** The level each stepped switch keeps showing while its appliance is off. */
  heatingLevel: Exclude<HeatingModeLabel, 'off'>;
  waterLevel: Exclude<WaterLabel, 'off'>;
  acMode: Exclude<AcModeLabel, 'off'>;
  /** The fan the unit last ran at; while off, frame 0x17 says `low` regardless. */
  acFan: AcFanLabel;
}

export function initialMemory(): VictronMemory {
  return {
    roomTarget: null,
    acTarget: null,
    heatingLevel: 'eco',
    waterLevel: 'hot',
    acMode: 'auto',
    acFan: 'low',
  };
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
  // The running target first, then what the node holds as the next one -
  // which a slider on any UI may have chosen while the appliance was off.
  m.roomTarget = control.heating.target ?? control.heating.nextTarget ?? m.roomTarget;
  m.acTarget =
    (control.ac.on ? control.ac.target : null) ??
    control.ac.nextTarget ??
    control.ac.target ??
    m.acTarget;
  if (control.heating.mode && control.heating.mode !== 'off') m.heatingLevel = control.heating.mode;
  if (control.water.mode && control.water.mode !== 'off') m.waterLevel = control.water.mode;
  if (control.ac.mode && control.ac.mode !== 'off') m.acMode = control.ac.mode;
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
  /** A stepped switch: the on/off, and the segment (1-based) of the level. */
  const stepped = <T extends string>(on: boolean | null, levels: readonly T[], level: T) => {
    state(on);
    dimming(levels.indexOf(level) + 1);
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
      stepped(control.heating.on, HEATING_LEVELS, m.heatingLevel);
      break;
    case 'heater-setpoint':
      // Shown whether the heating is on or off: off, it is the temperature
      // switching on would use.
      dimming(Math.round(m.roomTarget ?? options.defaultTarget));
      measurement(control.heating.current);
      break;
    case 'water-mode':
      stepped(
        control.water.mode !== null && control.water.mode !== 'off',
        WATER_LEVELS,
        m.waterLevel,
      );
      break;
    case 'ac-switch':
      state(control.ac.on);
      break;
    case 'ac-mode':
      stepped(control.ac.on, AC_MODE_LEVELS, m.acMode);
      break;
    case 'ac-fan':
      stepped(control.ac.on, AC_FANS, m.acFan);
      break;
    case 'ac-setpoint':
      dimming(Math.round(m.acTarget ?? options.defaultAcTarget));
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
  options: VictronOptions,
): { intent: Intent | null; memory: VictronMemory; note?: string; remember?: RememberRequest } {
  const m = learn(control, memory);
  const path = String(msg.source_path);
  const value = num(msg.payload);
  const isState = path.endsWith('/State');
  const isDimming = path.endsWith('/Dimming');
  if (value === null || (!isState && !isDimming)) return { intent: null, memory: m };
  const index = Math.round(value);
  /** The level behind a tapped segment, or null for a number the switch has no segment for. */
  const level = <T>(levels: readonly T[]): T | null => levels[index - 1] ?? null;
  // On a stepped switch `/Dimming` is 1-based whatever the GUI looks like. A
  // GUI that renders it as a single choice (off named in /Settings/Labels)
  // writes a tapped step as `/Dimming` and then `/State` 1; the Dimming is
  // acted on here, and by the time the State arrives the projection has
  // already put State 1 into what we last sent, so it reads as our own echo
  // and is dropped - one tap, one command. Its off button writes `/State` 0
  // alone, which is the same off as the legacy toggle's.
  // Switching on always names a temperature - the last one seen, or the
  // configured default - so that what the GX shows on the setpoint control is
  // what flipping the switch actually asks for.
  const heatingOn = (mode?: Exclude<HeatingModeLabel, 'off'>): Intent => ({
    heating: {
      ...(mode ? { mode } : { on: true }),
      target: m.roomTarget ?? options.defaultTarget,
    },
  });

  switch (role) {
    case 'heater-switch':
      if (!isState) return { intent: null, memory: m };
      return { intent: index === 0 ? { heating: { on: false } } : heatingOn(), memory: m };
    case 'heater-mode': {
      if (isState)
        return {
          intent: index === 0 ? { heating: { on: false } } : heatingOn(m.heatingLevel),
          memory: m,
        };
      const mode = level(HEATING_LEVELS);
      if (!mode) return { intent: null, memory: m, note: `no segment ${index}` };
      m.heatingLevel = mode;
      return { intent: heatingOn(mode), memory: m };
    }
    // The temperature sliders never switch anything on or off: that is the
    // level control's job. Off, a slider sets what switching on will ask for;
    // on, it changes the setpoint.
    case 'heater-setpoint':
      if (!isDimming) return { intent: null, memory: m };
      m.roomTarget = index;
      // Off: the node holds it as the next target, for every adapter.
      if (!control.heating.on)
        return {
          intent: null,
          memory: m,
          remember: { heating: { target: index } },
          note: `remembered ${index} °C`,
        };
      return { intent: { heating: { target: index } }, memory: m };
    case 'water-mode': {
      if (isState)
        return { intent: { water: { mode: index === 0 ? 'off' : m.waterLevel } }, memory: m };
      const mode = level(WATER_LEVELS);
      if (!mode) return { intent: null, memory: m, note: `no segment ${index}` };
      m.waterLevel = mode;
      return { intent: { water: { mode } }, memory: m };
    }
    case 'ac-switch':
      if (!isState) return { intent: null, memory: m };
      return {
        intent:
          index === 0
            ? { ac: { on: false } }
            : { ac: { on: true, target: m.acTarget ?? options.defaultAcTarget } },
        memory: m,
      };
    case 'ac-mode': {
      // The air conditioner's on/off and mode in one control. Switching on
      // names the setpoint the way the setpoint control shows it - the last
      // seen, else the default - so the two agree; vent has no setpoint.
      const acOn = (mode: Exclude<AcModeLabel, 'off'>): Intent => ({
        ac: {
          mode,
          fan: m.acFan,
          ...(mode === 'vent' ? {} : { target: m.acTarget ?? options.defaultAcTarget }),
        },
      });
      if (isState) {
        return { intent: index === 0 ? { ac: { on: false } } : acOn(m.acMode), memory: m };
      }
      const mode = level(AC_MODE_LEVELS);
      if (!mode) return { intent: null, memory: m, note: `no segment ${index}` };
      m.acMode = mode;
      return { intent: acOn(mode), memory: m };
    }
    case 'ac-fan': {
      if (isState) {
        // The fan's own switch: off is the unit off; on, with the unit off, is ventilation.
        if (index === 0) return { intent: { ac: { on: false } }, memory: m };
        return { intent: control.ac.on ? null : { ac: { mode: 'vent', fan: m.acFan } }, memory: m };
      }
      const fan = level(AC_FANS);
      if (!fan) return { intent: null, memory: m, note: `no segment ${index}` };
      m.acFan = fan;
      return { intent: control.ac.on ? { ac: { fan } } : { ac: { mode: 'vent', fan } }, memory: m };
    }
    case 'ac-setpoint':
      if (!isDimming) return { intent: null, memory: m };
      m.acTarget = index;
      if (!control.ac.on || control.ac.mode === 'vent')
        return {
          intent: null,
          memory: m,
          remember: { ac: { target: index } },
          note: `remembered ${index} °C`,
        };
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
    fromIn: (msg, control, memory) => fromDbus(role, msg, control, memory, options),
    // A change we made comes back without the leading slash we never sent -
    // and not always at once, so anything we sent lately counts as ours.
    echo: (msg, lastOut, recent) => {
      const key = String(msg.source_path).replace(/^\//, '');
      return recent(key, msg.payload) || sameAsLastOut({ [key]: msg.payload }, lastOut);
    },
  };
}
