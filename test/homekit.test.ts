import { describe, expect, it } from 'vitest';
import {
  CHARACTERISTIC_PROPERTIES,
  HOMEKIT_ROLES,
  PARENT_FOR_ROLE,
  SERVICE_FOR_ROLE,
  fromCharacteristics,
  homekitReady,
  initialMemory,
  isFromHomekit,
  toCharacteristics,
  type HomekitRole,
} from '../src/adapters/homekit.js';
import { initialState, step, type AdapterInput, type AdapterState } from '../src/adapters/core.js';
import {
  homekitMapping,
  type Characteristics,
  type HomekitMemory,
} from '../src/adapters/homekit.js';
import { projectIntent, type TrumaControl } from '../src/truma/control.js';
import type { Intent } from '../src/truma/intent.js';
import { controlSteps, finalControl } from './control-fixtures.js';

const options = { defaultTarget: 18 };
const idle = finalControl('real-idle-inetbox.lin');
const heating = projectIntent(idle, { heating: { on: true, mode: 'high', target: 21 } });
const water = projectIntent(idle, { water: { mode: 'eco' } });
const boosting = projectIntent(idle, { water: { mode: 'boost' } });
const cooling = projectIntent(idle, { ac: { mode: 'cool', fan: 'mid', target: 22 } });
const venting = projectIntent(idle, { ac: { mode: 'vent', fan: 'low' } });

const out = (role: HomekitRole, control: TrumaControl, memory = initialMemory()) =>
  toCharacteristics(role, control, memory, options);
const ask = (
  role: HomekitRole,
  chars: Record<string, unknown>,
  control: TrumaControl,
  memory = initialMemory(),
) => fromCharacteristics(role, chars, control, memory);

/** The characteristics each HAP service can carry, from hap-nodejs 0.12. */
const SERVICE_CHARACTERISTICS: Record<string, string[]> = {
  Thermostat: [
    'CurrentHeatingCoolingState',
    'TargetHeatingCoolingState',
    'CurrentTemperature',
    'TargetTemperature',
    'TemperatureDisplayUnits',
    'CoolingThresholdTemperature',
    'HeatingThresholdTemperature',
  ],
  HeaterCooler: [
    'Active',
    'CurrentHeaterCoolerState',
    'TargetHeaterCoolerState',
    'CurrentTemperature',
    'RotationSpeed',
    'SwingMode',
    'CoolingThresholdTemperature',
    'HeatingThresholdTemperature',
    'TemperatureDisplayUnits',
    'LockPhysicalControls',
  ],
  Fanv2: ['Active', 'CurrentFanState', 'TargetFanState', 'RotationSpeed', 'RotationDirection'],
  Switch: ['On'],
  TemperatureSensor: ['CurrentTemperature', 'StatusActive', 'StatusFault', 'StatusLowBattery'],
};

