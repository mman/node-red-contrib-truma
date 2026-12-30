import { describe, expect, it } from 'vitest';
import { parseCapture } from '../src/capture/format.js';
import { replay } from '../src/replay.js';
import { LIN_ID } from '../src/lin/pid.js';
import {
  AC_FAN_AUTO,
  CLOCK_CONFIRM_TOLERANCE_MS,
  DEFAULT_TARGET_TEMP_ROOM,
  SEED_MAX_AGE_MS,
  clockMatches,
  clockUpload,
  describeValues,
  planUploads,
  seedCorroborated,
  seedValues,
  uploadBuffer,
  validateCommand,
  type TrumaCommandInput,
  type WriteSeed,
} from '../src/truma/command.js';
import { uploadFrames } from '../src/truma/slave-duties.js';
import { COMMAND_AC, COMMAND_ENERGY, COMMAND_STATUS, COMMAND_TIME } from '../src/truma/fields.js';
import { TRUMA_NAD } from '../src/truma/decoder.js';
import { fixture, hex, toHex } from './helpers.js';
import { timePayload } from './session.js';

/**
 * The seed a real command was merged into, and what the real box uploaded,
 * read out of a fixture: the last 0x33 the CP Plus pushed before the first
 * upload, the last frame 0x17 before it, and every upload after.
 */
function realCommand(name: string) {
  const result = replay(parseCapture(fixture(name)).events);
  let seed: WriteSeed | undefined;
  let acFrame:
    { mode: number; fanSpeed: number; targetTemp: number | null; tMs: number } | undefined;
  const uploads: { cid: number; counter: number; payload: string; tMs: number }[] = [];
  for (const e of result.trumaEvents) {
    const beforeFirstUpload = uploads.length === 0;
    if (e.kind === 'status-buffer' && e.direction === 'from-cp-plus' && e.buffer.cid === 0x33) {
      if (beforeFirstUpload) seed = { status: e.buffer.payload, statusTMs: e.tMs };
    }
    if (e.kind === 'ac' && e.id === LIN_ID.AC_STATUS && beforeFirstUpload) {
      acFrame = {
        mode: e.fields.mode.code,
        fanSpeed: e.fields.fanSpeed.code,
        targetTemp: e.fields.targetTemp,
        tMs: e.tMs,
      };
    }
    if (e.kind === 'status-buffer' && e.direction === 'from-inetbox') {
      uploads.push({
        cid: e.buffer.cid,
        counter: e.buffer.commandCounter,
        payload: toHex(e.buffer.payload),
        tMs: e.tMs,
      });
    }
  }
  if (seed && acFrame) {
    seed.ac = { mode: acFrame.mode, fanSpeed: acFrame.fanSpeed, targetTemp: acFrame.targetTemp };
    seed.acTMs = acFrame.tMs;
  }
  return { result, seed, uploads };
}

function plan(input: TrumaCommandInput, seed: WriteSeed | undefined, tMs?: number) {
  const checked = validateCommand(input, seed, { tMs });
  if (!checked.ok) throw new Error(checked.errors.join('; '));
  return planUploads(checked.command).map((u) => ({ cid: u.cid, payload: toHex(u.payload) }));
}

