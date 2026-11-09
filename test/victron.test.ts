import { describe, expect, it } from 'vitest';
import {
  OFF_LABEL,
  VICTRON_ROLES,
  VICTRON_SPECS,
  fromDbus,
  initialMemory,
  isFromVictron,
  stepLegend,
  toDbus,
  victronMapping,
  victronReady,
  type VictronMessage,
  type VictronRole,
} from '../src/adapters/victron.js';
import { initialState, step, type AdapterInput } from '../src/adapters/core.js';
import { projectIntent, type TrumaControl } from '../src/truma/control.js';
import type { Intent } from '../src/truma/intent.js';
import { controlSteps, finalControl } from './control-fixtures.js';

const options = {
  output: 'output_1',
  temperaturePath: 'Temperature',
  defaultTarget: 18,
  defaultAcTarget: 22,
};
const P = 'SwitchableOutput/output_1/';
const S = `${P}State`;
const D = `${P}Dimming`;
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
) => fromDbus(role, { source_path: `/${P}${path}`, payload }, control, memory, options);

describe('the Victron layout', () => {
  it('describes a creatable node for every role', () => {
    for (const role of VICTRON_ROLES) {
      const spec = VICTRON_SPECS[role];
      if (spec.node === 'virtual-temperature') expect(spec.temperatureType).toBeDefined();
      else expect(spec.type).toBeDefined();
      if (spec.type === 4) expect(spec.steps!.length).toBeGreaterThan(1);
      if (spec.type === 3) expect(spec.max).toBeGreaterThan(spec.min!);
    }
  });

  it('puts the levels on segments, with off on the switch itself', () => {
    expect(VICTRON_SPECS['heater-mode'].steps).toEqual(['Eco', 'High', 'Boost']);
    expect(VICTRON_SPECS['water-mode'].steps).toEqual(['Eco', 'Hot', 'Boost']);
    expect(VICTRON_SPECS['ac-mode'].steps).toEqual(['Vent', 'Cool', 'Hot', 'Auto']);
    // No "Auto" fan: the real box's auto fan cannot be asked for.
    expect(VICTRON_SPECS['ac-fan'].steps).toEqual(['Low', 'Mid', 'High', 'Night']);
    expect(VICTRON_SPECS['heater-setpoint']).toMatchObject({ min: 5, max: 30, step: 1 });
    expect(VICTRON_SPECS['ac-setpoint']).toMatchObject({ min: 16, max: 30, step: 1 });
    // /Dimming numbers segments from 1; a GUI without labels shows the numbers,
    // so the name carries the legend...
    expect(stepLegend(['Eco', 'High', 'Boost'])).toBe('1 Eco · 2 High · 3 Boost');
    // ...and the labels are indexed the same way, with the off state at 0 as
    // a keyword the GUI translates.
    expect(VICTRON_SPECS['heater-mode'].labels).toEqual([OFF_LABEL, 'Eco', 'High', 'Boost']);
    expect(VICTRON_SPECS['ac-mode'].labels).toEqual([OFF_LABEL, 'Vent', 'Cool', 'Hot', 'Auto']);
    expect(OFF_LABEL).toBe('/off');
    for (const role of VICTRON_ROLES) {
      const spec = VICTRON_SPECS[role];
      if (spec.steps) expect(spec.labels, role).toEqual([OFF_LABEL, ...spec.steps]);
      else expect(spec.labels, role).toBeUndefined();
    }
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
  it('show the heater as a toggle, a stepped level and a setpoint with the room temperature', () => {
    expect(out('heater-switch', idle)).toEqual({ [S]: 0 });
    expect(out('heater-switch', heating)).toEqual({ [S]: 1 });
    // Off, with the last level still selected on its segment.
    expect(out('heater-mode', idle)).toEqual({ [S]: 0, [D]: 1 });
    expect(out('heater-mode', heating)).toEqual({ [S]: 1, [D]: 2 });
    const m = toDbus('heater-mode', heating, initialMemory(), options).memory;
    expect(out('heater-mode', idle, m)).toEqual({ [S]: 0, [D]: 2 });
    // Off, the setpoint shows what switching on would use rather than zero:
    // nothing has been seen, so the configured default.
    expect(out('heater-setpoint', idle)).toEqual({
      [D]: options.defaultTarget,
      [`${P}Measurement`]: idle.heating.current,
    });
    expect(out('heater-setpoint', heating)[D]).toBe(21);
    // Once a target has been seen, that is what it goes back to showing.
    const seen = toDbus('heater-setpoint', heating, initialMemory(), options).memory;
    expect(out('heater-setpoint', idle, seen)[D]).toBe(21);
  });

  it('switch on at the last setpoint, or the default, and off', () => {
    expect(ask('heater-switch', 'State', 1, idle).intent).toEqual({
      heating: { on: true, target: options.defaultTarget },
    });
    const m = toDbus('heater-switch', heating, initialMemory(), options).memory;
    expect(ask('heater-switch', 'State', 1, idle, m).intent).toEqual({
      heating: { on: true, target: 21 },
    });
    expect(ask('heater-switch', 'State', 0, heating).intent).toEqual({ heating: { on: false } });
    expect(ask('heater-switch', 'Dimming', 1, idle).intent).toBeNull();
  });

  it('take a tapped segment as the level, switching on if need be', () => {
    expect(ask('heater-mode', 'Dimming', 3, heating).intent).toEqual({
      heating: { mode: 'boost', target: 21 },
    });
    expect(ask('heater-mode', 'Dimming', 1, idle).intent).toEqual({
      heating: { mode: 'eco', target: options.defaultTarget },
    });
    expect(ask('heater-mode', 'Dimming', 9, idle)).toMatchObject({
      intent: null,
      note: 'no segment 9',
    });
    // The control's own switch: off, or on at the level its segment shows.
    expect(ask('heater-mode', 'State', 0, heating).intent).toEqual({ heating: { on: false } });
    const m = toDbus('heater-mode', heating, initialMemory(), options).memory;
    expect(ask('heater-mode', 'State', 1, idle, m).intent).toEqual({
      heating: { mode: 'high', target: 21 },
    });
  });

  it('change the setpoint of a running heater, and only remember it for one that is off', () => {
    // The slider never switches anything: off, it hands the value to the
    // truma node to hold as the next target, and shows it.
    const r = ask('heater-setpoint', 'Dimming', 19, idle);
    expect(r.intent).toBeNull();
    expect(r.remember).toEqual({ heating: { target: 19 } });
    expect(r.note).toContain('19');
    expect(out('heater-setpoint', idle, r.memory)[D]).toBe(19);
    expect(ask('heater-setpoint', 'Dimming', 22.6, heating).intent).toEqual({
      heating: { target: 23 },
    });
    const a = ask('ac-setpoint', 'Dimming', 24, idle);
    expect(a.intent).toBeNull();
    expect(a.remember).toEqual({ ac: { target: 24 } });
  });

  it('switch on at the next target the node holds, whichever UI chose it', () => {
    // What went wrong at the real heater: the slider's adapter remembered 23,
    // the level control's adapter - another node, another memory - switched
    // on at 20. The node now publishes the next target to every adapter.
    const next = { ...idle, heating: { ...idle.heating, nextTarget: 23 } };
    expect(out('heater-setpoint', next)[D]).toBe(23);
    expect(ask('heater-mode', 'Dimming', 2, next).intent).toEqual({
      heating: { mode: 'high', target: 23 },
    });
    // The Aventa reports a target while off; what the node holds wins over it.
    const acNext = { ...idle, ac: { ...idle.ac, nextTarget: 26 } };
    expect(out('ac-setpoint', acNext)[D]).toBe(26);
    expect(ask('ac-mode', 'Dimming', 2, acNext).intent).toEqual({
      ac: { mode: 'cool', fan: 'low', target: 26 },
    });
    // Running, the real target is what counts.
    expect(
      out('heater-setpoint', { ...heating, heating: { ...heating.heating, nextTarget: 23 } })[D],
    ).toBe(21);
  });
});

describe('water control', () => {
  it('shows and sets the level on its segments', () => {
    expect(out('water-mode', idle)).toEqual({ [S]: 0, [D]: 2 });
    expect(out('water-mode', water)).toEqual({ [S]: 1, [D]: 2 });
    const steps = controlSteps('real-water-levels.lin').filter((s) =>
      victronReady('water-mode', s.control),
    );
    // Boost, hot, eco, then off - with the memory carried along, so that off
    // still shows the eco it was last at on its segment.
    let memory = initialMemory();
    const seen: string[] = [];
    for (const s of steps) {
      const r = toDbus('water-mode', s.control, memory, options);
      memory = r.memory;
      seen.push(`${r.out[S]}/${r.out[D]}`);
    }
    expect(new Set(seen)).toEqual(new Set(['0/1', '1/1', '1/2', '1/3']));
    expect(seen[seen.length - 1]).toBe('0/1');
    expect(ask('water-mode', 'Dimming', 3, idle).intent).toEqual({ water: { mode: 'boost' } });
    expect(ask('water-mode', 'State', 0, water).intent).toEqual({ water: { mode: 'off' } });
    expect(ask('water-mode', 'State', 1, idle).intent).toEqual({ water: { mode: 'hot' } });
    const m = toDbus(
      'water-mode',
      projectIntent(idle, { water: { mode: 'eco' } }),
      initialMemory(),
      options,
    ).memory;
    expect(ask('water-mode', 'State', 1, idle, m).intent).toEqual({ water: { mode: 'eco' } });
  });
});

describe('air conditioner controls', () => {
  it('show the unit', () => {
    expect(out('ac-switch', cooling)).toEqual({ [S]: 1 });
    expect(out('ac-switch', venting)).toEqual({ [S]: 1 });
    expect(out('ac-switch', idle)).toEqual({ [S]: 0 });
    expect(out('ac-mode', cooling)).toEqual({ [S]: 1, [D]: 2 });
    expect(out('ac-mode', idle)).toEqual({ [S]: 0, [D]: 4 });
    expect(out('ac-fan', cooling)).toEqual({ [S]: 1, [D]: 2 });
    expect(out('ac-setpoint', cooling)).toMatchObject({ [D]: 22 });
    // Switched off, the fan keeps the speed it last ran at, not the `low` the frame reports.
    const m = toDbus('ac-fan', cooling, initialMemory(), options).memory;
    expect(out('ac-fan', idle, m)).toEqual({ [S]: 0, [D]: 2 });
    expect(out('ac-fan', idle)).toEqual({ [S]: 0, [D]: 1 });
  });

  it('read the real captures', () => {
    const steps = controlSteps('real-ac-cool-speeds.lin').filter((s) =>
      victronReady('ac-fan', s.control),
    );
    expect(new Set(steps.map((s) => out('ac-fan', s.control)[D]))).toEqual(new Set([1, 2, 3, 4]));
    expect(steps.some((s) => out('ac-setpoint', s.control)[`${P}Measurement`] !== undefined)).toBe(
      true,
    );
  });

  it('switch, choose a mode, a fan and a setpoint', () => {
    expect(ask('ac-switch', 'State', 1, idle).intent).toEqual({
      ac: { on: true, target: options.defaultAcTarget },
    });
    expect(ask('ac-switch', 'State', 0, cooling).intent).toEqual({ ac: { on: false } });
    expect(ask('ac-mode', 'State', 0, cooling).intent).toEqual({ ac: { on: false } });
    // The mode control is the on/off too, so switching on through it names
    // the setpoint, as the setpoint control shows it: the Aventa's own 22 here.
    expect(ask('ac-mode', 'State', 1, idle).intent).toEqual({
      ac: { mode: 'auto', fan: 'low', target: 22 },
    });
    // Vent has no setpoint and asks for none.
    expect(ask('ac-mode', 'Dimming', 1, idle).intent).toEqual({ ac: { mode: 'vent', fan: 'low' } });
    expect(ask('ac-mode', 'Dimming', 3, cooling).intent).toEqual({
      ac: { mode: 'hot', fan: 'mid', target: 22 },
    });
    expect(ask('ac-fan', 'Dimming', 4, cooling).intent).toEqual({ ac: { fan: 'night' } });
    expect(ask('ac-setpoint', 'Dimming', 24, cooling).intent).toEqual({ ac: { target: 24 } });
  });

  it('let the fan on its own mean ventilation, as the HomeKit fan does', () => {
    expect(ask('ac-fan', 'Dimming', 3, idle).intent).toEqual({ ac: { mode: 'vent', fan: 'high' } });
    expect(ask('ac-fan', 'State', 1, idle).intent).toEqual({ ac: { mode: 'vent', fan: 'low' } });
    expect(ask('ac-fan', 'State', 1, cooling).intent).toBeNull();
    expect(ask('ac-fan', 'State', 0, venting).intent).toEqual({ ac: { on: false } });
    const target = ask('ac-setpoint', 'Dimming', 25, venting);
    expect(target.intent).toBeNull();
    expect(out('ac-setpoint', venting, target.memory)[D]).toBe(25);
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

describe('the setpoint defaults', () => {
  const opts = { ...options, defaultTarget: 20, defaultAcTarget: 25 };
  const at = (role: VictronRole, control: TrumaControl, memory = initialMemory()) =>
    toDbus(role, control, memory, opts).out[`${P}Dimming`];
  // The two appliances differ in a way that decides how much the defaults
  // matter. The Combi zeroes its room setpoint when the heating is off, so
  // control.heating.target is null and the default is what shows. The Aventa
  // keeps reporting its own setpoint on frame 0x17 whether it is running or
  // not, so control.ac.target is almost always a real number and the AC
  // default is only ever a cold-start fallback.
  const acUnknown: TrumaControl = { ...idle, ac: { ...idle.ac, target: null } };

  it('show the heating default while the heating is off, because the Combi reports none', () => {
    expect(idle.heating.target).toBeNull();
    expect(at('heater-setpoint', idle)).toBe(20);
  });

  it('show the air conditioner’s own setpoint even when it is off, so the default rarely shows', () => {
    expect(idle.ac.target).toBe(22);
    expect(at('ac-setpoint', idle)).toBe(22);
    // Only with nothing reported at all does the default appear.
    expect(at('ac-setpoint', acUnknown)).toBe(25);
  });

  it('prefer the live value, then the remembered one, then the default', () => {
    expect(at('heater-setpoint', heating)).toBe(21);
    const seen = toDbus('heater-setpoint', heating, initialMemory(), opts).memory;
    expect(at('heater-setpoint', idle, seen)).toBe(21);
  });

  it('switch on at whatever the control is showing, so the two agree', () => {
    const fromGx = (role: VictronRole, control: TrumaControl) =>
      fromDbus(role, { source_path: `/${P}State`, payload: 1 }, control, initialMemory(), opts)
        .intent;
    expect(fromGx('heater-switch', idle)).toEqual({ heating: { on: true, target: 20 } });
    expect(fromGx('ac-switch', idle)).toEqual({ ac: { on: true, target: 22 } });
    expect(fromGx('ac-switch', acUnknown)).toEqual({ ac: { on: true, target: 25 } });
  });

  it('start the slider at the panel minimum, so there is no "below it is off"', () => {
    expect(VICTRON_SPECS['heater-setpoint'].min).toBe(5);
    expect(VICTRON_SPECS['ac-setpoint'].min).toBe(16);
  });
});

/**
 * The single-choice rendering of a stepped switch - the off state named in
 * /Settings/Labels - writes two values for one tap: /Dimming with the step,
 * then /State 1 if the output was off. Its off button writes /State 0 alone.
 * These run the real adapter loop, not just the mapping, because the second
 * write is swallowed by the loop's echo check rather than by the mapping.
 */
describe('a single-choice stepped control, through the adapter loop', () => {
  const run = (role: VictronRole, inputs: AdapterInput<VictronMessage>[]) => {
    const mapping = victronMapping(role, options);
    let s = initialState(initialMemory());
    return inputs.map((input) => {
      const r = step(s, input, mapping, { revertAfterMs: 240_000 });
      s = r.state;
      return r;
    });
  };
  const seen = (control: TrumaControl): AdapterInput<VictronMessage> => ({
    kind: 'state',
    control,
    tMs: 0,
  });
  const gx = (path: string, payload: number, tMs: number): AdapterInput<VictronMessage> => ({
    kind: 'integration',
    message: { source_path: `/${P}${path}`, payload },
    tMs,
  });

  it('turns a tapped step into one command: the Dimming acts, the State that follows is an echo', () => {
    const r = run('ac-mode', [seen(idle), gx('Dimming', 2, 1), gx('State', 1, 2)]);
    expect(r[1]!.intent).toEqual({ ac: { mode: 'cool', fan: 'low', target: 22 } });
    // Our own projection already shows the switch on, so the GUI's State 1
    // is indistinguishable from the echo of what we sent, and is dropped.
    expect(r[1]!.emit).toMatchObject({ [S]: 1, [D]: 2 });
    expect(r[2]!.intent).toBeNull();
    expect(r[2]!.note).toBeNull();
    expect(r[2]!.emit).toBeNull();
  });

  it('does the same for the heating level and the hot water', () => {
    const heat = run('heater-mode', [seen(idle), gx('Dimming', 3, 1), gx('State', 1, 2)]);
    expect(heat[1]!.intent).toEqual({ heating: { mode: 'boost', target: options.defaultTarget } });
    expect(heat[2]!.intent).toBeNull();
    const water = run('water-mode', [seen(idle), gx('Dimming', 1, 1), gx('State', 1, 2)]);
    expect(water[1]!.intent).toEqual({ water: { mode: 'eco' } });
    expect(water[2]!.intent).toBeNull();
  });

  it('switches off from the off button, which writes State 0 alone', () => {
    const r = run('ac-mode', [seen(cooling), gx('State', 0, 1)]);
    expect(r[1]!.intent).toEqual({ ac: { on: false } });
    expect(r[1]!.emit).toMatchObject({ [S]: 0 });
  });

  it('keeps the off state on the control while off, with the remembered step behind it', () => {
    // While off the single-choice GUI lights its off button and no step; the
    // Dimming we send is what a master-switch "on" will land on - Auto by
    // default, as the examples say.
    const r = run('ac-mode', [seen(idle)]);
    expect(r[0]!.emit).toEqual({ [S]: 0, [D]: 4 });
  });

  it('is not fooled by the two writes arriving as separate ticks far apart', () => {
    // Even a late State 1 is an echo as long as nothing else moved in between.
    const r = run('ac-mode', [seen(idle), gx('Dimming', 3, 1), gx('State', 1, 5_000)]);
    expect(r[2]!.intent).toBeNull();
  });
});

describe('round trips', () => {
  const cases: [VictronRole, string, number, TrumaControl][] = [
    ['heater-switch', 'State', 1, idle],
    ['heater-switch', 'State', 0, heating],
    ['heater-mode', 'Dimming', 3, heating],
    ['heater-mode', 'Dimming', 1, idle],
    ['heater-mode', 'State', 0, heating],
    ['heater-setpoint', 'Dimming', 19, heating],
    ['water-mode', 'Dimming', 1, idle],
    ['water-mode', 'State', 0, water],
    ['ac-switch', 'State', 0, cooling],
    ['ac-mode', 'Dimming', 4, idle],
    ['ac-mode', 'State', 0, cooling],
    ['ac-fan', 'Dimming', 4, cooling],
    ['ac-fan', 'Dimming', 2, idle],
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
    const lastOut = { [S]: 1 };
    const none = () => false;
    expect(mapping.echo({ source_path: `/${S}`, payload: 1 }, lastOut, none)).toBe(true);
    expect(mapping.echo({ source_path: `/${S}`, payload: 0 }, lastOut, none)).toBe(false);
    // A late echo: not the newest value any more, but one we sent lately.
    const sentLately = (key: string, value: unknown) => key === S && value === 0;
    expect(mapping.echo({ source_path: `/${S}`, payload: 0 }, lastOut, sentLately)).toBe(true);
  });
});