describe('the HomeKit layout', () => {
  it('names a real service for every role, and links the extras to a parent', () => {
    for (const role of HOMEKIT_ROLES)
      expect(SERVICE_CHARACTERISTICS[SERVICE_FOR_ROLE[role]]).toBeDefined();
    expect(PARENT_FOR_ROLE).toEqual({ 'room-fan': 'room-thermostat', 'ac-fan': 'ac-thermostat' });
  });

  it('only ever sends characteristics its service has, and configures only those', () => {
    const controls = [idle, heating, water, boosting, cooling, venting];
    for (const role of HOMEKIT_ROLES) {
      const allowed = SERVICE_CHARACTERISTICS[SERVICE_FOR_ROLE[role]]!;
      for (const key of Object.keys(CHARACTERISTIC_PROPERTIES[role]))
        expect(allowed, role).toContain(key);
      for (const c of controls) {
        for (const key of Object.keys(out(role, c).out))
          expect(allowed, `${role} sends ${key}`).toContain(key);
      }
    }
  });

  it('restricts the pickers to off/heat and off/cool plus Auto for Siri, and the dials to what the panel offers', () => {
    // Auto is there because "turn on the heating" over Siri writes Auto
    // whatever the picker offers (seen on the HAP log, 2026-11-25), and a
    // value the service refuses comes back to Siri as "not responding".
    expect(CHARACTERISTIC_PROPERTIES['room-thermostat']).toMatchObject({
      TargetHeatingCoolingState: { validValues: [0, 1, 3] },
      CurrentHeatingCoolingState: { validValues: [0, 1] },
      TargetTemperature: { minValue: 5, maxValue: 30, minStep: 1 },
    });
    // Three stops, one per level.
    expect(CHARACTERISTIC_PROPERTIES['water-thermostat']).toMatchObject({
      TargetHeatingCoolingState: { validValues: [0, 1, 3] },
      TargetTemperature: { minValue: 40, maxValue: 60, minStep: 10 },
    });
    // Off or cool on the picker; "current" is left whole, so a hot run set
    // at the panel is reported as heating.
    expect(CHARACTERISTIC_PROPERTIES['ac-thermostat']).toEqual({
      TargetHeatingCoolingState: { validValues: [0, 2, 3] },
      TargetTemperature: { minValue: 16, maxValue: 30, minStep: 1 },
    });
  });

  it('is valid JSON for pasting, role by role', () => {
    for (const role of HOMEKIT_ROLES) {
      expect(JSON.parse(JSON.stringify(CHARACTERISTIC_PROPERTIES[role]))).toEqual(
        CHARACTERISTIC_PROPERTIES[role],
      );
    }
  });
});

describe('room thermostat', () => {
  it('shows off with the last or default target, and heating as heat', () => {
    expect(out('room-thermostat', idle).out).toMatchObject({
      TargetHeatingCoolingState: 0,
      CurrentHeatingCoolingState: 0,
      TargetTemperature: 18,
      TemperatureDisplayUnits: 0,
    });
    expect(out('room-thermostat', idle).out.CurrentTemperature).toBeTypeOf('number');
    expect(out('room-thermostat', heating).out).toMatchObject({
      TargetHeatingCoolingState: 1,
      TargetTemperature: 21,
    });
  });

  it('reports heating only while the room is actually being heated', () => {
    const steps = controlSteps('real-heat-eco-21-then-23.lin');
    const current = steps.map(
      (s) => out('room-thermostat', s.control).out.CurrentHeatingCoolingState,
    );
    expect(current).toContain(1);
    const waterOnly = controlSteps('real-water-levels.lin');
    for (const s of waterOnly)
      expect(out('room-thermostat', s.control).out.CurrentHeatingCoolingState).toBe(0);
  });

  it('remembers the setpoint the heating was last at', () => {
    const m = out('room-thermostat', heating).memory;
    expect(out('room-thermostat', idle, m).out.TargetTemperature).toBe(21);
  });

  it('turns Heat into "on", leaving the temperature to the truma node, and Off into off', () => {
    // No temperature named: the node fills in the next setpoint it holds,
    // which is what the dial shows - and what a slider on another UI may
    // have told it a moment ago, which this node's copy would not know.
    expect(ask('room-thermostat', { TargetHeatingCoolingState: 1 }, idle).intent).toEqual({
      heating: { on: true },
    });
    const m = out('room-thermostat', heating).memory;
    expect(ask('room-thermostat', { TargetHeatingCoolingState: 1 }, idle, m).intent).toEqual({
      heating: { on: true },
    });
    expect(ask('room-thermostat', { TargetHeatingCoolingState: 0 }, heating).intent).toEqual({
      heating: { on: false },
    });
    // Siri's "turn on the heating" is Auto, which means the same here.
    expect(ask('room-thermostat', { TargetHeatingCoolingState: 3 }, idle).intent).toEqual({
      heating: { on: true },
    });
    // Both in one message: on at that temperature.
    expect(
      ask('room-thermostat', { TargetHeatingCoolingState: 1, TargetTemperature: 23 }, idle).intent,
    ).toEqual({ heating: { on: true, target: 23 } });
  });

  it('changes the target of a running heater, and switches one that is off on at the dial', () => {
    expect(ask('room-thermostat', { TargetTemperature: 22.5 }, heating).intent).toEqual({
      heating: { target: 23 },
    });
    // The Home app sends Heat and the temperature as two messages; if the
    // first was refused, the second must not stick on the dial on its own.
    const r = ask('room-thermostat', { TargetTemperature: 20 }, idle);
    expect(r.intent).toEqual({ heating: { on: true, target: 20 } });
    expect(r.memory.roomTarget).toBe(20);
  });
});

