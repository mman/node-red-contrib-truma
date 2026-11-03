/**
 * The second capture campaign, 2026-11-02 and 03: the real iNet box back on
 * the bus and driven from the Truma app over Bluetooth, one setting at a time,
 * with the panel and a long idle alongside. What these fixtures settle:
 *
 *  - the read forms 0x35 and 0x37 and the write forms 0x3C and 0x3E, each
 *    cross-checked against the settings buffer pushed beside it;
 *  - the energy selection as the app writes it, two rounds for a change of
 *    source and one for a change of power, with no 0x36 anywhere;
 *  - the AC modes hot and auto by name, and the fan the box writes for auto;
 *  - that the master rests only while the heater is idle;
 *  - what the app, the box and the panel each do about heating and cooling
 *    at once;
 *  - and three things the app cannot do: write the clock, choose a fan in
 *    auto, or ask for boost.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseCapture } from '../src/capture/format.js';
import { replay } from '../src/replay.js';
import { LIN_ID } from '../src/lin/pid.js';
import {
  COMMAND_AC,
  COMMAND_AC_TIMER,
  COMMAND_ENERGY,
  COMMAND_STATUS,
  COMMAND_TIMER,
  decodeFieldsToObject,
  encodeFields,
} from '../src/truma/fields.js';
import { tempFromCode } from '../src/truma/conversions.js';
import { AC_FAN_AUTO } from '../src/truma/command.js';
import { PIPELINED_CAPTURES, fixture, toHex } from './helpers.js';

type Replayed = ReturnType<typeof replay>;
type BufferEvent = Extract<Replayed['trumaEvents'][number], { kind: 'status-buffer' }>;

const load = (name: string) => replay(parseCapture(fixture(name)).events);

const buffers = (result: Replayed, cid?: number, direction?: BufferEvent['direction']) =>
  result.trumaEvents.filter(
    (e): e is BufferEvent =>
      e.kind === 'status-buffer' &&
      (cid === undefined || e.buffer.cid === cid) &&
      (direction === undefined || e.direction === direction),
  );

/** The box's uploads, decoded with the write form they are. */
const uploads = (result: Replayed, cid?: number) =>
  buffers(result, cid, 'from-inetbox').map((e) => ({
    cid: e.buffer.cid,
    counter: e.buffer.commandCounter,
    hex: toHex(e.buffer.payload),
    fields: e.buffer.spec ? decodeFieldsToObject(e.buffer.spec, e.buffer.payload, 'write') : {},
  }));

const last = <T>(xs: T[]): T => {
  if (xs.length === 0) throw new Error('nothing to take the last of');
  return xs[xs.length - 1]!;
};

/** Gaps between consecutive frames on the wire, in ms. */
const gaps = (result: Replayed): number[] => {
  const times = result.linEvents
    .filter((e) => e.kind === 'frame' || e.kind === 'unanswered-header')
    .map((e) => e.tMs);
  return times.slice(1).map((t, i) => t - times[i]!);
};

const REAL = readdirSync(join(__dirname, 'fixtures'))
  .filter((f) => f.startsWith('real-') && f.endsWith('.lin'))
  .sort();

