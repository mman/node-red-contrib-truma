import { describe, expect, it } from 'vitest';
import { describeInput, describeIntent, majorChanges, sourceOf } from '../src/journal.js';
import { emptyState, type TrumaState } from '../src/truma/state.js';
import { enumerate, HEATING_MODE, OPERATING_STATUS } from '../src/truma/conversions.js';
import { AC_MODE } from '../src/truma/ac.js';

describe('describeIntent and describeInput', () => {
  it('say a request in the words it was made in', () => {
    expect(describeIntent({ heating: { on: true, mode: 'high', target: 22 } })).toBe(
      'heating on high 22 °C',
    );
    expect(describeIntent({ heating: { target: null }, water: { mode: 'hot' } })).toBe(
      'heating off; water hot',
    );
    expect(describeIntent({ ac: { on: true, mode: 'cool', fan: 'low', target: 22 } })).toBe(
      'AC on cool fan low 22 °C',
    );
    expect(describeIntent({ energy: { source: 'mix', power: 1800 } })).toBe('energy mix 1800 W');
    expect(describeIntent({})).toBe('nothing');
  });

  it('say what the planner gets in the same words', () => {
    expect(describeInput({ heatingMode: 'high', targetTempRoom: 22, targetTempWater: 60 })).toBe(
      'heating high 22 °C; water 60 °C',
    );
    expect(describeInput({ targetTempWater: 'hot' })).toBe('water hot');
    expect(describeInput({ ac: { mode: 'off' }, energy: { source: 'gas' } })).toBe(
      'AC off; energy gas',
    );
  });
});

describe('sourceOf', () => {
  it('names the adapter that tagged the message, or the flow', () => {
    const names = (id: string) => (id === 'v1' ? 'heater mode' : undefined);
    expect(sourceOf({ _trumaVictron: { node: 'v1', seq: 3 } } as never, names)).toBe(
      'victron heater mode',
    );
    expect(sourceOf({ _trumaHomekit: { node: 'h9', seq: 1 } } as never, names)).toBe('homekit h9');
    expect(sourceOf({ payload: {} } as never, names)).toBe('flow');
  });
});

describe('majorChanges', () => {
  const withSettings = (over: Partial<TrumaState['settings']>, ac?: Partial<TrumaState['ac']>) => {
    const s = emptyState();
    return {
      ...s,
      settings: { ...s.settings, ...over },
      ac: { ...s.ac, ...ac },
    } as TrumaState;
  };

  it('says each setting the first time it is seen, then only what changed', () => {
    const first = withSettings({
      heatingMode: enumerate(HEATING_MODE, 1),
      targetTempRoom: 21.5,
      targetTempWater: 60,
      energyMix: { code: 1, label: 'gas', known: true },
      elPowerLevel: 900,
      operatingStatus: enumerate(OPERATING_STATUS, 5),
      currentTempRoom: 20,
    });
    expect(majorChanges(emptyState(), first)).toEqual([
      'heating eco',
      'room target 21.5 °C',
      'water target 60 °C',
      'energy gas',
      'power 900 W',
      'status on',
    ]);
    const second = withSettings({
      ...first.settings,
      heatingMode: enumerate(HEATING_MODE, 10),
      targetTempRoom: 22,
      currentTempRoom: 20.5,
      wallTime: '14:05:00',
    });
    expect(majorChanges(first, second)).toEqual([
      'heating eco → high',
      'room target 21.5 °C → 22 °C',
    ]);
    expect(majorChanges(second, second)).toEqual([]);
  });

  it('says off, boost and none in words, and reports the air conditioner', () => {
    const a = withSettings({ targetTempRoom: 22, targetTempWater: 200, errorCode: 0 });
    const b = withSettings(
      { targetTempRoom: 0, targetTempWater: 0, errorCode: 112 },
      { mode: enumerate(AC_MODE, 5), targetTemp: 24 },
    );
    expect(majorChanges(a, b)).toEqual([
      'room target 22 °C → off',
      'water target boost → off',
      'error code none → 112',
      'AC cool',
      'AC target 24 °C',
    ]);
  });

  it('reads a null target as off once the settings are known, and as nothing before', () => {
    const known = (over: Partial<TrumaState['settings']>) => {
      const s = withSettings(over);
      return { ...s, meta: { ...s.meta, settingsKnown: true } } as TrumaState;
    };
    // The heater switched off: its target goes to null, which is the news.
    expect(majorChanges(known({ targetTempRoom: 22 }), known({ targetTempRoom: null }))).toEqual([
      'room target 22 °C → off',
    ]);
    expect(majorChanges(known({ targetTempRoom: null }), known({ targetTempRoom: 20 }))).toEqual([
      'room target off → 20 °C',
    ]);
    // Before any settings push, null is only not knowing; the first push
    // then says what the targets are - off, here - and nothing is said of
    // the fields it did not carry.
    expect(majorChanges(emptyState(), known({ targetTempRoom: null }))).toEqual([
      'room target off',
      'water target off',
    ]);
    expect(majorChanges(known({ targetTempRoom: null }), known({ targetTempRoom: null }))).toEqual(
      [],
    );
    // The air conditioner's target comes and goes with its mode.
    const cooling = withSettings({}, { mode: enumerate(AC_MODE, 5), targetTemp: 24 });
    const idle = withSettings({}, { mode: enumerate(AC_MODE, 0), targetTemp: null });
    expect(majorChanges(cooling, idle)).toEqual(['AC cool → off', 'AC target 24 °C → off']);
  });

  it('ignores the measurements, the clock, the display and the bookkeeping', () => {
    const a = emptyState();
    const b = {
      ...a,
      settings: {
        ...a.settings,
        currentTempRoom: 19.5,
        currentTempWater: 40,
        wallTime: '09:00:00',
      },
      display: { ...a.display, voltage: 13.4, targetTempRoom: 21 },
      meta: { ...a.meta, commandCounter: 7, seenCids: [0x15] },
    } as TrumaState;
    expect(majorChanges(a, b)).toEqual([]);
  });
});
