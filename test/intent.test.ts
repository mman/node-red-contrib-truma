import { describe, expect, it } from 'vitest';
import { parseIntent, toCommandInput, type Intent } from '../src/truma/intent.js';

const ok = (payload: unknown): Intent => {
  const r = parseIntent(payload);
  if (!r.ok) throw new Error(r.error);
  return r.intent;
};
const bad = (payload: unknown): string => {
  const r = parseIntent(payload);
  if (r.ok) throw new Error(`expected a refusal, got ${JSON.stringify(r.intent)}`);
  return r.error;
};

describe('parseIntent', () => {
  it('accepts each section in its own vocabulary', () => {
    expect(ok({ heating: { on: true, mode: 'eco', target: 19 } })).toEqual({
      heating: { on: true, mode: 'eco', target: 19 },
    });
    expect(ok({ water: { mode: 'hot' } })).toEqual({ water: { mode: 'hot' } });
    expect(ok({ ac: { on: true, mode: 'cool', fan: 'low', target: 22 } })).toEqual({
      ac: { on: true, mode: 'cool', fan: 'low', target: 22 },
    });
    expect(ok({ heating: { target: null } })).toEqual({ heating: { target: null } });
    expect(ok({ heating: { on: false }, water: { mode: 'off' }, ac: { on: false } })).toEqual({
      heating: { on: false },
      water: { mode: 'off' },
      ac: { on: false },
    });
    expect(ok({ energy: { source: 'mix', power: 1800 } })).toEqual({
      energy: { source: 'mix', power: 1800 },
    });
    expect(ok({ energy: { power: 900 } })).toEqual({ energy: { power: 900 } });
  });

  it('checks the energy vocabulary: three sources, two powers, none for gas', () => {
    expect(bad({ energy: { source: 'coal' } })).toContain(
      'energy.source must be one of gas, electricity, mix',
    );
    expect(bad({ energy: { power: 1000 } })).toContain('energy.power must be one of 900, 1800');
    expect(bad({ energy: { power: '900' } })).toContain('energy.power');
    expect(bad({ energy: { source: 'gas', power: 900 } })).toContain('gas but energy.power');
    expect(bad({ energy: { watts: 900 } })).toContain('energy.watts');
    expect(bad({ energy: {} })).toContain('nothing to set in energy');
  });

  it('refuses the planner-level keys: there is one vocabulary', () => {
    expect(bad({ heatingMode: 'eco', targetTempRoom: 19 })).toContain('unknown field(s)');
    expect(bad({ ac: { fanSpeed: 'low' } })).toContain('ac.fanSpeed');
    expect(bad({ ac: { targetTemp: 22 } })).toContain('ac.targetTemp');
  });

  it('names what is wrong', () => {
    expect(bad(42)).toContain('must be an object');
    expect(bad(null)).toContain('null');
    expect(bad([1])).toContain('array');
    expect(bad({})).toContain('nothing to set');
    expect(bad({ heating: {} })).toContain('nothing to set in heating');
    expect(bad({ temperature: 19 })).toContain('temperature');
    expect(bad({ heating: 'eco' })).toContain('heating must be an object');
    expect(bad({ heating: { mode: 'warm' } })).toContain('heating.mode must be one of off, eco');
    expect(bad({ water: { mode: 60 } })).toContain(
      'water.mode must be one of off, eco, hot, boost',
    );
    expect(bad({ ac: { mode: 'dry' } })).toContain('ac.mode must be one of');
    expect(bad({ ac: { fan: 'max' } })).toContain('ac.fan must be one of low, mid, high, night');
    expect(bad({ heating: { on: 'yes' } })).toContain('heating.on must be true or false');
    expect(bad({ heating: { target: '19' } })).toContain('heating.target must be a number');
    expect(bad({ ac: { target: Number.NaN } })).toContain('ac.target must be a number');
    expect(bad({ heating: { mode: 'eco', fan: 'low' } })).toContain('heating.fan');
  });

  it('refuses a request that contradicts itself', () => {
    expect(bad({ heating: { on: true, mode: 'off' } })).toContain('on is true but');
    expect(bad({ ac: { on: false, mode: 'cool' } })).toContain('on is false but');
    // on: false with mode: off is merely redundant.
    expect(ok({ heating: { on: false, mode: 'off' } })).toEqual({
      heating: { on: false, mode: 'off' },
    });
  });

  it('does not keep anything it did not recognise', () => {
    // A payload built by spreading a larger object must not leak through.
    const intent = ok({ heating: { on: true } });
    expect(Object.keys(intent)).toEqual(['heating']);
    expect(Object.keys(intent.heating!)).toEqual(['on']);
  });
});