describe('a clock write', () => {
  const sent = { hours: 9, minutes: 7, seconds: 5 };

  it('is the last clock push with the time of day replaced, under cid 0x14', () => {
    const seed = timePayload(14, 5, 30);
    const u = clockUpload(seed, sent);
    expect(u.cid).toBe(COMMAND_TIME.cidWrite);
    expect(u.payload).toHaveLength(COMMAND_TIME.writeLen);
    expect(toHex(u.payload)).toBe(`09 07 05 ${toHex(seed.subarray(3))}`);
    // A copy: the seed still reads what the panel pushed.
    expect(toHex(seed.subarray(0, 3))).toBe('0e 05 1e');
    // And it frames like every other upload.
    expect(uploadFrames(uploadBuffer(u, 1))).toHaveLength(7);
  });

  it('is confirmed by a push reading the time sent plus the time since, to ten seconds', () => {
    expect(CLOCK_CONFIRM_TOLERANCE_MS).toBe(10_000);
    // Straight after the upload the panel reads what was sent.
    expect(clockMatches(sent, timePayload(9, 7, 5), 0)).toBe(true);
    expect(clockMatches(sent, timePayload(9, 7, 15), 0)).toBe(true);
    expect(clockMatches(sent, timePayload(9, 7, 16), 0)).toBe(false);
    // Forty seconds on, the panel's clock has run forty seconds.
    expect(clockMatches(sent, timePayload(9, 7, 45), 40_000)).toBe(true);
    expect(clockMatches(sent, timePayload(9, 7, 5), 40_000)).toBe(false);
    // A panel that kept its own, fast, clock is caught even when it is close.
    expect(clockMatches(sent, timePayload(9, 7, 50), 30_000)).toBe(false);
    expect(clockMatches(sent, timePayload(9, 6, 55), 0)).toBe(true);
    expect(clockMatches(sent, timePayload(9, 6, 54), 0)).toBe(false);
    expect(clockMatches(sent, timePayload(14, 5, 30), 0)).toBe(false);
    // Across midnight in either direction.
    expect(
      clockMatches({ hours: 23, minutes: 59, seconds: 55 }, timePayload(0, 0, 5), 10_000),
    ).toBe(true);
    expect(clockMatches({ hours: 0, minutes: 0, seconds: 2 }, timePayload(23, 59, 58), 0)).toBe(
      true,
    );
    expect(clockMatches(sent, new Uint8Array(2), 0)).toBe(false);
  });
});

describe('a heating command reproduces the real box’s uploads byte for byte', () => {
  it('eco, 19 °C, water 40 - the first SMS command', () => {
    // Seeded from the 0x33 the CP Plus pushed 16 s before the command, with
    // the AC as frame 0x17 showed it (off, fan low, 23 °C still displayed).
    const { seed, uploads } = realCommand('real-sms-upload-eco-40.lin');
    expect(seed).toBeDefined();
    expect(uploads.map((u) => u.cid)).toEqual([0x36, 0x32, 0x32, 0x34]);
    const ours = plan({ targetTempRoom: 19, heatingMode: 'eco', targetTempWater: 40 }, seed);
    expect(ours).toEqual(uploads.map((u) => ({ cid: u.cid, payload: u.payload })));
  });

  it('high, water 60 - the second, which changed only mode and water', () => {
    const { seed, uploads } = realCommand('real-sms-upload-high-60.lin');
    const ours = plan({ heatingMode: 'high', targetTempWater: 'hot' }, seed);
    expect(ours).toEqual(uploads.map((u) => ({ cid: u.cid, payload: u.payload })));
  });

  it('everything off - the third', () => {
    const { seed, uploads } = realCommand('real-sms-upload-off.lin');
    const ours = plan({ heatingMode: 'off', targetTempWater: 'off' }, seed);
    expect(ours).toEqual(uploads.map((u) => ({ cid: u.cid, payload: u.payload })));
  });

  it('becomes the exact seven frames the real box put on the wire', () => {
    // Through encodeStatusBuffer and the segmenter, with the real counter.
    const { result, seed, uploads } = realCommand('real-sms-upload-eco-40.lin');
    const planned = planUploads(
      (
        validateCommand({ targetTempRoom: 19, heatingMode: 'eco', targetTempWater: 40 }, seed) as {
          ok: true;
          command: Parameters<typeof planUploads>[0];
        }
      ).command,
    );
    // Group the real 0x3D frames from NAD 3 into uploads at each first frame.
    const real: string[][] = [];
    for (const e of result.linEvents) {
      if (e.kind !== 'frame' || e.id !== LIN_ID.TP_SLAVE_TO_MASTER || e.data[0] !== TRUMA_NAD)
        continue;
      const pci = e.data[1]! & 0xf0;
      if (pci === 0x10) real.push([]);
      else if (pci !== 0x20) continue;
      if (real.length) real[real.length - 1]!.push(toHex(e.data));
    }
    expect(real).toHaveLength(4);
    planned.forEach((upload, i) => {
      const frames = uploadFrames(uploadBuffer(upload, uploads[i]!.counter)).map(toHex);
      expect(frames, `upload ${i}`).toEqual(real[i]);
    });
  });
});

