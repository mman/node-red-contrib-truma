import { describe, expect, it } from 'vitest';
import { boostAllowed, mergeIntent, type MergeContext } from '../src/truma/desired.js';

/** The bus with everything off and nothing remembered. */
const off: MergeContext = {
  bus: { heating: null, ac: null },
  remembered: { heating: null, ac: null, acFan: null },
};
const ctx = (
  over: Partial<{ [K in keyof MergeContext]: Partial<MergeContext[K]> }>,
): MergeContext => ({
  bus: { ...off.bus, ...over.bus },
  remembered: { ...off.remembered, ...over.remembered },
});

describe('mergeIntent: one desired state per appliance', () => {
  it('starts from the request alone when nothing is pending', () => {
    expect(mergeIntent(null, { heating: { on: true, target: 20 } }, off)).toEqual({
      heating: { on: true, mode: 'eco', target: 20 },
    });
    expect(mergeIntent(null, { water: { mode: 'hot' } }, off)).toEqual({ water: { mode: 'hot' } });
  });

  it('keeps what the earlier moves asked: on at High, then 22, then on again', () => {
    const a = mergeIntent(null, { heating: { on: true, mode: 'high', target: 20 } }, off);
    const b = mergeIntent(a, { heating: { target: 22 } }, off);
    expect(b).toEqual({ heating: { on: true, mode: 'high', target: 22 } });
    // "on" from a switch does not forget the level a segment chose.
    expect(mergeIntent(b, { heating: { on: true } }, off)).toEqual(b);
    // A level tapped after the temperature keeps the temperature.
    expect(mergeIntent(b, { heating: { mode: 'boost' } }, off)).toEqual({
      heating: { on: true, mode: 'boost', target: 22 },
    });
  });

  it('resolves the mode from the request, the pending one, the bus, then the default', () => {
    expect(mergeIntent(null, { heating: { on: true } }, ctx({ bus: { heating: 'high' } }))).toEqual(
      { heating: { on: true, mode: 'high' } },
    );
    expect(mergeIntent(null, { heating: { on: true } }, off)).toEqual({
      heating: { on: true, mode: 'eco' },
    });
    expect(mergeIntent(null, { ac: { on: true } }, off)).toEqual({
      ac: { on: true, mode: 'auto' },
    });
    expect(mergeIntent(null, { ac: { on: true } }, ctx({ bus: { ac: 'cool' } }))).toEqual({
      ac: { on: true, mode: 'cool' },
    });
  });

  it('switching off discards the rest, and a later switch-on starts afresh', () => {
    const on = { heating: { on: true, mode: 'high' as const, target: 22 } };
    expect(mergeIntent(on, { heating: { on: false } }, off)).toEqual({ heating: { on: false } });
    expect(mergeIntent(on, { heating: { mode: 'off' } }, off)).toEqual({ heating: { on: false } });
    expect(mergeIntent(on, { heating: { target: null } }, off)).toEqual({ heating: { on: false } });
    // Off, then a temperature: that is on at the temperature, not off with a number on it.
    expect(mergeIntent({ heating: { on: false } }, { heating: { target: 22 } }, off)).toEqual({
      heating: { on: true, mode: 'eco', target: 22 },
    });
    expect(mergeIntent({ heating: { on: false } }, { heating: { mode: 'high' } }, off)).toEqual({
      heating: { on: true, mode: 'high' },
    });
  });

  it('fills the setpoint from what the node remembers, only while the appliance is off', () => {
    const remembered = ctx({ remembered: { heating: 23, ac: 25 } });
    expect(mergeIntent(null, { heating: { on: true } }, remembered)).toEqual({
      heating: { on: true, mode: 'eco', target: 23 },
    });
    expect(mergeIntent(null, { heating: { mode: 'high' } }, remembered)).toEqual({
      heating: { on: true, mode: 'high', target: 23 },
    });
    // Running, the seed carries the setpoint; a remembered one must not move it.
    expect(
      mergeIntent(
        null,
        { heating: { mode: 'high' } },
        ctx({ bus: { heating: 'eco' }, remembered: { heating: 23 } }),
      ),
    ).toEqual({ heating: { on: true, mode: 'high' } });
    // A temperature in the request wins over the remembered one.
    expect(mergeIntent(null, { heating: { on: true, target: 19 } }, remembered)).toEqual({
      heating: { on: true, mode: 'eco', target: 19 },
    });
    expect(mergeIntent(null, { ac: { mode: 'cool' } }, remembered)).toEqual({
      ac: { on: true, mode: 'cool', target: 25 },
    });
    // Vent has no setpoint.
    expect(mergeIntent(null, { ac: { mode: 'vent' } }, remembered)).toEqual({
      ac: { on: true, mode: 'vent' },
    });
  });

  it('fills the fan the air conditioner last ran at, except in auto', () => {
    const remembered = ctx({ remembered: { acFan: 'high' } });
    expect(mergeIntent(null, { ac: { mode: 'cool' } }, remembered)).toEqual({
      ac: { on: true, mode: 'cool', fan: 'high' },
    });
    expect(mergeIntent(null, { ac: { mode: 'vent' } }, remembered)).toEqual({
      ac: { on: true, mode: 'vent', fan: 'high' },
    });
    expect(mergeIntent(null, { ac: { mode: 'auto' } }, remembered)).toEqual({
      ac: { on: true, mode: 'auto' },
    });
    expect(mergeIntent(null, { ac: { mode: 'cool', fan: 'low' } }, remembered)).toEqual({
      ac: { on: true, mode: 'cool', fan: 'low' },
    });
    // Running, frame 0x17 reports the fan; nothing to fill.
    expect(
      mergeIntent(
        null,
        { ac: { mode: 'cool' } },
        ctx({ bus: { ac: 'vent' }, remembered: { acFan: 'high' } }),
      ),
    ).toEqual({
      ac: { on: true, mode: 'cool' },
    });
  });

  it('a fan tap keeps the pending mode, and a mode change to auto drops a pending fan', () => {
    const vent = mergeIntent(null, { ac: { mode: 'vent', fan: 'high' } }, off);
    expect(mergeIntent(vent, { ac: { mode: 'cool' } }, off)).toEqual({
      ac: { on: true, mode: 'cool', fan: 'high' },
    });
    expect(mergeIntent(vent, { ac: { fan: 'low' } }, off)).toEqual({
      ac: { on: true, mode: 'vent', fan: 'low' },
    });
    expect(mergeIntent(vent, { ac: { mode: 'auto' } }, off)).toEqual({
      ac: { on: true, mode: 'auto' },
    });
  });

  it('keeps the appliances exclusive: the newer switch-on drops the pending one', () => {
    const acOn = { ac: { on: true, mode: 'cool' as const, target: 24 } };
    expect(mergeIntent(acOn, { heating: { on: true } }, off)).toEqual({
      heating: { on: true, mode: 'eco' },
    });
    const heatingOn = { heating: { on: true, mode: 'eco' as const, target: 22 } };
    expect(mergeIntent(heatingOn, { ac: { mode: 'cool' } }, off)).toEqual({
      ac: { on: true, mode: 'cool' },
    });
    // A pending switch-off of the other appliance is kept: no conflict.
    expect(mergeIntent({ heating: { on: false } }, { ac: { mode: 'cool' } }, off)).toEqual({
      heating: { on: false },
      ac: { on: true, mode: 'cool' },
    });
    // Both named on in one request: left for the policy to refuse.
    expect(mergeIntent(null, { heating: { on: true }, ac: { mode: 'cool' } }, off)).toEqual({
      heating: { on: true, mode: 'eco' },
      ac: { on: true, mode: 'cool' },
    });
  });

  it('carries the sections the request does not name', () => {
    const pending = mergeIntent(null, { water: { mode: 'hot' }, ac: { mode: 'cool' } }, off);
    expect(mergeIntent(pending, { water: { mode: 'eco' } }, off)).toEqual({
      ac: { on: true, mode: 'cool' },
      water: { mode: 'eco' },
    });
    expect(
      mergeIntent(
        { heating: { on: true, mode: 'eco', target: 20 } },
        { water: { mode: 'off' } },
        off,
      ),
    ).toEqual({
      heating: { on: true, mode: 'eco', target: 20 },
      water: { mode: 'off' },
    });
  });

  it('couples energy the way the planner does', () => {
    expect(
      mergeIntent({ energy: { source: 'mix', power: 1800 } }, { energy: { source: 'gas' } }, off),
    ).toEqual({
      energy: { source: 'gas' },
    });
    expect(mergeIntent({ energy: { source: 'gas' } }, { energy: { power: 900 } }, off)).toEqual({
      energy: { power: 900 },
    });
    expect(mergeIntent({ energy: { source: 'mix' } }, { energy: { power: 1800 } }, off)).toEqual({
      energy: { source: 'mix', power: 1800 },
    });
  });

  it('never carries an undefined field', () => {
    const merged = mergeIntent(null, { heating: { on: true, target: undefined } }, off);
    expect(Object.keys(merged.heating!)).toEqual(['on', 'mode']);
  });

  it('sends boost as high unless the setpoint is more than 10 °C above the room', () => {
    // Truma's CP Plus instructions: boost is offered only when the selected
    // room temperature is more than 10 °C above the current one. Seen on the
    // real bus below that: the panel takes the write, reports boost for
    // forty seconds, then drops to eco on its own, and nothing is confirmed.
    const room = (
      roomTemp: number | null,
      heatingTarget: number | null = null,
      heating: 'off' | 'eco' = 'off',
    ) => ctx({ bus: { heating: heating === 'off' ? null : heating, roomTemp, heatingTarget } });
    expect(mergeIntent(null, { heating: { mode: 'boost', target: 23 } }, room(9))).toEqual({
      heating: { on: true, mode: 'boost', target: 23 },
    });
    expect(mergeIntent(null, { heating: { mode: 'boost', target: 20 } }, room(12.1))).toEqual({
      heating: { on: true, mode: 'high', target: 20 },
    });
    // Exactly 10 °C is not more than 10.
    expect(mergeIntent(null, { heating: { mode: 'boost', target: 22 } }, room(12))).toEqual({
      heating: { on: true, mode: 'high', target: 22 },
    });
    // The setpoint the node fills in counts as the target.
    expect(
      mergeIntent(
        null,
        { heating: { mode: 'boost' } },
        ctx({ bus: { roomTemp: 17 }, remembered: { heating: 22 } }),
      ),
    ).toEqual({ heating: { on: true, mode: 'high', target: 22 } });
    // Running at a setpoint the request does not name: the bus's target counts.
    expect(mergeIntent(null, { heating: { mode: 'boost' } }, room(12.1, 20, 'eco'))).toEqual({
      heating: { on: true, mode: 'high' },
    });
    expect(mergeIntent(null, { heating: { mode: 'boost' } }, room(9, 23, 'eco'))).toEqual({
      heating: { on: true, mode: 'boost' },
    });
    // With the room temperature unknown the panel decides.
    expect(mergeIntent(null, { heating: { mode: 'boost', target: 20 } }, room(null))).toEqual({
      heating: { on: true, mode: 'boost', target: 20 },
    });
    // The pending level is re-judged too: a boost pending at 23 asked down to 20.
    const boosting = mergeIntent(null, { heating: { mode: 'boost', target: 23 } }, room(9));
    expect(mergeIntent(boosting, { heating: { target: 18 } }, room(9))).toEqual({
      heating: { on: true, mode: 'high', target: 18 },
    });
  });

  it('judges a boost already running by the same rule when only the setpoint moves, and says so', () => {
    // Boost legitimately running at 25 with the room at 12; the room warms to
    // 15 and the dial goes to 24. The write carries the level either way,
    // and at 9 °C below the panel would not keep boost - so high goes, and
    // the note says why, since the request never mentioned boost.
    const boosting = (roomTemp: number) =>
      ctx({ bus: { heating: 'boost', roomTemp, heatingTarget: 25 } });
    const notes: string[] = [];
    expect(mergeIntent(null, { heating: { target: 24 } }, boosting(15), notes)).toEqual({
      heating: { on: true, mode: 'high', target: 24 },
    });
    expect(notes).toEqual([expect.stringContaining('boost running, high sent')]);
    // Still more than 10 °C below: the running boost is kept, and nothing is said.
    const quiet: string[] = [];
    expect(mergeIntent(null, { heating: { target: 26 } }, boosting(15), quiet)).toEqual({
      heating: { on: true, mode: 'boost', target: 26 },
    });
    expect(quiet).toEqual([]);
    // The request's own boost, and a pending one, are named as such.
    const asked: string[] = [];
    mergeIntent(null, { heating: { mode: 'boost', target: 20 } }, boosting(12.1), asked);
    expect(asked).toEqual([expect.stringContaining('boost asked for, high sent')]);
    const pending: string[] = [];
    const wish = mergeIntent(null, { heating: { mode: 'boost', target: 25 } }, boosting(12));
    mergeIntent(wish, { heating: { target: 20 } }, boosting(12), pending);
    expect(pending).toEqual([expect.stringContaining('boost pending, high sent')]);
  });

  it('leaves hot water boost alone: it is a setpoint, not a fan level', () => {
    const cold = ctx({ bus: { heating: 'eco', roomTemp: 19, heatingTarget: 20 } });
    const notes: string[] = [];
    expect(mergeIntent(null, { water: { mode: 'boost' } }, cold, notes)).toEqual({
      water: { mode: 'boost' },
    });
    expect(
      mergeIntent(null, { heating: { target: 21 }, water: { mode: 'boost' } }, cold, notes),
    ).toEqual({ heating: { on: true, mode: 'eco', target: 21 }, water: { mode: 'boost' } });
    expect(notes).toEqual([]);
  });

  it('boostAllowed is the panel rule', () => {
    expect(boostAllowed(23, 9)).toBe(true);
    expect(boostAllowed(20, 12.1)).toBe(false);
    expect(boostAllowed(22, 12)).toBe(false);
    expect(boostAllowed(null, 12)).toBe(true);
    expect(boostAllowed(22, null)).toBe(true);
    expect(boostAllowed(22, undefined)).toBe(true);
  });
});