describe('toCommandInput', () => {
  const off = { heating: 'off' as const, ac: 'off' as const };
  const running = { heating: 'high' as const, ac: 'cool' as const };
  const unknown = { heating: null, ac: null };

  it('switches off with the mode off, dropping anything else', () => {
    expect(toCommandInput({ heating: { on: false, target: 19 } }, running)).toEqual({
      heatingMode: 'off',
    });
    expect(toCommandInput({ ac: { on: false, fan: 'low', target: 22 } }, running)).toEqual({
      ac: { mode: 'off' },
    });
  });

  it('switches on in the mode already running, or a default when it was off', () => {
    expect(toCommandInput({ heating: { on: true } }, running)).toEqual({ heatingMode: 'high' });
    expect(toCommandInput({ heating: { on: true } }, off)).toEqual({ heatingMode: 'eco' });
    expect(toCommandInput({ heating: { on: true } }, unknown)).toEqual({ heatingMode: 'eco' });
    expect(toCommandInput({ ac: { on: true } }, running)).toEqual({ ac: { mode: 'cool' } });
    expect(toCommandInput({ ac: { on: true } }, off)).toEqual({ ac: { mode: 'auto' } });
  });

  it('lets an explicit mode win over the current one', () => {
    expect(toCommandInput({ heating: { on: true, mode: 'boost' } }, running)).toEqual({
      heatingMode: 'boost',
    });
    expect(toCommandInput({ heating: { mode: 'eco' } }, running)).toEqual({ heatingMode: 'eco' });
  });

  it('passes a target through, with or without a mode', () => {
    // A target alone is the planner's "switch on at this temperature".
    expect(toCommandInput({ heating: { target: 21 } }, off)).toEqual({ targetTempRoom: 21 });
    expect(toCommandInput({ heating: { on: true, target: 21 } }, off)).toEqual({
      heatingMode: 'eco',
      targetTempRoom: 21,
    });
    expect(toCommandInput({ heating: { target: null } }, running)).toEqual({
      targetTempRoom: null,
    });
    expect(toCommandInput({ ac: { mode: 'cool', fan: 'night', target: 24 } }, off)).toEqual({
      ac: { mode: 'cool', fanSpeed: 'night', targetTemp: 24 },
    });
    expect(toCommandInput({ ac: { fan: 'mid' } }, running)).toEqual({ ac: { fanSpeed: 'mid' } });
  });

  it('maps water modes onto the planner labels', () => {
    for (const mode of ['off', 'eco', 'hot', 'boost'] as const) {
      expect(toCommandInput({ water: { mode } }, off)).toEqual({ targetTempWater: mode });
    }
  });

  it('carries every section of one request together', () => {
    expect(
      toCommandInput({ heating: { on: true, target: 20 }, water: { mode: 'eco' } }, off),
    ).toEqual({ heatingMode: 'eco', targetTempRoom: 20, targetTempWater: 'eco' });
  });

  it('passes energy through as it is; the planner couples source and power', () => {
    expect(toCommandInput({ energy: { source: 'mix', power: 1800 } }, off)).toEqual({
      energy: { source: 'mix', power: 1800 },
    });
    expect(toCommandInput({ energy: { power: 900 } }, running)).toEqual({
      energy: { power: 900 },
    });
  });
});