describe('an air-conditioning command reproduces the real box’s uploads', () => {
  /** The AC fixtures start mid-stream; the settings they were merged into had water, mix and power as their last 0x33 shows. */
  function acSeed(
    name: string,
    ac: WriteSeed['ac'],
  ): { seed: WriteSeed; uploads: ReturnType<typeof realCommand>['uploads'] } {
    const { result, uploads } = realCommand(name);
    const last = [...result.trumaEvents]
      .reverse()
      .find(
        (e) =>
          e.kind === 'status-buffer' && e.direction === 'from-cp-plus' && e.buffer.cid === 0x33,
      );
    if (!last || last.kind !== 'status-buffer') throw new Error('no 0x33 in fixture');
    return { seed: { status: last.buffer.payload, statusTMs: 0, ac, acTMs: 0 }, uploads };
  }

  it('cool at 22 °C through low, mid, high and night, then off, each as two 0x34s', () => {
    const { seed, uploads } = acSeed('real-ac-cool-speeds.lin', {
      mode: 4,
      fanSpeed: 0x73,
      targetTemp: 22,
    });
    expect(uploads.map((u) => u.cid)).toEqual(new Array(10).fill(0x34));
    const steps: TrumaCommandInput[] = [
      { ac: { mode: 'cool', fanSpeed: 'low', targetTemp: 22 } },
      { ac: { fanSpeed: 'mid' } },
      { ac: { fanSpeed: 'high' } },
      { ac: { fanSpeed: 'night' } },
      { ac: { mode: 'off' } },
    ];
    let current = seed;
    steps.forEach((step, i) => {
      const ours = plan(step, current);
      expect(ours, `step ${i}`).toEqual([
        { cid: 0x34, payload: uploads[2 * i]!.payload },
        { cid: 0x34, payload: uploads[2 * i + 1]!.payload },
      ]);
      // The next step is merged into what this one set.
      const checked = validateCommand(step, current);
      if (!checked.ok) throw new Error(checked.errors.join());
      current = {
        ...current,
        ac: {
          mode: checked.command.values.ac_mode,
          fanSpeed: checked.command.values.ac_fan_speed,
          targetTemp: 22,
        },
      };
    });
  });

  it('vent at low, mid and high writes no setpoint even while 22 °C is displayed', () => {
    const { seed, uploads } = acSeed('real-ac-vent-speeds.lin', {
      mode: 0,
      fanSpeed: 0x71,
      targetTemp: 22,
    });
    expect(plan({ ac: { mode: 'vent', fanSpeed: 'low' } }, seed)[0]!.payload).toBe(
      uploads[0]!.payload,
    );
    const venting: WriteSeed = { ...seed, ac: { mode: 4, fanSpeed: 0x71, targetTemp: 22 } };
    expect(plan({ ac: { fanSpeed: 'mid' } }, venting)[0]!.payload).toBe(uploads[2]!.payload);
    expect(plan({ ac: { fanSpeed: 'high' } }, venting)[0]!.payload).toBe(uploads[4]!.payload);
  });
});