describe('room fan (the heating level)', () => {
  it('shows the level as a speed', () => {
    expect(out('room-fan', idle).out).toEqual({ Active: 0, RotationSpeed: 0 });
    expect(out('room-fan', heating).out).toEqual({ Active: 1, RotationSpeed: 67 });
    expect(
      out('room-fan', projectIntent(idle, { heating: { mode: 'boost' } })).out.RotationSpeed,
    ).toBe(100);
  });

  it('shows the next target the node holds, and switches on without naming one', () => {
    const next = { ...idle, heating: { ...idle.heating, nextTarget: 23 } };
    expect(out('room-thermostat', next).out.TargetTemperature).toBe(23);
    expect(ask('room-fan', { Active: 1 }, next).intent).toEqual({ heating: { on: true } });
  });

  it('turns a speed into a level, snapping to the three the heater has', () => {
    for (const [speed, mode] of [
      [10, 'eco'],
      [33, 'eco'],
      [50, 'high'],
      [67, 'high'],
      [84, 'boost'],
      [100, 'boost'],
    ] as const) {
      // Only the level changes; the target is the heater's or the node's to keep.
      expect(ask('room-fan', { RotationSpeed: speed }, heating).intent, `${speed}`).toEqual({
        heating: { mode },
      });
    }
    expect(ask('room-fan', { RotationSpeed: 0 }, heating).intent).toEqual({
      heating: { on: false },
    });
    expect(ask('room-fan', { Active: 0 }, heating).intent).toEqual({ heating: { on: false } });
    expect(ask('room-fan', { Active: 1 }, idle).intent).toEqual({ heating: { on: true } });
  });
});

describe('water thermostat', () => {
  it('shows eco as 40, hot as 50, boost as 60, and off at the last level', () => {
    expect(out('water-thermostat', idle).out).toMatchObject({
      TargetHeatingCoolingState: 0,
      TargetTemperature: 50,
    });
    expect(out('water-thermostat', water).out).toMatchObject({
      TargetHeatingCoolingState: 1,
      TargetTemperature: 40,
    });
    expect(
      out('water-thermostat', projectIntent(idle, { water: { mode: 'hot' } })).out
        .TargetTemperature,
    ).toBe(50);
    expect(out('water-thermostat', boosting).out).toMatchObject({
      TargetHeatingCoolingState: 1,
      TargetTemperature: 60,
    });
    for (const [control, dial] of [
      [water, 40],
      [boosting, 60],
    ] as const) {
      const m = out('water-thermostat', control).memory;
      expect(out('water-thermostat', idle, m).out.TargetTemperature).toBe(dial);
    }
  });

  it('reports heating while the boiler heats, for every level', () => {
    const steps = controlSteps('real-water-levels.lin');
    const heatingAt = steps.filter(
      (s) => out('water-thermostat', s.control).out.CurrentHeatingCoolingState === 1,
    );
    expect(heatingAt.length).toBeGreaterThan(0);
    expect(new Set(heatingAt.map((s) => s.control.water.mode))).toEqual(
      new Set(['eco', 'hot', 'boost']),
    );
  });

  it('maps the dial to eco, hot or boost, and Heat to the last level', () => {
    expect(ask('water-thermostat', { TargetTemperature: 40 }, boosting).intent).toEqual({
      water: { mode: 'eco' },
    });
    expect(ask('water-thermostat', { TargetTemperature: 50 }, water).intent).toEqual({
      water: { mode: 'hot' },
    });
    expect(ask('water-thermostat', { TargetTemperature: 60 }, water).intent).toEqual({
      water: { mode: 'boost' },
    });
    expect(ask('water-thermostat', { TargetHeatingCoolingState: 1 }, idle).intent).toEqual({
      water: { mode: 'hot' },
    });
    const b = out('water-thermostat', boosting).memory;
    expect(ask('water-thermostat', { TargetHeatingCoolingState: 1 }, idle, b).intent).toEqual({
      water: { mode: 'boost' },
    });
    expect(
      ask('water-thermostat', { TargetHeatingCoolingState: 1, TargetTemperature: 40 }, idle).intent,
    ).toEqual({
      water: { mode: 'eco' },
    });
    expect(ask('water-thermostat', { TargetHeatingCoolingState: 0 }, water).intent).toEqual({
      water: { mode: 'off' },
    });
    // Siri's "turn on the hot water" is Auto: on, at the last level.
    expect(ask('water-thermostat', { TargetHeatingCoolingState: 3 }, idle, b).intent).toEqual({
      water: { mode: 'boost' },
    });
    // A stop chosen while off is the water on at that level.
    const r = ask('water-thermostat', { TargetTemperature: 40 }, idle);
    expect(r.intent).toEqual({ water: { mode: 'eco' } });
    expect(r.memory.waterOnMode).toBe('eco');
  });
});