describe('real captures: the read forms 0x35 and 0x37 agree with the settings beside them', () => {
  /**
   * Every value the two read forms repeat must equal what the settings
   * buffer pushed just before or just after says - the CP Plus applies one
   * change at a time and pushes between, so one of the two neighbours is the
   * same moment. Temperatures may drift a tenth or two in between.
   */
  /**
   * Only pushes close in time count. A settings push can be a minute from the
   * buffer beside it, and across that minute the boiler cools by degrees and
   * a setting may have changed; comparing against one that far away tests the
   * drift, not the layout.
   */
  const NEAR_MS = 15_000;
  function neighbours(result: Replayed, at: number) {
    const all = buffers(result, COMMAND_STATUS.cid, 'from-cp-plus').map((e) => ({
      tMs: e.tMs,
      f: decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload, 'read'),
    }));
    const before = [...all].reverse().find((s) => s.tMs <= at);
    const after = all.find((s) => s.tMs >= at);
    return [before, after].filter(
      (s): s is NonNullable<typeof s> => s !== undefined && Math.abs(s.tMs - at) <= NEAR_MS,
    );
  }
  /**
   * Temperatures are allowed 3 °C of drift: a push can be a minute away from
   * the buffer beside it and the boiler cools in between. Wide enough to be
   * robust, far narrower than the error a wrong offset would produce - those
   * read a wattage or a setpoint where a temperature belongs, hundreds of
   * units out.
   */
  const TEMP_TOLERANCE = 20;
  /**
   * Compared only across a stable stretch: the pushes on both sides of the
   * buffer must exist, be close, and agree with each other on the exact
   * fields. Where a setting changed in between there is no single truth for
   * the buffer to match - one side has the old value and the other the new -
   * and insisting on one would test which side of the change it fell on
   * rather than where its bytes live. Returns undefined for "nothing to
   * compare against", so the caller can count what it actually checked.
   */
  const agrees = (
    result: Replayed,
    e: BufferEvent,
    exact: readonly string[],
    temps: readonly string[],
  ): boolean | undefined => {
    const near = neighbours(result, e.tMs);
    if (near.length < 2) return undefined;
    const [before, after] = near;
    if (!exact.every((k) => before!.f[k] === after!.f[k])) return undefined;
    const f = decodeFieldsToObject(e.buffer.spec!, e.buffer.payload, 'read');
    return (
      exact.every((k) => f[k] === before!.f[k]) &&
      temps.every((k) =>
        near.some((s) => Math.abs((f[k] as number) - (s.f[k] as number)) <= TEMP_TOLERANCE),
      )
    );
  };

  it('0x35 carries the energy mix, electric power and boiler temperature of the moment', () => {
    let checked = 0;
    for (const name of REAL) {
      const result = load(name);
      for (const e of buffers(result, COMMAND_AC.cid)) {
        const verdict = agrees(result, e, ['energy_mix', 'el_power_level'], ['current_temp_water']);
        if (verdict === undefined) continue;
        checked += 1;
        expect(verdict, `${name} at ${e.tMs} ms: ${toHex(e.buffer.payload)}`).toBe(true);
      }
    }
    expect(checked).toBeGreaterThan(10);
  });

  it('0x35 carries the air conditioner as frame 0x17 reports it, the auto fan excepted', () => {
    let checked = 0;
    let autos = 0;
    for (const name of REAL) {
      const result = load(name);
      const frames = result.trumaEvents.filter(
        (e): e is Extract<typeof e, { kind: 'ac' }> => e.kind === 'ac' && e.id === LIN_ID.AC_STATUS,
      );
      if (frames.length === 0) continue;
      for (const e of buffers(result, COMMAND_AC.cid)) {
        const f = decodeFieldsToObject(COMMAND_AC, e.buffer.payload, 'read');
        // The push can lag the frames by seconds - one carried vent while the
        // unit had already gone to cool - so the pair must match some frame
        // nearby rather than the one immediately before it.
        const near = frames.filter((a) => Math.abs(a.tMs - e.tMs) <= NEAR_MS);
        if (near.length === 0) continue;
        if (f.ac_fan_speed === AC_FAN_AUTO) {
          // In auto the push echoes what was asked for - "choose a speed" -
          // while the frames report the speed the unit actually picked. So the
          // two disagree by design, and only here. No stable stretch is needed
          // or possible: the unit moves its own fan about, which is the point.
          checked += 1;
          autos += 1;
          expect(
            near.some((a) => a.fields.mode.code === 0x07),
            `${name} auto push at ${e.tMs} with no auto frame near it`,
          ).toBe(true);
          expect(
            near.every((a) => a.fields.fanSpeed.code !== AC_FAN_AUTO),
            `${name} at ${e.tMs}: a frame reported the auto code as a speed`,
          ).toBe(true);
        } else {
          // Only across a stable stretch, as above: where the operator was
          // stepping through the modes, a push seconds behind the frames has
          // no single state to be right about.
          const pairs = new Set(
            near.map((a) => `${a.fields.mode.code}/${a.fields.fanSpeed.code}`),
          );
          if (pairs.size > 1) continue;
          checked += 1;
          expect(
            [...pairs][0],
            `${name} mode/fan at ${e.tMs}: push ${f.ac_mode}/${f.ac_fan_speed}`,
          ).toBe(`${f.ac_mode}/${f.ac_fan_speed}`);
        }
        // The unit's own sensor, which the status frame carries as bytes 0-1.
        // Matched against the closest reading of any frame nearby: the push
        // can be a second or two behind, and the sensor moves a tenth at a
        // time, so the nearest frame alone is needlessly brittle.
        // A degree and a half of slack: the push lags the frames while the
        // unit is working, and this is a reading rather than a code. Still
        // decisive - the fields either side of it are a wattage and a
        // setpoint, which would be tens of degrees out, not one.
        const pushed = tempFromCode(f.ac_current_temp as number)!;
        expect(
          Math.min(...near.map((a) => Math.abs(pushed - a.fields.ambientTemp!))),
          `${name} sensor at ${e.tMs}: push ${pushed}`,
        ).toBeLessThanOrEqual(1.5);
      }
    }
    expect(checked).toBeGreaterThan(50);
    expect(autos).toBeGreaterThan(0);
  });

  it('0x37 carries the energy selection, the water setpoint and both temperatures', () => {
    let checked = 0;
    for (const name of REAL) {
      const result = load(name);
      for (const e of buffers(result, COMMAND_ENERGY.cid)) {
        const verdict = agrees(
          result,
          e,
          ['energy_mix', 'el_power_level', 'target_temp_water'],
          ['current_temp_room', 'current_temp_water'],
        );
        if (verdict === undefined) continue;
        checked += 1;
        expect(verdict, `${name} at ${e.tMs} ms: ${toHex(e.buffer.payload)}`).toBe(true);
      }
    }
    expect(checked).toBeGreaterThan(5);
  });

  it('reports no mirror mismatch and no checksum error on any of them', () => {
    for (const name of REAL) {
      const result = load(name);
      for (const e of [...buffers(result, 0x35), ...buffers(result, 0x37)]) {
        expect(e.buffer.checksumOk, `${name} at ${e.tMs}`).toBe(true);
        expect(e.buffer.spec, `${name}: cid 0x${e.buffer.cid.toString(16)} has a layout`).toBeDefined();
      }
    }
  });
});

