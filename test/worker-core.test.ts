import { describe, expect, it } from 'vitest';
import { WorkerCore, GUARD_MIN_UNANSWERED_POLLS } from '../src/worker-core.js';
import type { FromWorker, WorkerMode, WorkerOpenOptions } from '../src/worker-protocol.js';
import { tempToCode } from '../src/truma/conversions.js';
import {
  DATA_PENDING_IDLE,
  DATA_PENDING_READY,
  DOWNLOAD_ACK,
  IDENTIFIER_PAGE_ANSWERS,
  UPLOAD_FIRST_FRAME,
} from '../src/truma/slave-duties.js';
import {
  fakePortFactory,
  fakeWritablePortFactory,
  type FakePortOptions,
  type FakeWritablePort,
} from './fake-port.js';
import { ScriptedMaster } from './scripted-master.js';
import { timePayload } from './session.js';
import { COMMAND_TIME } from '../src/truma/fields.js';
import { toHex } from './helpers.js';

/** A core with a fake clock, fake timers, and fake ports; the master drives it. */
async function rig(
  mode: WorkerMode,
  fake: FakePortOptions = {},
  listenMs = 1000,
  extra: Partial<WorkerOpenOptions> = {},
) {
  let now = 0;
  const timers: { fn: () => void; at: number; id: number }[] = [];
  let nextId = 1;
  const posted: FromWorker[] = [];
  const readOnly = fakePortFactory(fake);
  const writable = fakeWritablePortFactory(fake);
  const core = new WorkerCore({
    post: (m) => posted.push(m),
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.push({ fn, at: now + ms, id });
      return id;
    },
    clearTimer: (h) => {
      const i = timers.findIndex((t) => t.id === h);
      if (i !== -1) timers.splice(i, 1);
    },
    openReadOnly: readOnly.factory,
    openWritable: writable.factory,
    loopDelayP99: () => 0.5,
  });
  await core.open({ port: '/dev/fake', baud: 9600, mode, listenMs, stateIntervalMs: 0, ...extra });
  const port = (mode === 'passive' ? readOnly.ports[0] : writable.ports[0]) as FakeWritablePort;
  const master = new ScriptedMaster(port);
  /** Advance the fake clock and fire what is due. */
  const advance = (ms: number) => {
    now += ms;
    for (const t of [...timers].sort((a, b) => a.at - b.at)) {
      if (t.at <= now) {
        timers.splice(timers.indexOf(t), 1);
        t.fn();
      }
    }
  };
  const of = <T extends FromWorker['type']>(type: T) =>
    posted.filter((m): m is Extract<FromWorker, { type: T }> => m.type === type);
  const written = () => (mode === 'passive' ? [] : port.written.map(toHex));
  /** Let the guard see the bus empty of iNet boxes and pass. */
  const clearGuard = async () => {
    for (let i = 0; i <= GUARD_MIN_UNANSWERED_POLLS; i++) {
      await master.poll18();
      await master.display();
    }
    advance(listenMs + 300);
  };
  return { core, master, port, posted, of, advance, written, clearGuard };
}

const hexOf = (bytes: readonly number[]) => toHex(Uint8Array.from(bytes));

describe('WorkerCore in passive mode', () => {
  it('opens a read-only port and never writes, even when polled', async () => {
    const r = await rig('passive');
    expect(r.of('opened')[0]).toMatchObject({ mode: 'passive' });
    expect(await r.master.poll18()).toBeNull();
    expect(await r.master.readByIdentifier()).toBeNull();
    expect(r.of('would-tx')).toEqual([]);
    expect(r.of('tx-state')[0]).toMatchObject({ mode: 'passive', txEnabled: false });
    await r.core.close('test');
  });

  it('still decodes and reports state', async () => {
    const r = await rig('passive');
    await r.master.display();
    expect(r.of('state').length).toBeGreaterThan(0);
    expect(r.core.currentState.display.voltage).toBe(13.5);
    await r.core.close('test');
  });
});