describe('validateCommand', () => {
  const seed: WriteSeed = {
    // Heating off, water off, gas, 900 W, room 21 °C measured: a plain idle panel.
    status: hex('00 00 00 00 00 00 00 00 00 00 01 01 08 0c 0b 0b 02 00 00 00'),
    statusTMs: 1000,
    ac: { mode: 0, fanSpeed: 0x71, targetTemp: null },
    acTMs: 1000,
  };
  const ok = (input: TrumaCommandInput, s: WriteSeed | undefined = seed, tMs?: number) => {
    const r = validateCommand(input, s, { tMs });
    if (!r.ok) throw new Error(r.errors.join('; '));
    return describeValues(r.command.values);
  };
  const NO_SEED = Symbol('no seed');
  const errorsOf = (
    input: TrumaCommandInput,
    s: WriteSeed | typeof NO_SEED = seed,
    tMs?: number,
  ) => {
    const r = validateCommand(input, s === NO_SEED ? undefined : s, { tMs });
    return r.ok ? [] : r.errors;
  };

  it('gives a cool, hot or auto switch-on from off the default setpoint, never 0 °C', () => {
    // The seed's AC is off, so it carries no setpoint to keep.
    expect(ok({ ac: { mode: 'cool' } })).toMatchObject({ acMode: 'cool', acTargetTemp: 25 });
    expect(ok({ ac: { mode: 'auto' } })).toMatchObject({ acMode: 'auto', acTargetTemp: 25 });
    expect(ok({ ac: { mode: 'hot', targetTemp: 21 } })).toMatchObject({ acTargetTemp: 21 });
    // Vent and off carry none, whatever the default.
    expect(ok({ ac: { mode: 'vent' } })).toMatchObject({ acMode: 'vent', acTargetTemp: null });
    expect(ok({ ac: { mode: 'off' } })).toMatchObject({ acTargetTemp: null });
    const r = validateCommand({ ac: { mode: 'cool' } }, seed, { defaultTargetTempAc: 19 });
    expect(r.ok && describeValues(r.command.values)).toMatchObject({ acTargetTemp: 19 });
  });

  it('refuses to write without a settings buffer to merge into', () => {
    expect(errorsOf({ heatingMode: 'eco' }, NO_SEED)).toEqual([
      expect.stringContaining('no settings buffer'),
    ]);
  });

  it('refuses a stale seed', () => {
    expect(errorsOf({ heatingMode: 'eco' }, seed, 1000 + SEED_MAX_AGE_MS + 1)).toEqual([
      expect.stringContaining('stale'),
    ]);
    expect(errorsOf({ heatingMode: 'eco' }, seed, 1000 + SEED_MAX_AGE_MS - 1000)).toEqual([]);
  });

  it('accepts a seed of any age while the display still confirms its setpoints', () => {
    // The seed is a panel at rest: heating and water both off. Frame 0x20
    // says the same, so nothing has changed since and the age is irrelevant -
    // a quiet bus is exactly when the pushes stop.
    const hour = 1000 + 3_600_000;
    const confirmed: WriteSeed = {
      ...seed,
      display: { targetTempRoom: null, targetTempWater: null },
      displayTMs: hour - 500,
    };
    expect(seedCorroborated(confirmed, hour)).toBe(true);
    expect(errorsOf({ heatingMode: 'eco' }, confirmed, hour)).toEqual([]);

    // Contradicted: the panel is holding 21 °C that the buffer knows nothing
    // about, so the buffer really is out of date and the write is refused.
    const contradicted: WriteSeed = {
      ...confirmed,
      display: { targetTempRoom: 21, targetTempWater: null },
    };
    expect(seedCorroborated(contradicted, hour)).toBe(false);
    expect(errorsOf({ heatingMode: 'eco' }, contradicted, hour)).toEqual([
      expect.stringContaining('frame 0x20 does not confirm'),
    ]);

    // A display reading as old as the buffer corroborates nothing, and a
    // buffer with no display beside it falls back on its age alone.
    expect(seedCorroborated({ ...confirmed, displayTMs: 1000 }, hour)).toBe(false);
    expect(seedCorroborated(seed, hour)).toBe(false);
    // Nor does corroboration conjure a seed out of nothing.
    expect(seedCorroborated({ ...confirmed, status: new Uint8Array(0) }, hour)).toBe(false);
  });

  it('refuses an AC write without a recent AC frame', () => {
    expect(
      errorsOf({ ac: { mode: 'vent' } }, { ...seed, ac: undefined, acTMs: undefined }),
    ).toEqual([expect.stringContaining('no air-conditioning frame')]);
    expect(errorsOf({ ac: { mode: 'vent' } }, seed, 1000 + 10_001)).toEqual([
      expect.stringContaining('air-conditioning state is stale'),
    ]);
  });

  it('refuses an empty request and bad values, naming each', () => {
    expect(errorsOf({})).toEqual(['nothing to set']);
    expect(errorsOf({ heatingMode: 'warm' as never })).toEqual([
      expect.stringContaining('heatingMode'),
    ]);
    expect(errorsOf({ targetTempRoom: 3 })).toEqual([expect.stringContaining('5-30')]);
    expect(errorsOf({ targetTempRoom: 31 })).toEqual([expect.stringContaining('5-30')]);
    expect(errorsOf({ targetTempRoom: 'hot' as never })).toEqual([
      expect.stringContaining('targetTempRoom'),
    ]);
    expect(errorsOf({ targetTempWater: 50 })).toEqual([expect.stringContaining('0, 40, 60, 200')]);
    expect(errorsOf({ ac: { mode: 'dry' as never } })).toEqual([
      expect.stringContaining('ac.mode'),
    ]);
    expect(errorsOf({ ac: { fanSpeed: 'turbo' as never } })).toEqual([
      expect.stringContaining('ac.fanSpeed'),
    ]);
    expect(errorsOf({ ac: { targetTemp: 12 } })).toEqual([expect.stringContaining('16-30')]);
    // Several problems are all reported, not just the first.
    expect(errorsOf({ targetTempRoom: 99, targetTempWater: 1 })).toHaveLength(2);
  });

  it('switches the heating on with the default target when a mode comes without one', () => {
    expect(ok({ heatingMode: 'eco' })).toMatchObject({
      heatingMode: 'eco',
      targetTempRoom: DEFAULT_TARGET_TEMP_ROOM,
    });
  });

  it('switches the heating on in eco when only a target is given', () => {
    expect(ok({ targetTempRoom: 20 })).toMatchObject({ heatingMode: 'eco', targetTempRoom: 20 });
  });

  it('keeps the current mode when only the target changes on a running heater', () => {
    const running: WriteSeed = {
      ...seed,
      status: hex('68 0b 0a 00 00 00 3a 0c 00 00 01 01 08 0c 0b 0b 07 00 00 00'),
    };
    expect(ok({ targetTempRoom: 21 }, running)).toMatchObject({
      heatingMode: 'high',
      targetTempRoom: 21,
    });
  });

  it('switches off when the target is null or zero, and zeroes the target when the mode is off', () => {
    expect(ok({ targetTempRoom: null })).toMatchObject({
      heatingMode: 'off',
      targetTempRoom: null,
    });
    expect(ok({ targetTempRoom: 0 })).toMatchObject({ heatingMode: 'off', targetTempRoom: null });
    expect(ok({ heatingMode: 'off', targetTempRoom: 22 })).toMatchObject({
      heatingMode: 'off',
      targetTempRoom: null,
    });
  });

  it('accepts water as a number or a label', () => {
    expect(ok({ targetTempWater: 60 })).toMatchObject({ targetTempWater: 60 });
    expect(ok({ targetTempWater: 'boost' })).toMatchObject({ targetTempWater: 200 });
    expect(ok({ targetTempWater: 'eco' })).toMatchObject({ targetTempWater: 40 });
    expect(ok({ targetTempWater: null })).toMatchObject({ targetTempWater: null });
  });

  it('sends a boost at a low target rather than second-guessing the panel', () => {
    expect(ok({ heatingMode: 'boost', targetTempRoom: 17 })).toMatchObject({
      heatingMode: 'boost',
      targetTempRoom: 17,
    });
  });

  it('rounds a fractional target to the whole degree the panel offers', () => {
    expect(ok({ targetTempRoom: 20.6 })).toMatchObject({ targetTempRoom: 21 });
  });

  it('leaves energy mix and electric power exactly as seeded', () => {
    const r = validateCommand({ heatingMode: 'eco' }, seed);
    if (!r.ok) throw new Error('unreachable');
    expect(r.command.values.energy_mix).toBe(seedValues(seed).energy_mix);
    expect(r.command.values.el_power_level).toBe(seedValues(seed).el_power_level);
  });

  it('plans four buffers for heating, two for AC or energy, one for the minimal experiment', () => {
    const heating = validateCommand({ heatingMode: 'eco' }, seed);
    const ac = validateCommand({ ac: { mode: 'vent' } }, seed);
    const energy = validateCommand({ energy: { source: 'mix' } }, seed);
    if (!heating.ok || !ac.ok || !energy.ok) throw new Error('unreachable');
    expect(planUploads(heating.command).map((u) => u.cid)).toEqual([
      COMMAND_ENERGY.cidWrite,
      COMMAND_STATUS.cidWrite,
      COMMAND_STATUS.cidWrite,
      COMMAND_AC.cidWrite,
    ]);
    expect(planUploads(ac.command).map((u) => u.cid)).toEqual([
      COMMAND_AC.cidWrite,
      COMMAND_AC.cidWrite,
    ]);
    expect(planUploads(energy.command).map((u) => u.cid)).toEqual([
      COMMAND_STATUS.cidWrite,
      COMMAND_AC.cidWrite,
    ]);
    expect(planUploads(heating.command, 'minimal').map((u) => u.cid)).toEqual([
      COMMAND_STATUS.cidWrite,
    ]);
    expect(planUploads(energy.command, 'minimal').map((u) => u.cid)).toEqual([
      COMMAND_STATUS.cidWrite,
    ]);
    for (const u of planUploads(heating.command)) expect(u.payload).toHaveLength(12);
    // An energy change alongside a heating one rides in the heating sequence.
    const both = validateCommand({ heatingMode: 'eco', energy: { source: 'mix' } }, seed);
    if (!both.ok) throw new Error('unreachable');
    expect(planUploads(both.command)).toHaveLength(4);
  });

  it('couples the energy source and the electric power the way the app does', () => {
    // Gas is 0 W; an electric source keeps the power already running, or
    // takes 900 W when none was; a power on its own needs an electric source.
    expect(ok({ energy: { source: 'gas' } })).toMatchObject({
      energySource: 'gas',
      elPowerLevel: 0,
    });
    expect(ok({ energy: { source: 'electricity' } })).toMatchObject({
      energySource: 'electricity',
      elPowerLevel: 900,
    });
    expect(ok({ energy: { source: 'mix', power: 1800 } })).toMatchObject({
      energySource: 'mix',
      elPowerLevel: 1800,
    });
    const onMix: WriteSeed = {
      ...seed,
      status: hex('68 0b 01 00 08 07 00 00 08 07 03 03 6c 0c 07 0b 07 00 00 00'),
    };
    expect(ok({ energy: { source: 'electricity' } }, onMix)).toMatchObject({
      energySource: 'electricity',
      elPowerLevel: 1800,
    });
    expect(ok({ energy: { power: 900 } }, onMix)).toMatchObject({
      energySource: 'mix',
      elPowerLevel: 900,
    });
    expect(ok({ energy: { source: 'gas' } }, onMix)).toMatchObject({
      energySource: 'gas',
      elPowerLevel: 0,
    });
    expect(errorsOf({ energy: { power: 900 } })).toEqual([expect.stringContaining('on gas')]);
    expect(errorsOf({ energy: { source: 'gas', power: 900 } })).toEqual([
      expect.stringContaining('gas takes no electric power'),
    ]);
    expect(errorsOf({ energy: { power: 1000 } })).toEqual([expect.stringContaining('900, 1800')]);
    expect(errorsOf({ energy: { source: 'coal' as never } })).toEqual([
      expect.stringContaining('energy.source'),
    ]);
    expect(errorsOf({ energy: {} })).toEqual(['nothing to set']);
  });

  it('writes the fan as "choose" in auto, and refuses a chosen speed there', () => {
    expect(ok({ ac: { mode: 'auto', targetTemp: 22 } })).toMatchObject({
      acMode: 'auto',
      acFanSpeed: 'auto',
      acTargetTemp: 22,
    });
    expect(errorsOf({ ac: { mode: 'auto', fanSpeed: 'mid' } })).toEqual([
      expect.stringContaining('auto mode'),
    ]);
    // Merged into an auto seed, a heating command carries 0x77 too, whatever
    // speed frame 0x17 showed the unit picking.
    const inAuto: WriteSeed = { ...seed, ac: { mode: 7, fanSpeed: 0x72, targetTemp: 22 } };
    expect(seedValues(inAuto).ac_fan_speed).toBe(AC_FAN_AUTO);
    expect(errorsOf({ ac: { fanSpeed: 'mid' } }, inAuto)).toEqual([
      expect.stringContaining('auto mode'),
    ]);
    // Leaving auto for a mode that needs a speed takes low unless one is named.
    expect(ok({ ac: { mode: 'cool' } }, inAuto)).toMatchObject({ acFanSpeed: 'low' });
    expect(ok({ ac: { mode: 'cool', fanSpeed: 'high' } }, inAuto)).toMatchObject({
      acFanSpeed: 'high',
    });
    expect(ok({ ac: { mode: 'off' } }, inAuto)).toMatchObject({ acFanSpeed: 'off' });
  });
});