describe('real captures: the energy selection as the app writes it', () => {
  const chain = [
    ['real-energy-gas-to-el900.lin', 0b10, 900],
    ['real-energy-el900-to-el1800.lin', 0b10, 1800],
    ['real-energy-el1800-to-mix1800.lin', 0b11, 1800],
    ['real-energy-mix1800-to-mix900.lin', 0b11, 900],
    ['real-energy-mix900-to-gas.lin', 0b01, 0],
  ] as const;

  for (const [name, mix, power] of chain) {
    it(`${name}: the CP Plus ends up reporting mix ${mix} at ${power} W`, () => {
      const result = load(name);
      const f = decodeFieldsToObject(
        COMMAND_STATUS,
        last(buffers(result, COMMAND_STATUS.cid, 'from-cp-plus')).buffer.payload,
      );
      expect(f.energy_mix).toBe(mix);
      expect(f.el_power_level).toBe(power);
      expect(result.state.settings.elPowerLevel).toBe(power);
      expect(result.stats.checksumBad).toBe(0);
    });
  }

  it('uploads the settings buffer and then the AC buffer, and never the energy buffer', () => {
    // One session earlier the same app sent 0x36 first for every heating
    // change; this one sent none at all, for any change. The sequence is the
    // box's choice, not the CP Plus's demand.
    for (const [name] of chain) {
      const cids = uploads(load(name)).map((u) => u.cid);
      expect(cids, name).not.toContain(COMMAND_ENERGY.cidWrite);
      if (cids.length > 0) expect(cids, name).toContain(COMMAND_AC.cidWrite);
    }
    expect(uploads(load('real-energy-el1800-to-mix1800.lin')).map((u) => u.cid)).toEqual([
      0x32, 0x34,
    ]);
  });

  it('carries the new mix and power in every buffer of the last round', () => {
    for (const [name, mix, power] of chain) {
      const ups = uploads(load(name));
      if (ups.length === 0) continue;
      const settings = last(ups.filter((u) => u.cid === COMMAND_STATUS.cidWrite));
      const ac = last(ups.filter((u) => u.cid === COMMAND_AC.cidWrite));
      expect(settings.fields.energy_mix, name).toBe(mix);
      expect(settings.fields.el_power_level, name).toBe(power);
      expect(ac.fields.energy_mix, name).toBe(mix);
      expect(ac.fields.el_power_level, name).toBe(power);
    }
  });

  it('changes the source and the power as two rounds, the source first', () => {
    // gas -> electricity 900: the first round carries the new source at 0 W,
    // the second the power. mix 900 -> gas: the source first, still at 900 W,
    // then the power to zero.
    const toElectric = uploads(load('real-energy-gas-to-el900.lin')).filter(
      (u) => u.cid === COMMAND_STATUS.cidWrite,
    );
    expect(toElectric.map((u) => [u.fields.energy_mix, u.fields.el_power_level])).toEqual([
      [0b01, 0],
      [0b10, 0],
      [0b10, 900],
    ]);
    const toGas = uploads(load('real-energy-mix900-to-gas.lin')).filter(
      (u) => u.cid === COMMAND_STATUS.cidWrite,
    );
    expect(toGas.map((u) => [u.fields.energy_mix, u.fields.el_power_level])).toEqual([
      [0b11, 900],
      [0b01, 900],
      [0b01, 0],
    ]);
  });

  it('steps the command counter irregularly, and the CP Plus echoes each value', () => {
    const result = load('real-energy-mix900-to-gas.lin');
    const sent = uploads(result).map((u) => u.counter);
    expect(sent).toEqual([42, 44, 45, 52, 54]);
    const echoed = buffers(result, 0x0d, 'from-cp-plus').map((e) => e.buffer.commandCounter);
    for (const c of sent) expect(echoed).toContain(c);
  });
});