describe('WorkerCore in dry-run mode', () => {
  it('reports what it would send and writes nothing', async () => {
    const r = await rig('dry-run');
    await r.clearGuard();
    expect(r.of('guard').at(-1)).toMatchObject({ phase: 'passed' });
    expect(await r.master.poll18()).toBeNull();
    const would = r.of('would-tx');
    expect(would.length).toBeGreaterThan(0);
    expect(toHex(would.at(-1)!.bytes)).toBe('fe ff ff ff ff ff ff ff 28');
    expect(r.written()).toEqual([]);
    expect(r.core.transmitting).toBe(false);
    await r.core.close('test');
  });

  it('refuses a command, naming the mode', async () => {
    const r = await rig('dry-run');
    await r.core.handle({ type: 'command', id: 'x', input: { heatingMode: 'eco' } });
    expect(r.of('command-update')[0]).toMatchObject({ id: 'x', phase: 'failed' });
    expect(r.of('command-update')[0]!.detail).toContain('dry-run');
    await r.core.close('test');
  });

  it('refuses a clock write the same way', async () => {
    const r = await rig('dry-run');
    await r.core.handle({ type: 'clock', id: 't', time: { hours: 9, minutes: 7, seconds: 5 } });
    expect(r.of('command-update')[0]).toMatchObject({ id: 't', phase: 'failed' });
    expect(r.of('command-update')[0]!.detail).toContain('dry-run');
    await r.core.close('test');
  });
});

