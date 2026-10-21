import { describe, expect, it } from 'vitest';
import {
  VICTRON_ROLES,
  VICTRON_SPECS,
  fromDbus,
  initialMemory,
  isFromVictron,
  toDbus,
  victronMapping,
  victronReady,
  type VictronRole,
} from '../src/adapters/victron.js';
import { projectIntent, type TrumaControl } from '../src/truma/control.js';
import type { Intent } from '../src/truma/intent.js';
import { controlSteps, finalControl } from './control-fixtures.js';

const options = { output: 'output_1', temperaturePath: 'Temperature' };
const P = 'SwitchableOutput/output_1/';
const idle = finalControl('real-idle-inetbox.lin');
const heating = projectIntent(idle, { heating: { on: true, mode: 'high', target: 21 } });
const water = projectIntent(idle, { water: { mode: 'hot' } });
const cooling = projectIntent(idle, { ac: { mode: 'cool', fan: 'mid', target: 22 } });
const venting = projectIntent(idle, { ac: { mode: 'vent', fan: 'low' } });

const out = (role: VictronRole, control: TrumaControl, memory = initialMemory()) =>
  toDbus(role, control, memory, options).out;
const ask = (
  role: VictronRole,
  path: string,
  payload: unknown,
  control: TrumaControl,
  memory = initialMemory(),
) => fromDbus(role, { source_path: `/${P}${path}`, payload }, control, memory);

describe('the Victron layout', () => {
  it('describes a creatable node for every role', () => {
    for (const role of VICTRON_ROLES) {
      const spec = VICTRON_SPECS[role];
      if (spec.node === 'virtual-temperature') expect(spec.temperatureType).toBeDefined();
      else expect(spec.type).toBeDefined();
      if (spec.type === 6) expect(spec.labels!.length).toBeGreaterThan(1);
      if (spec.type === 3) expect(spec.max).toBeGreaterThan(spec.min!);
    }
  });

  it('offers the user the labels asked for, in the order the dropdown indexes them', () => {
    expect(VICTRON_SPECS['heater-mode'].labels).toEqual(['Off', 'Eco', 'High', 'Boost']);
    expect(VICTRON_SPECS['water-mode'].labels).toEqual(['Off', 'Eco', 'Hot', 'Boost']);
    expect(VICTRON_SPECS['ac-mode'].labels).toEqual(['Off', 'Vent', 'Cool', 'Hot', 'Auto']);
    // No "Auto" fan: the real box's auto fan cannot be asked for.
    expect(VICTRON_SPECS['ac-fan'].labels).toEqual(['Low', 'Mid', 'High', 'Night']);
    expect(VICTRON_SPECS['heater-setpoint']).toMatchObject({ min: 0, max: 30, step: 1 });
    expect(VICTRON_SPECS['ac-setpoint']).toMatchObject({ min: 16, max: 30, step: 1 });
  });

  it('sends only paths under the chosen output, or the temperature path', () => {
    for (const role of VICTRON_ROLES) {
      for (const c of [idle, heating, water, cooling, venting]) {
        for (const key of Object.keys(out(role, c))) {
          if (VICTRON_SPECS[role].node === 'virtual-temperature') expect(key).toBe('Temperature');
          else expect(key.startsWith(P), `${role} sends ${key}`).toBe(true);
        }
      }
    }
    expect(
      Object.keys(
        toDbus('heater-switch', idle, initialMemory(), { ...options, output: 'output_2' }).out,
      ),
    ).toEqual(['SwitchableOutput/output_2/State']);
  });
});

