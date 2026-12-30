import { describe, expect, it } from 'vitest';
import { deriveControl, projectIntent, waterModeOf } from '../src/truma/control.js';
import { emptyState } from '../src/truma/state.js';
import { controlSteps, finalControl } from './control-fixtures.js';

const known = (name: string) => controlSteps(name).filter((s) => s.control.bus.settingsKnown);

describe('deriveControl on the real captures', () => {
  it('knows nothing until the bus has spoken', () => {
    const c = deriveControl({
      state: emptyState(),
      live: false,
      txEnabled: false,
      mode: 'passive',
      persistedAgeMs: null,
      pending: null,
    });
    expect(c.heating).toEqual({
      on: null,
      mode: null,
      target: null,
      nextTarget: null,
      current: null,
      active: null,
    });
    expect(c.water).toEqual({ mode: null, target: null, current: null, active: null });
    expect(c.ac).toEqual({
      on: null,
      mode: null,
      fan: null,
      target: null,
      nextTarget: null,
      nextFan: null,
      current: null,
      active: null,
    });
    expect(c.fault).toEqual({ code: null, active: false });
    expect(c.bus).toMatchObject({ live: false, settingsKnown: false, acKnown: false });
    expect(c.pending).toBeNull();
  });

  it('reads an idle heater as off and inactive, with its temperatures', () => {
    const c = finalControl('real-idle-inetbox.lin');
    expect(c.heating).toMatchObject({ on: false, mode: 'off', target: null, active: false });
    expect(c.water).toMatchObject({ mode: 'off', target: null, active: false });
    expect(c.heating.current).toBeTypeOf('number');
    expect(c.water.current).toBeTypeOf('number');
    expect(c.fault).toEqual({ code: null, active: false });
    for (const s of controlSteps('real-idle-inetbox.lin')) {
      expect(s.control.heating.active).not.toBe(true);
      expect(s.control.water.active).not.toBe(true);
    }
  });

  it('sees room heating switch on, and the room actually being heated', () => {
    const steps = known('real-heat-eco-21-then-23.lin');
    expect(steps.some((s) => s.control.heating.on && s.control.heating.mode === 'eco')).toBe(true);
    expect(steps.some((s) => s.control.heating.target === 21)).toBe(true);
    expect(steps.some((s) => s.control.heating.target === 23)).toBe(true);
    expect(steps.some((s) => s.control.heating.active === true)).toBe(true);
    // Switched on is not the same as heating: the panel reports standby first.
    const firstOn = steps.findIndex((s) => s.control.heating.on);
    const firstActive = steps.findIndex((s) => s.control.heating.active);
    expect(firstActive).toBeGreaterThan(firstOn);
  });

  it('reads the room as heated when the panel reports 0xd0, not only 0xf0', () => {
    // Frame 0x22 byte 1 carries a flag in bit 0x20 on top of the state, so
    // "heating on" arrives as 0xf0 or 0xd0. real-master-reboot ends on 0xd0
    // with the settings buffers reporting eco at 23 °C, operating_status "on"
    // and error_code 0 - the heater running, nothing wrong. Comparing the
    // whole byte against 0xf0 called that "error" and not heating.
    const steps = known('real-master-reboot.lin');
    const last = steps[steps.length - 1]!;
    expect(last.state.display.cpPlusDisplayStatus).toMatchObject({
      code: 0xd0,
      label: 'heating on',
    });
    expect(last.state.settings.operatingStatus?.label).toBe('on');
    expect(last.control.fault).toEqual({ code: null, active: false });
    expect(last.control.heating).toMatchObject({ on: true, mode: 'eco', target: 23, active: true });
  });

  it('never reports the room as heated while only the water is', () => {
    const steps = controlSteps('real-water-levels.lin');
    const modes = new Set(known('real-water-levels.lin').map((s) => s.control.water.mode));
    expect(modes).toEqual(new Set(['off', 'eco', 'hot', 'boost']));
    expect(steps.some((s) => s.control.water.active === true)).toBe(true);
    for (const s of steps) {
      expect(s.control.heating.on).not.toBe(true);
      // The Combi runs for the boiler; operating_status says 7 just the same.
      expect(s.control.heating.active).not.toBe(true);
    }
    // Boost heats too: the status byte says "hot heating" for it.
    expect(
      steps.some((s) => s.control.water.mode === 'boost' && s.control.water.active === true),
    ).toBe(true);
  });

  it('never reports the room as heated while only the fan runs', () => {
    for (const s of controlSteps('real-clockmode-ac-timer-vent.lin')) {
      expect(s.control.heating.on).not.toBe(true);
      expect(s.control.heating.active).not.toBe(true);
    }
  });

  it('reads the air conditioner, including every fan speed', () => {
    const steps = controlSteps('real-ac-cool-speeds.lin');
    const fans = new Set(steps.map((s) => s.control.ac.fan).filter((f) => f !== null));
    // Frame 0x17 keeps reporting the last speed after the unit is switched
    // off, so `off` is never seen here; `ac.on` is what says it stopped.
    expect(fans).toEqual(new Set(['low', 'mid', 'high', 'night']));
    expect(steps.some((s) => s.control.ac.on && s.control.ac.mode === 'cool')).toBe(true);
    expect(steps.some((s) => s.control.ac.target === 22)).toBe(true);
    expect(steps.some((s) => typeof s.control.ac.current === 'number')).toBe(true);
    const last = steps[steps.length - 1]!.control;
    expect(last.bus.acKnown).toBe(true);
    expect(last.ac.on).toBe(false);
  });

  it('decodes the fan the box asks for in auto mode', () => {
    const steps = controlSteps('real-ac-modes.lin');
    expect(steps.some((s) => s.control.ac.mode === 'auto')).toBe(true);
    expect(steps.every((s) => s.control.ac.fan !== null || s.control.ac.mode === null)).toBe(true);
  });

  it('holds a fault while the code alternates with zero, and drops it when the panel does', () => {
    // The pushes in this capture carry 0, 0, 0, 632, 0, 632 while the panel's
    // status byte says error throughout: the code alone would flicker.
    const steps = known('real-wake-and-error-632.lin');
    expect(steps.some((s) => s.control.fault.code === 632)).toBe(true);
    expect(steps.some((s) => s.control.fault.code === null && s.control.fault.active)).toBe(true);
    expect(steps.every((s) => s.control.fault.active)).toBe(true);
    // Here the fault clears: 632 once, then zeros, and the status byte
    // returns to normal a few frames later.
    const clearing = controlSteps('real-error-clears-and-silent-query.lin');
    expect(clearing.some((s) => s.control.fault.active)).toBe(true);
    expect(clearing[clearing.length - 1]!.control.fault).toEqual({ code: null, active: false });
    // And a healthy capture never shows one.
    for (const s of controlSteps('real-heat-eco-21-then-23.lin')) {
      expect(s.control.fault.active).toBe(false);
    }
  });

  it('carries what only the node knows', () => {
    const c = finalControl('real-idle-inetbox.lin', {
      live: false,
      txEnabled: true,
      mode: 'active',
      persistedAgeMs: 1234,
      pending: { id: 'c1', phase: 'uploading', intent: { heating: { on: true } }, sinceMs: 5 },
    });
    expect(c.bus).toMatchObject({
      live: false,
      txEnabled: true,
      mode: 'active',
      persistedAgeMs: 1234,
    });
    expect(c.pending).toMatchObject({ id: 'c1', phase: 'uploading' });
  });
});