/**
 * The second session's captures, each the app changing one thing. The seed a
 * command merged into is the last settings push of the capture before it in
 * the chain - the real bytes, since the CP Plus pushed nothing between - and
 * what the box uploaded last is what we must produce.
 */
describe('an energy command reproduces the real box’s last uploads byte for byte', () => {
  function lastOf(name: string) {
    const { result, uploads } = realCommand(name);
    const status = [...result.trumaEvents]
      .reverse()
      .find(
        (e) =>
          e.kind === 'status-buffer' && e.direction === 'from-cp-plus' && e.buffer.cid === 0x33,
      );
    if (!status || status.kind !== 'status-buffer') throw new Error(`no 0x33 in ${name}`);
    const ac = [...result.trumaEvents]
      .reverse()
      .find((e) => e.kind === 'ac' && e.id === LIN_ID.AC_STATUS);
    if (!ac || ac.kind !== 'ac') throw new Error(`no 0x17 in ${name}`);
    const lastOfCid = (cid: number) => uploads.filter((u) => u.cid === cid).at(-1)?.payload;
    return {
      status: status.buffer.payload,
      ac: {
        mode: ac.fields.mode.code,
        fanSpeed: ac.fields.fanSpeed.code,
        targetTemp: ac.fields.targetTemp,
      },
      settingsUpload: lastOfCid(COMMAND_STATUS.cidWrite),
      acUpload: lastOfCid(COMMAND_AC.cidWrite),
    };
  }
  const seedFrom = (prev: ReturnType<typeof lastOf>): WriteSeed => ({
    status: prev.status,
    statusTMs: 0,
    ac: prev.ac,
    acTMs: 0,
  });

  const chain: [string, string, TrumaCommandInput][] = [
    [
      'real-energy-mix900-to-gas.lin',
      'real-energy-gas-to-el900.lin',
      { energy: { source: 'electricity' } },
    ],
    [
      'real-energy-el1800-to-mix1800.lin',
      'real-energy-mix1800-to-mix900.lin',
      { energy: { power: 900 } },
    ],
    [
      'real-energy-mix1800-to-mix900.lin',
      'real-energy-mix900-to-gas.lin',
      { energy: { source: 'gas' } },
    ],
  ];

  for (const [before, after, input] of chain) {
    it(`${JSON.stringify(input)} seeded from ${before} gives ${after}'s last 0x32 and 0x34`, () => {
      const prev = lastOf(before);
      const real = lastOf(after);
      const ours = plan(input, seedFrom(prev));
      expect(ours).toEqual([
        { cid: 0x32, payload: real.settingsUpload },
        { cid: 0x34, payload: real.acUpload },
      ]);
    });
  }
});