describe('real captures: the heating timer written from the app', () => {
  const timerUploads = (name: string) => uploads(load(name), COMMAND_TIMER.cidWrite);
  const schedule = (f: Record<string, unknown>) =>
    `${f.timer_active}@${f.timer_start_hours}:${f.timer_start_minutes}-${f.timer_stop_hours}:${f.timer_stop_minutes}`;

  it('uploads the 18-byte write form, built up field by field as the app sends it', () => {
    const ups = timerUploads('real-timer-heating-set.lin');
    expect(ups.map((u) => u.hex)).toEqual([
      '00 00 00 00 00 00 00 00 00 00 01 01 01 00 00 00 00 00',
      '00 00 00 00 00 00 00 00 00 00 01 01 01 17 05 2f 15 00',
      '00 00 01 00 00 00 00 00 00 00 01 01 01 17 05 2f 15 00',
      '68 0b 01 00 00 00 00 00 00 00 01 01 01 17 05 2f 15 00',
      '68 0b 01 00 00 00 00 00 00 00 01 01 01 17 05 2f 15 00',
    ]);
    const f = last(ups).fields;
    expect(schedule(f)).toBe('1@5:23-21:47');
    expect(tempFromCode(f.timer_target_temp_room as number)).toBe(19);
    expect(f.timer_heating_mode).toBe(1);
    expect(f.timer_energy_mix).toBe(1);
  });

  it('moves only the stop time when only the stop time was changed', () => {
    const [before, ...rest] = timerUploads('real-timer-heating-stop-only.lin');
    expect(schedule(before!.fields)).toBe('1@5:23-21:47');
    for (const u of rest) expect(schedule(u.fields)).toBe('1@5:23-20:0');
    expect(last(rest).hex.slice(0, 35)).toBe(before!.hex.slice(0, 35));
  });

  it('moves only the room target when only the room target was changed', () => {
    const ups = timerUploads('real-timer-heating-temp-only.lin');
    expect(tempFromCode(ups[0]!.fields.timer_target_temp_room as number)).toBe(19);
    expect(tempFromCode(last(ups).fields.timer_target_temp_room as number)).toBe(23);
    expect(last(ups).hex.slice(6)).toBe(ups[0]!.hex.slice(6));
  });

  it('zeroes the schedule and then the settings when the timer is switched off', () => {
    const ups = timerUploads('real-timer-heating-off.lin');
    expect(schedule(ups[0]!.fields)).toBe('1@5:23-20:0');
    expect(last(ups).hex).toBe('00 00 00 00 00 00 00 00 00 00 01 01 01 00 00 00 00 00');
    // The app zeroes everything but the flag and the energy mix, and the
    // heating itself goes off: the panel reported target off afterwards.
    expect(last(ups).fields.timer_active).toBe(1);
    expect(load('real-timer-heating-off.lin').state.settings.targetTempRoom).toBeNull();
  });

  it('is pushed back by the CP Plus in the 24-byte read form, lagging the write', () => {
    const result = load('real-timer-heating-set.lin');
    const pushed = buffers(result, COMMAND_TIMER.cid, 'from-cp-plus');
    expect(pushed.length).toBeGreaterThan(0);
    for (const e of pushed) expect(e.buffer.length).toBe(COMMAND_TIMER.readLen);
    // The one push in this capture still carries the timer as it was before
    // the app touched it - active, but with no schedule and no room target -
    // so a consumer reading the timer back needs the next push, not this one.
    const f = decodeFieldsToObject(COMMAND_TIMER, pushed[0]!.buffer.payload, 'read');
    expect(f.timer_active).toBe(1);
    expect(f.timer_start_hours).toBe(0);
    expect(f.timer_target_temp_room).toBe(0);
    expect(result.state.settings.timerStart).toBe('00:00');
    expect(result.state.settings.timerActive).toBe(1);
  });

  it('encodes back to the exact bytes the box uploaded', () => {
    for (const name of [
      'real-timer-heating-set.lin',
      'real-timer-heating-stop-only.lin',
      'real-timer-heating-off.lin',
    ]) {
      for (const u of timerUploads(name)) {
        const values = Object.fromEntries(
          Object.entries(u.fields).filter(([, v]) => typeof v === 'number'),
        ) as Record<string, number>;
        expect(toHex(encodeFields(COMMAND_TIMER, values)), `${name} counter ${u.counter}`).toBe(
          u.hex,
        );
      }
    }
  });
});

