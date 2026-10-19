/**
 * The first writes this code ever made on the real bus, recorded 2026-10-19
 * with the real iNet box unplugged and this emulation in its place. Both
 * directions are in the captures: what the CP Plus sent, and what we did.
 *
 * These are the acceptance proof nothing offline could give: the CP Plus
 * asked for every upload, acknowledged every counter, and then reported the
 * values we sent - which the panel showed, and the burner confirmed.
 */
import { describe, expect, it } from 'vitest';
import { parseCapture } from '../src/capture/format.js';
import { replay } from '../src/replay.js';
import { COMMAND_STATUS, decodeFieldsToObject } from '../src/truma/fields.js';
import { fixture, toHex } from './helpers.js';

function writeRun(name: string) {
  const capture = parseCapture(fixture(name));
  const result = replay(capture.events);
  const uploads = result.trumaEvents.filter(
    (e) => e.kind === 'status-buffer' && e.direction === 'from-inetbox',
  );
  const acks = result.trumaEvents
    .filter(
      (e) => e.kind === 'status-buffer' && e.direction === 'from-cp-plus' && e.buffer.counterOnly,
    )
    .map((e) => (e.kind === 'status-buffer' ? e.buffer.commandCounter : -1));
  const pushes = result.trumaEvents.filter(
    (e) =>
      e.kind === 'status-buffer' &&
      e.direction === 'from-cp-plus' &&
      e.buffer.cid === COMMAND_STATUS.cid,
  );
  const transmitted = capture.events.filter((e) => e.kind === 'tx').length;
  return { result, uploads, acks, pushes, transmitted };
}

const RUNS: { name: string; expectRoom: number; expectMode: number }[] = [
  { name: 'real-emulated-noop-write.lin', expectRoom: 0, expectMode: 0 },
  { name: 'real-emulated-write-eco-19.lin', expectRoom: 2920, expectMode: 1 },
  { name: 'real-emulated-write-off.lin', expectRoom: 0, expectMode: 0 },
];

describe('our own writes on the real bus', () => {
  for (const run of RUNS) {
    describe(run.name, () => {
      const r = writeRun(run.name);

      it('decodes cleanly, with our frames echoed back as the bus carried them', () => {
        expect(r.result.stats.checksumBad).toBe(0);
        expect(r.result.stats.transportProblems).toBe(0);
        expect(r.transmitted).toBeGreaterThanOrEqual(28);
      });

      it('uploaded the four buffers in the real box’s order, with counters 1 to 4', () => {
        expect(r.uploads.map((u) => (u.kind === 'status-buffer' ? u.buffer.cid : 0))).toEqual([
          0x36, 0x32, 0x32, 0x34,
        ]);
        expect(
          r.uploads.map((u) => (u.kind === 'status-buffer' ? u.buffer.commandCounter : 0)),
        ).toEqual([1, 2, 3, 4]);
        for (const u of r.uploads)
          expect(u.kind === 'status-buffer' && u.buffer.checksumOk).toBe(true);
      });

      it('was acknowledged by the CP Plus, counter by counter', () => {
        expect(r.acks).toEqual([1, 2, 3, 4]);
      });

      it('was then reported back by the CP Plus with the values sent', () => {
        const ours = r.uploads[1];
        if (!ours || ours.kind !== 'status-buffer') throw new Error('unreachable');
        const after = r.pushes.filter((p) => p.tMs > ours.tMs);
        expect(after.length).toBeGreaterThan(0);
        const matching = after.find(
          (p) =>
            p.kind === 'status-buffer' &&
            toHex(p.buffer.payload.subarray(0, 12)) === toHex(ours.buffer.payload),
        );
        expect(matching).toBeDefined();
        const last = r.pushes[r.pushes.length - 1]!;
        if (last.kind !== 'status-buffer' || !last.buffer.spec) throw new Error('unreachable');
        const f = decodeFieldsToObject(last.buffer.spec, last.buffer.payload);
        expect(f.target_temp_room).toBe(run.expectRoom);
        expect(f.heating_mode).toBe(run.expectMode);
      });
    });
  }

  it('lit the burner for the eco write and put it out for the off write', () => {
    const eco = writeRun('real-emulated-write-eco-19.lin');
    const off = writeRun('real-emulated-write-off.lin');
    const statuses = (r: ReturnType<typeof writeRun>) =>
      r.pushes.map((p) => {
        if (p.kind !== 'status-buffer' || !p.buffer.spec) return -1;
        return decodeFieldsToObject(p.buffer.spec, p.buffer.payload).operating_status as number;
      });
    // 2 standby -> 6 starting -> 7 heating: the clean ignition that settles what 6 means.
    expect(statuses(eco)).toEqual([2, 2, 6, 7]);
    expect(statuses(off).at(-1)).toBe(2);
    expect(eco.result.state.display.cpPlusDisplayStatus).toMatchObject({ label: 'heating on' });
    expect(off.result.state.settings.operatingStatus).toMatchObject({ label: 'standby' });
  });
});

describe('our own air-conditioning writes on the real bus', () => {
  const AC_RUNS: { name: string; mode: string; fan: string; payload: string }[] = [
    {
      name: 'real-emulated-write-ac-vent.lin',
      mode: 'vent',
      fan: 'low',
      payload: '04 00 71 01 00 00 00 00 00 00 00 00',
    },
    {
      name: 'real-emulated-write-ac-off.lin',
      mode: 'off',
      fan: 'low',
      payload: '00 00 70 01 00 00 00 00 00 00 00 00',
    },
  ];
  for (const run of AC_RUNS) {
    it(`${run.mode}: two 0x34 uploads, acknowledged, and frame 0x17 reports it within a second`, () => {
      const r = writeRun(run.name);
      expect(r.result.stats.checksumBad).toBe(0);
      expect(r.uploads.map((u) => (u.kind === 'status-buffer' ? u.buffer.cid : 0))).toEqual([
        0x34, 0x34,
      ]);
      // Byte for byte what the real box uploaded for the same command.
      for (const u of r.uploads)
        expect(u.kind === 'status-buffer' && toHex(u.buffer.payload)).toBe(run.payload);
      expect(r.acks).toEqual([1, 2]);
      const first = r.uploads[0]!;
      const reported = r.result.trumaEvents.find(
        (e) =>
          e.kind === 'ac' && e.id === 0x17 && e.tMs > first.tMs && e.fields.mode.label === run.mode,
      );
      expect(reported).toBeDefined();
      expect(reported!.tMs - first.tMs).toBeLessThan(1000);
      expect(r.result.state.ac.mode).toMatchObject({ label: run.mode });
      expect(r.result.state.ac.fanSpeed).toMatchObject({ label: run.fan });
    });
  }
});