describe('an AC command reproduces the real box’s uploads from the app', () => {
  const seedOf = (name: string, ac: WriteSeed['ac']): WriteSeed => {
    const { result } = realCommand(name);
    const status = [...result.trumaEvents]
      .reverse()
      .find((e) => e.kind === 'status-buffer' && e.buffer.cid === 0x33);
    if (!status || status.kind !== 'status-buffer') throw new Error('no 0x33');
    return { status: status.buffer.payload, statusTMs: 0, ac, acTMs: 0 };
  };

  it('hot at 24 °C with the fan on low', () => {
    const { uploads } = realCommand('real-ac-hot-from-app.lin');
    const seed = seedOf('real-ac-hot-from-app.lin', { mode: 0, fanSpeed: 0x72, targetTemp: 22 });
    const ours = plan({ ac: { mode: 'hot', fanSpeed: 'low', targetTemp: 24 } }, seed);
    expect(ours[0]!.payload).toBe(uploads.at(-1)!.payload);
    expect(ours[0]!.payload).toBe('06 00 71 01 9a 0b 00 00 00 00 00 00');
  });

  it('auto, keeping the 24 °C target, then auto at 22 °C - the fan written as 0x77 both times', () => {
    const { uploads } = realCommand('real-ac-auto-from-app.lin');
    const seed = seedOf('real-ac-auto-from-app.lin', { mode: 6, fanSpeed: 0x71, targetTemp: 24 });
    expect(plan({ ac: { mode: 'auto' } }, seed)[0]!.payload).toBe(uploads[0]!.payload);
    const inAuto: WriteSeed = { ...seed, ac: { mode: 7, fanSpeed: 0x72, targetTemp: 24 } };
    expect(plan({ ac: { targetTemp: 22 } }, inAuto)[0]!.payload).toBe(uploads[1]!.payload);
    expect(uploads[1]!.payload).toBe('07 00 77 01 86 0b 00 00 00 00 00 00');
  });
});