describe('real captures: the air-conditioning timer written from the app', () => {
  it('uploads the 18-byte write form with the schedule at 0x0C', () => {
    const ups = uploads(load('real-timer-ac-set.lin'), COMMAND_AC_TIMER.cidWrite);
    expect(ups.length).toBeGreaterThanOrEqual(3);
    for (const u of ups) expect(u.hex).toBe('05 00 72 01 86 0b 00 00 00 00 00 00 01 11 04 27 14 00');
    const f = last(ups).fields;
    expect(f.ac_timer_mode).toBe(0x05);
    expect(f.ac_timer_fan_speed).toBe(0x72);
    expect(tempFromCode(f.ac_timer_target_temp as number)).toBe(22);
    expect(f.ac_timer_active).toBe(1);
    expect([f.ac_timer_start_hours, f.ac_timer_start_minutes]).toEqual([4, 17]);
    expect([f.ac_timer_stop_hours, f.ac_timer_stop_minutes]).toEqual([20, 39]);
  });

  it('is pushed back in the 22-byte read form, first off with the old schedule, then on', () => {
    const result = load('real-timer-ac-set.lin');
    const states = buffers(result, COMMAND_AC_TIMER.cid, 'from-cp-plus').map((e) => {
      const f = decodeFieldsToObject(COMMAND_AC_TIMER, e.buffer.payload, 'read');
      return `${f.ac_timer_active}@${f.ac_timer_start_hours}:${f.ac_timer_start_minutes}`;
    });
    expect(states).toEqual(['0@4:17', '1@4:17']);
    expect(result.state.settings.acTimerStart).toBe('04:17');
    expect(result.state.settings.acTimerStop).toBe('20:39');
    expect(result.state.settings.acTimerActive).toBe(1);
    expect(result.state.settings.acTimerMode).toMatchObject({ label: 'cool' });
  });

  it('encodes back to the exact bytes the box uploaded', () => {
    for (const u of uploads(load('real-timer-ac-set.lin'), COMMAND_AC_TIMER.cidWrite)) {
      const values = Object.fromEntries(
        Object.entries(u.fields).filter(([, v]) => typeof v === 'number'),
      ) as Record<string, number>;
      expect(toHex(encodeFields(COMMAND_AC_TIMER, values))).toBe(u.hex);
    }
  });

  it('is switched off by the box uploading the heating timer, not the AC one', () => {
    const cids = uploads(load('real-timer-ac-off.lin')).map((u) => u.cid);
    expect(cids.length).toBeGreaterThan(0);
    expect(new Set(cids)).toEqual(new Set([COMMAND_TIMER.cidWrite]));
  });
});