describe('WorkerCore in active mode', () => {
  it('does not transmit until the guard has heard the bus empty of iNet boxes', async () => {
    const r = await rig('active');
    expect(r.of('guard')[0]).toMatchObject({ phase: 'listening' });
    expect(await r.master.poll18()).toBeNull();
    expect(r.core.transmitting).toBe(false);
    await r.clearGuard();
    expect(r.of('guard').at(-1)).toMatchObject({ phase: 'passed' });
    expect(r.core.transmitting).toBe(true);
    await r.core.close('test');
  });

  it('refuses to transmit when something else answers as the iNet box', async () => {
    const r = await rig('active');
    await r.master.poll18();
    // The real box answering the next poll.
    await r.master.frame(0x18, [...DATA_PENDING_IDLE]);
    await r.master.display();
    r.advance(1300);
    expect(r.of('guard').at(-1)).toMatchObject({ phase: 'failed' });
    expect(r.core.transmitting).toBe(false);
    expect(await r.master.poll18()).toBeNull();
    await r.core.close('test');
  });

  it('keeps waiting rather than arming on a silent bus', async () => {
    const r = await rig('active');
    r.advance(1300);
    expect(r.of('guard').at(-1)).toMatchObject({ phase: 'waiting' });
    expect(r.core.transmitting).toBe(false);
    await r.core.close('test');
  });

  it('answers the polls once armed, and verifies its own echo', async () => {
    const r = await rig('active');
    await r.clearGuard();
    expect(toHex((await r.master.poll18())!)).toBe('fe ff ff ff ff ff ff ff 28');
    expect(toHex((await r.master.readByIdentifier())!)).toMatch(
      new RegExp(`^${hexOf(IDENTIFIER_PAGE_ANSWERS[0x00]!)}`),
    );
    expect(r.core.slave.stats.echoOk).toBe(2);
    expect(r.core.slave.stats.echoMismatch).toBe(0);
    expect(r.core.transmitting).toBe(true);
    await r.core.close('test');
  });

  it('disables transmission when the echo differs from what was sent', async () => {
    const r = await rig('active', { corruptEchoByte: 2 });
    await r.clearGuard();
    await r.master.poll18();
    expect(r.core.transmitting).toBe(false);
    expect(r.of('tx-state').at(-1)).toMatchObject({ txEnabled: false, reason: 'echo-mismatch' });
    expect(await r.master.poll18()).toBeNull();
    await r.core.close('test');
  });

  it('disables transmission when echoes stop coming', async () => {
    const r = await rig('active', { dropEcho: true });
    await r.clearGuard();
    for (let i = 0; i < 3; i++) {
      await r.master.poll18();
      r.advance(300);
      await r.master.display();
    }
    expect(r.core.transmitting).toBe(false);
    expect(r.of('tx-state').at(-1)).toMatchObject({ txEnabled: false, reason: 'echo-missing' });
    await r.core.close('test');
  });

  it('carries a command from the flow through to confirmation', async () => {
    const r = await rig('active');
    await r.clearGuard();
    expect(toHex((await r.master.pushSettings())!)).toMatch(new RegExp(`^${hexOf(DOWNLOAD_ACK)}`));
    await r.core.handle({
      type: 'command',
      id: 'c1',
      input: { targetTempRoom: 19, heatingMode: 'eco', targetTempWater: 40 },
    });
    expect(r.of('command-update').at(-1)).toMatchObject({
      id: 'c1',
      phase: 'planned',
      // Nothing was running, so the policy had nothing to add.
      effective: { targetTempRoom: 19, heatingMode: 'eco', targetTempWater: 40 },
      applied: [],
    });
    expect(toHex((await r.master.poll18())!)).toMatch(new RegExp(`^${hexOf(DATA_PENDING_READY)}`));

    const counters: number[] = [];
    for (let k = 0; k < 4; k++) {
      const frames = await r.master.requestUpload();
      expect(frames, `buffer ${k}`).toHaveLength(7);
      expect(toHex(frames[0]!)).toMatch(new RegExp(`^${hexOf(UPLOAD_FIRST_FRAME)}`));
      counters.push(k + 1);
      // After the last buffer the slave has already moved on to waiting.
      expect(r.of('command-update').at(-1)).toMatchObject({
        phase: k < 3 ? 'uploading' : 'awaiting-ack',
      });
    }
    expect(toHex((await r.master.poll18())!)).toMatch(new RegExp(`^${hexOf(DATA_PENDING_IDLE)}`));
    expect(r.core.slave.activeCommand?.phase).toBe('awaiting-ack');

    for (const c of counters) await r.master.acknowledge(c);
    expect(r.of('command-update').at(-1)).toMatchObject({ phase: 'acked', counters: [1, 2, 3, 4] });
    // The node hears about the gap between the last upload and the first
    // acknowledgement too, not only the states on either side of it.
    const phases = r.of('command-update').map((m) => m.phase);
    expect(phases.indexOf('awaiting-ack')).toBeGreaterThan(phases.lastIndexOf('uploading'));
    expect(phases.indexOf('awaiting-ack')).toBeLessThan(phases.indexOf('acked'));
    await r.master.pushSettings({
      target_temp_room: tempToCode(19),
      heating_mode: 1,
      target_temp_water: tempToCode(40),
    });
    expect(r.of('command-update').at(-1)).toMatchObject({ id: 'c1', phase: 'confirmed' });
    expect(r.core.slave.stats.echoMismatch).toBe(0);
    expect(r.core.slave.stats.echoOk).toBeGreaterThan(30);
    // The state the node sees now carries the new values.
    expect(r.core.currentState.settings.targetTempRoom).toBe(19);
    await r.core.close('test');
  });

  it('carries a clock write through to confirmation', async () => {
    const r = await rig('active');
    await r.clearGuard();
    const time = { hours: 9, minutes: 7, seconds: 5 };
    // The guard has passed, but the panel has not pushed its clock.
    await r.core.handle({ type: 'clock', id: 't0', time });
    expect(r.of('command-update').at(-1)).toMatchObject({ id: 't0', phase: 'failed' });
    expect(r.of('command-update').at(-1)!.detail).toContain('clock');

    await r.master.download(COMMAND_TIME.cid, 0, timePayload(14, 5, 30));
    await r.core.handle({ type: 'clock', id: 't1', time });
    expect(r.of('command-update').at(-1)).toMatchObject({ id: 't1', phase: 'planned' });
    expect(toHex((await r.master.poll18())!)).toMatch(new RegExp(`^${hexOf(DATA_PENDING_READY)}`));
    const frames = await r.master.requestUpload();
    expect(frames).toHaveLength(7);
    expect(toHex(frames[3]!)).toMatch(/^03 23 09 07 05 00 00 00 /);
    expect(r.of('command-update').at(-1)).toMatchObject({ phase: 'awaiting-ack' });
    expect(toHex((await r.master.poll18())!)).toMatch(new RegExp(`^${hexOf(DATA_PENDING_IDLE)}`));

    await r.master.acknowledge(1);
    expect(r.of('command-update').at(-1)).toMatchObject({ phase: 'acked', counters: [1] });
    // The box's own upload went past the decoder too; the state keeps the
    // panel's clock until the panel says otherwise.
    expect(r.core.currentState.settings.wallTime).toBe('14:05:30');
    // The fake clock has not moved since the upload, so the panel reads the time sent.
    await r.master.download(COMMAND_TIME.cid, 0, timePayload(9, 7, 5));
    expect(r.of('command-update').at(-1)).toMatchObject({ id: 't1', phase: 'confirmed' });
    expect(r.core.currentState.settings.wallTime).toBe('09:07:05');
    await r.core.close('test');
  });

  it('applies the timing and sequence options it was opened with', async () => {
    // These come from the editor, and used to be read there and then dropped
    // on the way to the slave, so a shorter command timeout changed nothing.
    const r = await rig('active', {}, 1000, { commandTimeoutMs: 1000, sequence: 'minimal' });
    await r.clearGuard();
    await r.master.pushSettings();
    await r.core.handle({ type: 'command', id: 'c', input: { heatingMode: 'eco' } });
    const planned = r.of('command-update').at(-1)!;
    expect(planned).toMatchObject({ id: 'c', phase: 'planned' });
    expect(planned.detail).toContain('1 buffer(s)');
    r.advance(1100);
    expect(r.of('command-update').at(-1)).toMatchObject({ id: 'c', phase: 'failed' });
    await r.core.close('test');
  });

  it('withdraws a planned command the node cancels by id, and no other', async () => {
    const r = await rig('active');
    await r.clearGuard();
    await r.master.pushSettings();
    await r.core.handle({ type: 'command', id: 'c', input: { heatingMode: 'eco' } });
    expect(r.of('command-update').at(-1)).toMatchObject({ id: 'c', phase: 'planned' });
    await r.core.handle({ type: 'cancel', id: 'other' });
    expect(r.of('command-update').at(-1)).toMatchObject({ id: 'c', phase: 'planned' });
    await r.core.handle({ type: 'cancel', id: 'c' });
    expect(r.of('command-update').at(-1)).toMatchObject({ id: 'c', phase: 'cancelled' });
    expect(toHex((await r.master.poll18())!)).toMatch(new RegExp(`^${hexOf(DATA_PENDING_IDLE)}`));
    await r.core.close('test');
  });

  it('refuses a command before the guard has passed, and before a settings push', async () => {
    const r = await rig('active');
    await r.core.handle({ type: 'command', id: 'early', input: { heatingMode: 'eco' } });
    expect(r.of('command-update').at(-1)).toMatchObject({ id: 'early', phase: 'failed' });
    expect(r.of('command-update').at(-1)!.detail).toContain('listening');
    await r.clearGuard();
    await r.core.handle({ type: 'command', id: 'unseeded', input: { heatingMode: 'eco' } });
    expect(r.of('command-update').at(-1)).toMatchObject({ id: 'unseeded', phase: 'failed' });
    expect(r.of('command-update').at(-1)!.detail).toContain('no settings buffer');
    await r.core.close('test');
  });

  it('reports statistics, including the measured latencies', async () => {
    const r = await rig('active');
    await r.clearGuard();
    await r.master.poll18();
    r.advance(5_100);
    const stats = r.of('stats').at(-1)!.stats;
    expect(stats.slave.sent).toBe(1);
    expect(stats.latency.headerToWrite.n).toBe(1);
    expect(stats.latency.writeToEcho.n).toBe(1);
    expect(stats.latency.headerToEcho.n).toBe(1);
    expect(stats.latency.headerToEcho.p50).toBeGreaterThanOrEqual(stats.latency.headerToWrite.p50);
    expect(stats.loopDelayP99).toBe(0.5);
    await r.core.close('test');
  });

  it('releases the port on close', async () => {
    const r = await rig('active');
    await r.core.close('test');
    expect(r.port.isOpen).toBe(false);
    expect(r.of('closed')[0]).toMatchObject({ reason: 'test' });
  });
});