describe('waterModeOf', () => {
  it('maps the four setpoints and nothing else', () => {
    expect(waterModeOf(null)).toBe('off');
    expect(waterModeOf(0)).toBe('off');
    expect(waterModeOf(40)).toBe('eco');
    expect(waterModeOf(60)).toBe('hot');
    expect(waterModeOf(200)).toBe('boost');
    expect(waterModeOf(50)).toBeNull();
  });
});

describe('projectIntent', () => {
  const idle = finalControl('real-idle-inetbox.lin');

  it('shows heating as on at the target asked for, in eco when it was off', () => {
    const p = projectIntent(idle, { heating: { on: true, target: 21 } });
    expect(p.heating).toMatchObject({ on: true, mode: 'eco', target: 21 });
    // What is actually happening is not projected.
    expect(p.heating.active).toBe(idle.heating.active);
    expect(p.heating.current).toBe(idle.heating.current);
  });

  it('keeps a running mode and changes only what was asked', () => {
    const on = projectIntent(idle, { heating: { mode: 'high', target: 20 } });
    expect(projectIntent(on, { heating: { target: 22 } }).heating).toMatchObject({
      on: true,
      mode: 'high',
      target: 22,
    });
    expect(projectIntent(on, { heating: { on: false } }).heating).toMatchObject({
      on: false,
      mode: 'off',
      target: null,
    });
  });

  it('maps water modes onto their setpoints', () => {
    expect(projectIntent(idle, { water: { mode: 'hot' } }).water).toMatchObject({
      mode: 'hot',
      target: 60,
    });
    expect(projectIntent(idle, { water: { mode: 'boost' } }).water.target).toBe(200);
    expect(projectIntent(idle, { water: { mode: 'off' } }).water.target).toBeNull();
  });

  it('projects the air conditioner, with no setpoint for vent', () => {
    const cool = projectIntent(idle, { ac: { mode: 'cool', fan: 'low', target: 22 } });
    expect(cool.ac).toMatchObject({ on: true, mode: 'cool', fan: 'low', target: 22 });
    expect(projectIntent(cool, { ac: { mode: 'vent' } }).ac).toMatchObject({
      mode: 'vent',
      target: null,
    });
    expect(projectIntent(cool, { ac: { on: false } }).ac).toMatchObject({
      on: false,
      mode: 'off',
      fan: 'off',
      target: null,
    });
    expect(projectIntent(idle, { ac: { on: true } }).ac.mode).toBe('auto');
  });

  it('applies the policy: one on means the other off', () => {
    const cooling = projectIntent(idle, { ac: { mode: 'cool' } });
    const heated = projectIntent(cooling, { heating: { on: true, target: 19 } });
    expect(heated.ac).toMatchObject({ on: false, mode: 'off' });
    expect(heated.heating).toMatchObject({ on: true, target: 19 });
    const cooledAgain = projectIntent(heated, { ac: { mode: 'vent' } });
    expect(cooledAgain.heating).toMatchObject({ on: false, mode: 'off', target: null });
    // Water is left alone throughout.
    const water = projectIntent(heated, { water: { mode: 'eco' } });
    expect(projectIntent(water, { ac: { mode: 'cool' } }).water.mode).toBe('eco');
  });

  it('does not modify its input', () => {
    const before = JSON.stringify(idle);
    projectIntent(idle, { heating: { on: true }, water: { mode: 'hot' }, ac: { on: true } });
    expect(JSON.stringify(idle)).toBe(before);
  });
});