describe('real captures: AC hot and auto, set by name from the app', () => {
  it('uploads mode 0x06 for hot, stepping as the app’s controls were touched', () => {
    const ups = uploads(load('real-ac-hot-from-app.lin'), COMMAND_AC.cidWrite);
    expect(ups.map((u) => u.hex)).toEqual([
      '04 00 71 01 00 00 00 00 00 00 00 00',
      '06 00 71 01 00 00 00 00 00 00 00 00',
      '06 00 71 01 86 0b 00 00 00 00 00 00',
      '06 00 71 01 9a 0b 00 00 00 00 00 00',
    ]);
    const f = last(ups).fields;
    expect(f.ac_mode).toBe(0x06);
    expect(tempFromCode(f.ac_target_temp as number)).toBe(24);
    expect(load('real-ac-hot-from-app.lin').state.ac.mode).toMatchObject({ label: 'hot' });
  });

  it('uploads mode 0x07 for auto with the fan as "choose", and the unit picks its own', () => {
    const result = load('real-ac-auto-from-app.lin');
    const ups = uploads(result, COMMAND_AC.cidWrite);
    expect(ups.map((u) => u.hex)).toEqual([
      '07 00 77 01 9a 0b 00 00 00 00 00 00',
      '07 00 77 01 86 0b 00 00 00 00 00 00',
    ]);
    for (const u of ups) expect(u.fields.ac_fan_speed).toBe(AC_FAN_AUTO);
    // Frame 0x17 never shows 0x77: it reports the speed the unit picked.
    const fans = new Set(
      result.trumaEvents
        .filter((e) => e.kind === 'ac' && e.id === LIN_ID.AC_STATUS)
        .map((e) => (e.kind === 'ac' ? e.fields.fanSpeed.code : -1)),
    );
    expect(fans.has(AC_FAN_AUTO)).toBe(false);
    expect(fans.has(0x72)).toBe(true);
    expect(result.state.ac.mode).toMatchObject({ label: 'auto' });
  });

  it('uploads one 0x34 per step, where the first session’s box sent two', () => {
    // Another sequence the CP Plus accepted; see planUploads.
    const ups = uploads(load('real-ac-cool-long-idle.lin'), COMMAND_AC.cidWrite);
    expect(ups.map((u) => u.fields.ac_mode)).toEqual([0x04, 0x05, 0x05]);
    expect(new Set(ups.map((u) => u.counter)).size).toBe(ups.length);
  });
});

describe('real captures: the master rests only while the heater is idle', () => {
  // Neither capture contains a settings buffer at all - ten minutes of an
  // untouched bus, and the CP Plus pushes those only on a change or to a box
  // that asks - so the heater's state here is read from the display frames,
  // which are broadcast every cycle.
  it('pauses ten seconds and more, repeatedly, with the heating off', () => {
    const result = load('real-idle-box-heater-off.lin');
    expect(result.state.display.cpPlusDisplayStatus).toMatchObject({ code: 0x20 });
    expect(result.state.display.targetTempRoom).toBeNull();
    const pauses = gaps(result).filter((ms) => ms > 8000);
    expect(pauses.length).toBeGreaterThanOrEqual(15);
    expect(Math.max(...pauses)).toBeLessThan(13000);
  });

  it('never pauses with the burner running', () => {
    const result = load('real-idle-box-heater-on.lin');
    expect(result.state.display.cpPlusDisplayStatus).toMatchObject({ label: 'heating on' });
    expect(result.state.display.targetTempRoom).toBe(19);
    const g = gaps(result);
    expect(g.length).toBeGreaterThan(2000);
    expect(Math.max(...g)).toBeLessThan(1000);
  });

  it('is the same bus either way, so the pause is the heater’s doing', () => {
    // Same installation, same box, twenty minutes apart: only the burner
    // differs, which is what makes this a cause rather than a correlation.
    for (const name of ['real-idle-box-heater-off.lin', 'real-idle-box-heater-on.lin']) {
      const result = load(name);
      expect(result.state.meta.inetboxPresent, name).toBe(true);
      // The heating capture carries one genuine single-bit error in 5,750
      // frames - the second ever recorded on this bus - which the framer
      // reports and carries straight on from.
      expect(result.stats.checksumBad, name).toBeLessThanOrEqual(1);
    }
    expect(load('real-idle-box-heater-off.lin').stats.checksumBad).toBe(0);
    expect(load('real-idle-box-heater-on.lin').stats.checksumBad).toBe(1);
  });
});