describe('heater controls', () => {
  it('show the heater as a toggle, a level and a setpoint with the room temperature', () => {
    expect(out('heater-switch', idle)).toEqual({ [`${P}State`]: 0 });
    expect(out('heater-switch', heating)).toEqual({ [`${P}State`]: 1 });
    expect(out('heater-mode', idle)).toEqual({ [`${P}Dimming`]: 0 });
    expect(out('heater-mode', heating)).toEqual({ [`${P}Dimming`]: 2 });
    expect(out('heater-setpoint', idle)).toEqual({
      [`${P}Dimming`]: 0,
      [`${P}Measurement`]: idle.heating.current,
    });
    expect(out('heater-setpoint', heating)[`${P}Dimming`]).toBe(21);
  });

  it('switch on at the last setpoint, and off', () => {
    expect(ask('heater-switch', 'State', 1, idle).intent).toEqual({ heating: { on: true } });
    const m = toDbus('heater-switch', heating, initialMemory(), options).memory;
    expect(ask('heater-switch', 'State', 1, idle, m).intent).toEqual({
      heating: { on: true, target: 21 },
    });
    expect(ask('heater-switch', 'State', 0, heating).intent).toEqual({ heating: { on: false } });
    expect(ask('heater-switch', 'Dimming', 1, idle).intent).toBeNull();
  });

  it('pick a level from the dropdown', () => {
    expect(ask('heater-mode', 'Dimming', 0, heating).intent).toEqual({ heating: { on: false } });
    expect(ask('heater-mode', 'Dimming', 3, heating).intent).toEqual({
      heating: { mode: 'boost', target: 21 },
    });
    expect(ask('heater-mode', 'Dimming', 1, idle).intent).toEqual({ heating: { mode: 'eco' } });
    expect(ask('heater-mode', 'Dimming', 9, idle)).toMatchObject({
      intent: null,
      note: 'no heating mode 9',
    });
  });

  it('treat the bottom of the slider as off, and the rest as a target', () => {
    expect(ask('heater-setpoint', 'Dimming', 0, heating).intent).toEqual({
      heating: { on: false },
    });
    expect(ask('heater-setpoint', 'Dimming', 4, heating).intent).toEqual({
      heating: { on: false },
    });
    expect(ask('heater-setpoint', 'Dimming', 19, idle).intent).toEqual({ heating: { target: 19 } });
    expect(ask('heater-setpoint', 'Dimming', 22.6, heating).intent).toEqual({
      heating: { target: 23 },
    });
  });
});

describe('water control', () => {
  it('shows and sets the level', () => {
    expect(out('water-mode', idle)).toEqual({ [`${P}Dimming`]: 0 });
    expect(out('water-mode', water)).toEqual({ [`${P}Dimming`]: 2 });
    const steps = controlSteps('real-water-levels.lin').filter((s) =>
      victronReady('water-mode', s.control),
    );
    expect(new Set(steps.map((s) => out('water-mode', s.control)[`${P}Dimming`]))).toEqual(
      new Set([0, 1, 2, 3]),
    );
    expect(ask('water-mode', 'Dimming', 3, idle).intent).toEqual({ water: { mode: 'boost' } });
    expect(ask('water-mode', 'Dimming', 0, water).intent).toEqual({ water: { mode: 'off' } });
  });
});