describe('the energy selection in the control view', () => {
  it('reads the source and power the CP Plus reports', () => {
    expect(finalControl('real-energy-el1800-to-mix1800.lin').energy).toEqual({
      source: 'mix',
      power: 1800,
    });
    expect(finalControl('real-energy-mix900-to-gas.lin').energy).toEqual({
      source: 'gas',
      power: 0,
    });
    expect(finalControl('real-idle-inetbox.lin').energy).toEqual({ source: 'gas', power: 0 });
  });

  it('is null until the settings are known', () => {
    const c = deriveControl({
      state: emptyState(),
      live: false,
      txEnabled: false,
      mode: 'passive',
      persistedAgeMs: null,
      pending: null,
    });
    expect(c.energy).toEqual({ source: null, power: null });
  });

  it('projects an energy intent with the planner’s coupling', () => {
    const c = finalControl('real-energy-mix900-to-gas.lin');
    expect(projectIntent(c, { energy: { source: 'electricity' } }).energy).toEqual({
      source: 'electricity',
      power: 900,
    });
    expect(projectIntent(c, { energy: { source: 'mix', power: 1800 } }).energy).toEqual({
      source: 'mix',
      power: 1800,
    });
    const onMix = finalControl('real-energy-el1800-to-mix1800.lin');
    expect(projectIntent(onMix, { energy: { power: 900 } }).energy).toEqual({
      source: 'mix',
      power: 900,
    });
    expect(projectIntent(onMix, { energy: { source: 'gas' } }).energy).toEqual({
      source: 'gas',
      power: 0,
    });
    // Untouched by anything else.
    expect(projectIntent(onMix, { heating: { on: false } }).energy).toEqual(onMix.energy);
  });
});