describe('air conditioner', () => {
  it('shows cooling as cool at its setpoint, with the fan beside it', () => {
    expect(out('ac-thermostat', cooling).out).toMatchObject({
      TargetHeatingCoolingState: 2,
      CurrentHeatingCoolingState: 2,
      TargetTemperature: 22,
      TemperatureDisplayUnits: 0,
    });
    expect(out('ac-fan', cooling).out).toEqual({ Active: 1, RotationSpeed: 75 });
    expect(out('ac-thermostat', idle).out).toMatchObject({
      TargetHeatingCoolingState: 0,
      CurrentHeatingCoolingState: 0,
    });
    // Hot from the panel: the picker has only cool to show it as, but "current" is honest.
    const hot = projectIntent(idle, { ac: { mode: 'hot', fan: 'low', target: 24 } });
    expect(out('ac-thermostat', hot).out).toMatchObject({
      TargetHeatingCoolingState: 2,
      CurrentHeatingCoolingState: 1,
      TargetTemperature: 24,
    });
    // Ventilation is the fan's business, not the thermostat's.
    expect(out('ac-thermostat', venting).out).toMatchObject({ TargetHeatingCoolingState: 0 });
    expect(out('ac-fan', venting).out).toEqual({ Active: 1, RotationSpeed: 50 });
    expect(out('ac-fan', idle).out.Active).toBe(0);
  });

  it('reads the real captures, speeds included', () => {
    const steps = controlSteps('real-ac-cool-speeds.lin').filter((s) =>
      homekitReady('ac-thermostat', s.control),
    );
    const speeds = new Set(steps.map((s) => out('ac-fan', s.control).out.RotationSpeed));
    expect(speeds).toEqual(new Set([25, 50, 75, 100]));
    expect(
      steps.some((s) => out('ac-thermostat', s.control).out.CurrentTemperature !== undefined),
    ).toBe(true);
  });

  it('switches on in cool, leaving the fan and the setpoint to the truma node', () => {
    // Switched on from off: cool. The fan the unit last ran at and the
    // setpoint are the node's to fill in; the tile shows them from the
    // same source, so the two agree.
    expect(ask('ac-thermostat', { TargetHeatingCoolingState: 2 }, idle).intent).toEqual({
      ac: { mode: 'cool' },
    });
    const m = out('ac-thermostat', cooling).memory;
    expect(ask('ac-thermostat', { TargetHeatingCoolingState: 2 }, idle, m).intent).toEqual({
      ac: { mode: 'cool' },
    });
    expect(
      ask('ac-thermostat', { TargetHeatingCoolingState: 2, TargetTemperature: 25 }, idle).intent,
    ).toMatchObject({ ac: { mode: 'cool', target: 25 } });
    expect(ask('ac-thermostat', { TargetHeatingCoolingState: 0 }, cooling).intent).toEqual({
      ac: { on: false },
    });
    // Siri's "turn on the air conditioner" is Auto: on, in cool.
    expect(ask('ac-thermostat', { TargetHeatingCoolingState: 3 }, idle).intent).toEqual({
      ac: { mode: 'cool' },
    });
    expect(ask('ac-thermostat', { TargetTemperature: 24 }, cooling).intent).toEqual({
      ac: { mode: 'cool', target: 24 },
    });
    // Running hot or auto from the panel: a setpoint change keeps that mode.
    const hot = projectIntent(idle, { ac: { mode: 'hot', fan: 'low', target: 24 } });
    expect(ask('ac-thermostat', { TargetTemperature: 26 }, hot).intent).toEqual({
      ac: { mode: 'hot', target: 26 },
    });
    // A temperature on a unit that is off switches it on, as on the other thermostats.
    expect(ask('ac-thermostat', { TargetTemperature: 20 }, idle).intent).toEqual({
      ac: { mode: 'cool', target: 20 },
    });
    expect(ask('ac-thermostat', {}, cooling).intent).toBeNull();
  });

  it('lets the fan on its own mean ventilation', () => {
    expect(ask('ac-fan', { Active: 1 }, idle).intent).toEqual({ ac: { mode: 'vent' } });
    expect(ask('ac-fan', { RotationSpeed: 100 }, idle).intent).toEqual({
      ac: { mode: 'vent', fan: 'high' },
    });
    expect(ask('ac-fan', { RotationSpeed: 25 }, cooling).intent).toEqual({ ac: { fan: 'night' } });
    expect(ask('ac-fan', { Active: 0 }, venting).intent).toEqual({ ac: { on: false } });
    expect(ask('ac-fan', { RotationSpeed: 0 }, venting).intent).toEqual({ ac: { on: false } });
    expect(ask('ac-fan', { Active: 1 }, cooling).intent).toBeNull();
  });
});