/**
 * Two master schedules, and why one of them is a blocker.
 *
 * Every capture up to 2026-11 showed the answer slot immediately after its
 * request: `… 3C 3D 17 3C 3D 18 3C 3D …`. The two 2026-11 idles show the
 * master **pipelining** instead - the 0x3D after a request carries the
 * *previous* request's answer, so each slave replies one slot later - and two
 * further captures caught it switching from the pipelined schedule to the
 * tight one mid-recording, once each and never back.
 *
 * What triggers the switch is **not known**. The two captures that contain no
 * status buffer at all pipeline from end to end, and every capture carrying a
 * push or an upload is tight, which looks like an explanation until the two
 * transitions are timed: one falls sixteen seconds before that capture's first
 * buffer and the other nine seconds after it. So "the bus wakes for business"
 * is the shape of it at best, and nothing here pins the cause.
 *
 * That makes it a blocker rather than a curiosity. Our responder answers the
 * next 0x3D, so on a pipelined bus it would transmit in another slave's slot -
 * a collision - and since the trigger is unknown, nothing lets us assume the
 * bus is tight at the moment active mode arms. Every write this code has made
 * happened to meet the tight schedule; none of them proves the next one will.
 */
describe('real captures: the master sometimes pipelines its transport slots', () => {
  /** Each answer to the broadcast poll for our identifier: how many 0x3D slots it waited, and when. */
  const answers = (name: string): { slots: number; tMs: number }[] => {
    const result = load(name);
    const out: { slots: number; tMs: number }[] = [];
    let waiting = false;
    let slots = 0;
    for (const e of result.linEvents) {
      if (e.kind !== 'frame') continue;
      if (e.id === LIN_ID.TP_MASTER_TO_SLAVE) {
        if (toHex(e.data) === '7f 06 b2 00 17 46 00 1f') {
          waiting = true;
          slots = 0;
        }
        continue;
      }
      if (e.id !== LIN_ID.TP_SLAVE_TO_MASTER || !waiting) continue;
      slots += 1;
      if (toHex(e.data).startsWith('03 06 f2 17 46 00 1f')) {
        out.push({ slots, tMs: e.tMs });
        waiting = false;
      }
    }
    return out;
  };
  const commonest = (xs: number[]) =>
    [...xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<number, number>())].sort(
      (a, b) => b[1] - a[1],
    )[0]![0];
  /** When the first status buffer of a capture was exchanged, in either direction. */
  const firstBufferTMs = (name: string): number | undefined => buffers(load(name))[0]?.tMs;

  const BUFFER_FREE = ['real-idle-box-heater-off.lin', 'real-idle-box-heater-on.lin'];
  const SWITCHED = ['real-energy-el900-to-el1800.lin', 'real-app-high-at-17.lin'];

  it('is the same four captures the tests that assume the tight schedule set aside', () => {
    expect([...PIPELINED_CAPTURES].sort()).toEqual([...BUFFER_FREE, ...SWITCHED].sort());
  });

  it('pipelines throughout the two captures that exchange no status buffer at all', () => {
    for (const name of BUFFER_FREE) {
      expect(buffers(load(name)), name).toEqual([]);
      const a = answers(name);
      expect(a.length, name).toBeGreaterThan(50);
      expect(commonest(a.map((x) => x.slots)), name).toBe(2);
      // Most are exactly two; the strays are answers that span a pause, where
      // other slaves' slots pile up in between.
      expect(a.filter((x) => x.slots === 2).length / a.length, name).toBeGreaterThan(0.9);
    }
  });

  it('runs the tight schedule in every capture that carries a buffer', () => {
    let checked = 0;
    for (const name of REAL) {
      if (BUFFER_FREE.includes(name) || SWITCHED.includes(name)) continue;
      const a = answers(name);
      if (a.length < 5) continue;
      checked += 1;
      expect(commonest(a.map((x) => x.slots)), name).toBe(1);
    }
    expect(checked).toBeGreaterThan(30);
  });

  it('switches the one way only, pipelined first and tight thereafter', () => {
    for (const name of SWITCHED) {
      // Answers that waited more than two slots span a pause or the capture's
      // own start, and say nothing about the schedule.
      const slots = answers(name)
        .filter((x) => x.slots <= 2)
        .map((x) => x.slots);
      const firstTight = slots.indexOf(1);
      expect(firstTight, `${name} has a pipelined stretch`).toBeGreaterThan(0);
      expect(slots.slice(0, firstTight), name).toEqual(new Array(firstTight).fill(2));
      // And never back: one transition per capture, in one direction.
      expect(slots.slice(firstTight), `${name} stays tight`).toEqual(
        new Array(slots.length - firstTight).fill(1),
      );
    }
  });

  it('is not explained by the first status buffer, in either direction', () => {
    // Recorded rather than asserted away: if the trigger is ever found, this
    // is the test that should stop making sense.
    const offsets = SWITCHED.map((name) => {
      const first = firstBufferTMs(name);
      expect(first, name).toBeDefined();
      const transition = answers(name)
        .filter((x) => x.slots <= 2)
        .find((x) => x.slots === 1)!.tMs;
      return transition - first!;
    });
    expect(offsets.some((d) => d < -10_000)).toBe(true);
    expect(offsets.some((d) => d > 5_000)).toBe(true);
  });
});