describe('air conditioner controls', () => {
  it('show the unit', () => {
    expect(out('ac-switch', cooling)).toEqual({ [`${P}State`]: 1 });
    expect(out('ac-switch', venting)).toEqual({ [`${P}State`]: 1 });
    expect(out('ac-switch', idle)).toEqual({ [`${P}State`]: 0 });
    expect(out('ac-mode', cooling)).toEqual({ [`${P}Dimming`]: 2 });
    expect(out('ac-fan', cooling)).toEqual({ [`${P}Dimming`]: 1 });
    expect(out('ac-setpoint', cooling)).toMatchObject({ [`${P}Dimming`]: 22 });
    // Switched off, the fan keeps the speed it last ran at, not the `low` the frame reports.
    const m = toDbus('ac-fan', cooling, initialMemory(), options).memory;
    expect(out('ac-fan', idle, m)).toEqual({ [`${P}Dimming`]: 1 });
    expect(out('ac-fan', idle)).toEqual({ [`${P}Dimming`]: 0 });
  });

  it('read the real captures', () => {
    const steps = controlSteps('real-ac-cool-speeds.lin').filter((s) =>
      victronReady('ac-fan', s.control),
    );
    expect(new Set(steps.map((s) => out('ac-fan', s.control)[`${P}Dimming`]))).toEqual(
      new Set([0, 1, 2, 3]),
    );
    expect(steps.some((s) => out('ac-setpoint', s.control)[`${P}Measurement`] !== undefined)).toBe(
      true,
    );
  });

  it('switch, choose a mode, a fan and a setpoint', () => {
    expect(ask('ac-switch', 'State', 1, idle).intent).toEqual({ ac: { on: true } });
    expect(ask('ac-switch', 'State', 0, cooling).intent).toEqual({ ac: { on: false } });
    expect(ask('ac-mode', 'Dimming', 0, cooling).intent).toEqual({ ac: { on: false } });
    expect(ask('ac-mode', 'Dimming', 1, idle).intent).toEqual({ ac: { mode: 'vent', fan: 'low' } });
    expect(ask('ac-mode', 'Dimming', 3, cooling).intent).toEqual({
      ac: { mode: 'hot', fan: 'mid' },
    });
    expect(ask('ac-fan', 'Dimming', 3, cooling).intent).toEqual({ ac: { fan: 'night' } });
    expect(ask('ac-setpoint', 'Dimming', 24, cooling).intent).toEqual({ ac: { target: 24 } });
  });

  it('remember a fan or setpoint chosen while the unit is off, for when it starts', () => {
    const fan = ask('ac-fan', 'Dimming', 2, idle);
    expect(fan.intent).toBeNull();
    expect(fan.note).toContain('high');
    expect(ask('ac-mode', 'Dimming', 2, idle, fan.memory).intent).toEqual({
      ac: { mode: 'cool', fan: 'high' },
    });
    const target = ask('ac-setpoint', 'Dimming', 25, venting);
    expect(target.intent).toBeNull();
    expect(out('ac-setpoint', venting, target.memory)[`${P}Dimming`]).toBe(25);
  });
});

describe('temperature sensors', () => {
  it('publish the three temperatures and ask nothing', () => {
    expect(out('temp-room', idle)).toEqual({ Temperature: idle.heating.current });
    expect(out('temp-water', idle)).toEqual({ Temperature: idle.water.current });
    expect(out('temp-ac', cooling)).toEqual(
      cooling.ac.current === null ? {} : { Temperature: cooling.ac.current },
    );
    expect(ask('temp-room', 'Dimming', 1, idle).intent).toBeNull();
    expect(victronReady('temp-ac', { ...idle, ac: { ...idle.ac, current: null } })).toBe(false);
  });
});

describe('round trips', () => {
  const cases: [VictronRole, string, number, TrumaControl][] = [
    ['heater-switch', 'State', 1, idle],
    ['heater-switch', 'State', 0, heating],
    ['heater-mode', 'Dimming', 3, heating],
    ['heater-setpoint', 'Dimming', 19, idle],
    ['heater-setpoint', 'Dimming', 0, heating],
    ['water-mode', 'Dimming', 1, idle],
    ['ac-switch', 'State', 0, cooling],
    ['ac-mode', 'Dimming', 4, idle],
    ['ac-fan', 'Dimming', 3, cooling],
    ['ac-setpoint', 'Dimming', 27, cooling],
  ];
  for (const [role, path, value, control] of cases) {
    it(`${role} ${path}=${value}`, () => {
      const r = ask(role, path, value, control);
      expect(r.intent).not.toBeNull();
      const after = projectIntent(control, r.intent as Intent);
      expect(toDbus(role, after, r.memory, options).out[`${P}${path}`]).toBe(value);
    });
  }
});

describe('messages from the GX', () => {
  it('are recognised by their source path, and echoes of our own writes are ignored', () => {
    expect(isFromVictron({ payload: 1, source_path: '/SwitchableOutput/output_1/State' })).toBe(
      true,
    );
    expect(isFromVictron({ payload: 1, topic: 'x' })).toBe(false);
    const mapping = victronMapping('heater-switch', options);
    const lastOut = { [`${P}State`]: 1 };
    expect(mapping.echo({ source_path: `/${P}State`, payload: 1 }, lastOut)).toBe(true);
    expect(mapping.echo({ source_path: `/${P}State`, payload: 0 }, lastOut)).toBe(false);
  });
});