describe('temperature sensors', () => {
  it('report the three temperatures, with the bus alive and no fault', () => {
    expect(out('sensor-room', idle).out).toMatchObject({ StatusActive: true, StatusFault: 0 });
    expect(out('sensor-room', idle).out.CurrentTemperature).toBe(idle.heating.current);
    expect(out('sensor-water', idle).out.CurrentTemperature).toBe(idle.water.current);
    expect(out('sensor-ac', cooling).out.StatusActive).toBe(cooling.ac.current !== null);
  });

  it('hold the last reading and go inactive when the bus goes quiet', () => {
    const quiet: TrumaControl = { ...idle, bus: { ...idle.bus, live: false } };
    expect(out('sensor-room', quiet).out).toMatchObject({
      StatusActive: false,
      CurrentTemperature: idle.heating.current,
    });
    const gone: TrumaControl = { ...idle, heating: { ...idle.heating, current: null } };
    const m = out('sensor-room', idle).memory;
    expect(out('sensor-room', gone, m).out).toMatchObject({
      StatusActive: false,
      CurrentTemperature: idle.heating.current,
    });
    expect(out('sensor-room', gone).out.CurrentTemperature).toBeUndefined();
  });

  it('show a fault on the Combi sensors', () => {
    const faulted = finalControl('real-error-632.lin');
    expect(out('sensor-room', faulted).out.StatusFault).toBe(1);
    expect(out('sensor-water', faulted).out.StatusFault).toBe(1);
    expect(out('sensor-ac', faulted).out.StatusFault).toBe(0);
  });

  it('never ask anything of the bus', () => {
    expect(ask('sensor-room', { CurrentTemperature: 30 }, idle).intent).toBeNull();
  });
});

