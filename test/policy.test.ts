import { describe, expect, it } from 'vitest';
import { applyExclusivity, policyCurrent } from '../src/truma/policy.js';
import type { TrumaCommandInput } from '../src/truma/command.js';

const bothOff = { heatingOn: false, acOn: false };
const heatingOn = { heatingOn: true, acOn: false };
const acOn = { heatingOn: false, acOn: true };

const apply = (input: TrumaCommandInput, current = bothOff) => {
  const r = applyExclusivity(input, current);
  if (!r.ok) throw new Error(r.error);
  return r;
};

describe('applyExclusivity', () => {
  it('turns the air conditioner off when the heating is switched on over it', () => {
    const r = apply({ heatingMode: 'eco', targetTempRoom: 19 }, acOn);
    expect(r.input).toEqual({ heatingMode: 'eco', targetTempRoom: 19, ac: { mode: 'off' } });
    expect(r.applied).toEqual(['air conditioning off']);
  });

  it('counts a room target alone as switching the heating on', () => {
    expect(apply({ targetTempRoom: 21 }, acOn).input).toEqual({
      targetTempRoom: 21,
      ac: { mode: 'off' },
    });
    // ...and null or 0 as switching it off, which asks nothing of the AC.
    expect(apply({ targetTempRoom: null }, acOn).input).toEqual({ targetTempRoom: null });
    expect(apply({ targetTempRoom: 0 }, acOn).input).toEqual({ targetTempRoom: 0 });
  });

  it('turns the heating off when the air conditioner is switched on over it, vent included', () => {
    for (const mode of ['vent', 'cool', 'hot', 'auto'] as const) {
      const r = apply({ ac: { mode, fanSpeed: 'low' } }, heatingOn);
      expect(r.input, mode).toEqual({ ac: { mode, fanSpeed: 'low' }, heatingMode: 'off' });
      expect(r.applied, mode).toEqual(['heating off']);
    }
  });

  it('leaves an appliance that is already off alone, so the bytes stay the box’s', () => {
    // An explicit "AC off" would also write the fan as off; the real box
    // carries the last reported speed when the AC was off to begin with.
    expect(apply({ heatingMode: 'eco' }, bothOff)).toMatchObject({
      input: { heatingMode: 'eco' },
      applied: [],
    });
    expect(apply({ ac: { mode: 'cool' } }, bothOff)).toMatchObject({
      input: { ac: { mode: 'cool' } },
      applied: [],
    });
  });

  it('never touches the water', () => {
    expect(apply({ targetTempWater: 'hot' }, { heatingOn: true, acOn: true }).input).toEqual({
      targetTempWater: 'hot',
    });
    expect(apply({ heatingMode: 'eco', targetTempWater: 60 }, acOn).input).toEqual({
      heatingMode: 'eco',
      targetTempWater: 60,
      ac: { mode: 'off' },
    });
  });

  it('does not read a fan speed or a setpoint alone as switching the AC on', () => {
    expect(apply({ ac: { fanSpeed: 'high' } }, heatingOn).input).toEqual({
      ac: { fanSpeed: 'high' },
    });
    expect(apply({ ac: { targetTemp: 22 } }, heatingOn).input).toEqual({
      ac: { targetTemp: 22 },
    });
  });

  it('respects a request that already switches the other off', () => {
    expect(apply({ heatingMode: 'high', ac: { mode: 'off' } }, acOn)).toMatchObject({
      input: { heatingMode: 'high', ac: { mode: 'off' } },
      applied: [],
    });
    expect(apply({ heatingMode: 'off', ac: { mode: 'cool' } }, heatingOn)).toMatchObject({
      applied: [],
    });
  });

  it('refuses both on at once rather than picking one', () => {
    const r = applyExclusivity({ heatingMode: 'eco', ac: { mode: 'cool' } }, bothOff);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('cannot both be on');
    const t = applyExclusivity({ targetTempRoom: 20, ac: { mode: 'vent' } }, bothOff);
    expect(t.ok).toBe(false);
  });

  it('keeps the fields it adds to beside the ones given', () => {
    const r = apply({ heatingMode: 'eco', ac: { fanSpeed: 'low' } }, acOn);
    expect(r.input.ac).toEqual({ fanSpeed: 'low', mode: 'off' });
  });
});

describe('policyCurrent', () => {
  it('reads what is running out of the write values', () => {
    const base = {
      target_temp_room: 0,
      heating_mode: 0,
      target_temp_water: 0,
      energy_mix: 1,
      el_power_level: 0,
      ac_mode: 0,
      ac_fan_speed: 0x71,
      ac_target_temp: 0,
    };
    expect(policyCurrent(base)).toEqual({ heatingOn: false, acOn: false });
    expect(policyCurrent({ ...base, heating_mode: 1 })).toEqual({ heatingOn: true, acOn: false });
    expect(policyCurrent({ ...base, ac_mode: 4 })).toEqual({ heatingOn: false, acOn: true });
  });
});

describe('the energy selection and the policy', () => {
  it('leaves an energy request alone whatever is running', () => {
    for (const current of [bothOff, heatingOn, acOn, { heatingOn: true, acOn: true }]) {
      const r = apply({ energy: { source: 'mix', power: 1800 } }, current);
      expect(r.input).toEqual({ energy: { source: 'mix', power: 1800 } });
      expect(r.applied).toEqual([]);
    }
  });
});
