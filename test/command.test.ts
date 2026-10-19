import { describe, expect, it } from 'vitest';
import { parseCapture } from '../src/capture/format.js';
import { replay } from '../src/replay.js';
import { LIN_ID } from '../src/lin/pid.js';
import {
  DEFAULT_TARGET_TEMP_ROOM,
  describeValues,
  planUploads,
  seedValues,
  uploadBuffer,
  validateCommand,
  type TrumaCommandInput,
  type WriteSeed,
} from '../src/truma/command.js';
import { uploadFrames } from '../src/truma/slave-duties.js';
import { COMMAND_AC, COMMAND_ENERGY, COMMAND_STATUS } from '../src/truma/fields.js';
import { TRUMA_NAD } from '../src/truma/decoder.js';
import { fixture, hex, toHex } from './helpers.js';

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

  it('refuses to write without a settings buffer to merge into', () => {
    expect(errorsOf({ heatingMode: 'eco' }, NO_SEED)).toEqual([
      expect.stringContaining('no settings buffer'),
    ]);
  });

  it('refuses a stale seed', () => {
    expect(errorsOf({ heatingMode: 'eco' }, seed, 1000 + 180_001)).toEqual([
      expect.stringContaining('stale'),
    ]);
    expect(errorsOf({ heatingMode: 'eco' }, seed, 1000 + 179_000)).toEqual([]);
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

  it('plans four buffers for heating, two for AC, one for the minimal experiment', () => {
    const heating = validateCommand({ heatingMode: 'eco' }, seed);
    const ac = validateCommand({ ac: { mode: 'vent' } }, seed);
    if (!heating.ok || !ac.ok) throw new Error('unreachable');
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
    expect(planUploads(heating.command, 'minimal').map((u) => u.cid)).toEqual([
      COMMAND_STATUS.cidWrite,
    ]);
    for (const u of planUploads(heating.command)) expect(u.payload).toHaveLength(12);
  });
});