describe('through the adapter core, refused', () => {
  // What Martin saw in passive mode: Heat, refused, reverted; then 60,
  // refused, and the dial stuck at 60 - the level the request had taught
  // the memory, shown on the off thermostat's dial. Both must go back.
  const loop = (role: HomekitRole) => {
    const mapping = homekitMapping(role, options);
    let s: AdapterState<HomekitMemory> = initialState(initialMemory());
    return (input: AdapterInput<Characteristics>) => {
      const r = step(s, input, mapping, { revertAfterMs: 240_000 });
      s = r.state;
      return r;
    };
  };
  const refused = { kind: 'verdict', ok: false, detail: 'passive', mine: true, tMs: 0 } as const;

  it('puts the water dial back where it was', () => {
    const go = loop('water-thermostat');
    go({ kind: 'state', control: idle, tMs: 0 });
    const r1 = go({ kind: 'integration', message: { TargetHeatingCoolingState: 1 }, tMs: 1 });
    expect(r1.intent).toEqual({ water: { mode: 'hot' } });
    expect(go(refused).emit).toEqual({ TargetHeatingCoolingState: 0 });
    const r2 = go({ kind: 'integration', message: { TargetTemperature: 60 }, tMs: 2 });
    expect(r2.intent).toEqual({ water: { mode: 'boost' } });
    expect(r2.emit).toEqual({ TargetHeatingCoolingState: 1, TargetTemperature: 60 });
    expect(go(refused).emit).toEqual({ TargetHeatingCoolingState: 0, TargetTemperature: 50 });
  });

  it('puts the room dial back where it was', () => {
    const go = loop('room-thermostat');
    go({ kind: 'state', control: idle, tMs: 0 });
    go({ kind: 'integration', message: { TargetHeatingCoolingState: 1 }, tMs: 1 });
    go(refused);
    const r = go({ kind: 'integration', message: { TargetTemperature: 24 }, tMs: 2 });
    expect(r.intent).toEqual({ heating: { on: true, target: 24 } });
    expect(go(refused).emit).toEqual({ TargetHeatingCoolingState: 0, TargetTemperature: 18 });
  });
});

describe('round trips', () => {
  // Whatever HomeKit asks, once projected, must read back as what it asked.
  const cases: [HomekitRole, Record<string, unknown>, TrumaControl][] = [
    ['room-thermostat', { TargetHeatingCoolingState: 1, TargetTemperature: 23 }, idle],
    ['room-thermostat', { TargetHeatingCoolingState: 0 }, heating],
    ['room-fan', { RotationSpeed: 100 }, heating],
    ['water-thermostat', { TargetHeatingCoolingState: 1, TargetTemperature: 40 }, idle],
    ['water-thermostat', { TargetTemperature: 60 }, water],
    ['water-thermostat', { TargetTemperature: 60 }, idle],
    ['room-thermostat', { TargetTemperature: 20 }, idle],
    ['ac-thermostat', { TargetHeatingCoolingState: 2, TargetTemperature: 25 }, idle],
    ['ac-thermostat', { TargetHeatingCoolingState: 0 }, cooling],
    ['ac-fan', { Active: 1, RotationSpeed: 25 }, idle],
  ];
  for (const [role, chars, control] of cases) {
    it(`${role} ${JSON.stringify(chars)}`, () => {
      const r = ask(role, chars, control);
      expect(r.intent).not.toBeNull();
      const after = projectIntent(control, r.intent as Intent);
      const shown = out(role, after, r.memory).out;
      for (const [key, value] of Object.entries(chars)) expect(shown[key], key).toBe(value);
    });
  }
});

describe('isFromHomekit', () => {
  it('trusts only messages with a HAP session, unless told to take any', () => {
    expect(
      isFromHomekit({ payload: { On: true }, hap: { session: { sessionID: 'x' } } }, false),
    ).toBe(true);
    expect(isFromHomekit({ payload: { On: true }, hap: { context: {} } }, false)).toBe(false);
    expect(isFromHomekit({ payload: { On: true } }, false)).toBe(false);
    expect(isFromHomekit({ payload: { On: true } }, true)).toBe(true);
    expect(isFromHomekit({ payload: 'On', hap: { session: {} } }, true)).toBe(false);
  });
});