describe('real captures: heating and cooling at once, from the app and from the panel', () => {
  it('the app switches the AC off itself before switching the heating on', () => {
    const result = load('real-app-heating-over-ac.lin');
    const ups = uploads(result);
    expect(ups.map((u) => u.cid)).toEqual([0x32, 0x32, 0x34, 0x34]);
    expect(ups[1]!.fields.heating_mode).toBe(1);
    expect(tempFromCode(ups[1]!.fields.target_temp_room as number)).toBe(22);
    expect(ups[2]!.fields.ac_mode).toBe(0);
    expect(ups[2]!.fields.ac_fan_speed).toBe(0x70);
    expect(result.state.ac.mode).toMatchObject({ label: 'off' });
    expect(result.state.settings.heatingMode).toMatchObject({ label: 'eco' });
  });

  it('the CP Plus drops the heating when the panel puts the AC into cool', () => {
    const result = load('real-panel-ac-over-heating.lin');
    expect(uploads(result)).toEqual([]);
    const heating = buffers(result, COMMAND_STATUS.cid, 'from-cp-plus').map(
      (e) => decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload).heating_mode,
    );
    expect(heating[0]).toBe(1);
    expect(last(heating)).toBe(0);
    expect(result.state.ac.mode).toMatchObject({ label: 'cool' });
  });

  it('yet held the heating and AC auto together in the first session', () => {
    // Which is why the exclusivity here is a policy: the panel enforces it
    // for cool and hot, and not for auto.
    const result = load('real-ac-modes.lin');
    let both = 0;
    let acMode = 0;
    let heating = 0;
    for (const e of result.trumaEvents) {
      if (e.kind === 'ac' && e.id === LIN_ID.AC_STATUS) acMode = e.fields.mode.code;
      if (e.kind === 'status-buffer' && e.direction === 'from-cp-plus' && e.buffer.cid === 0x33) {
        heating = decodeFieldsToObject(COMMAND_STATUS, e.buffer.payload).heating_mode as number;
        if (heating !== 0 && acMode === 0x07) both += 1;
      }
    }
    expect(both).toBeGreaterThan(0);
  });
});

describe('real captures: what the app cannot do', () => {
  it('writes nothing to the bus when it reconnects, the clock included', () => {
    const result = load('real-app-reconnect-silent.lin');
    expect(uploads(result)).toEqual([]);
    const flags = new Set(
      result.trumaEvents.map((e) => (e.kind === 'data-pending' ? e.flag : -1)),
    );
    expect(flags.has(0xff)).toBe(false);
    expect(flags.has(0xfe)).toBe(true);
    expect(buffers(result, 0x15).length).toBeGreaterThan(0);
  });

  it('has never produced a clock write in any capture', () => {
    for (const name of REAL) {
      expect(buffers(load(name), 0x14), name).toEqual([]);
    }
  });

  it('offers eco and high but not boost, and high at 17 °C is accepted', () => {
    const result = load('real-app-high-at-17.lin');
    const ups = uploads(result, COMMAND_STATUS.cidWrite);
    expect(ups.map((u) => u.hex)).toEqual(['54 0b 0a 00 00 00 00 00 00 00 01 01']);
    expect(result.state.settings.heatingMode).toMatchObject({ label: 'high' });
    expect(result.state.settings.targetTempRoom).toBe(17);
  });

  it('switches the heating off as two settings uploads and nothing else', () => {
    const ups = uploads(load('real-app-heating-off.lin'));
    expect(ups.map((u) => u.hex)).toEqual([
      '90 0b 00 00 00 00 00 00 00 00 01 01',
      '00 00 00 00 00 00 00 00 00 00 01 01',
    ]);
  });
});
