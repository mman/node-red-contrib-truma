import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import helper from 'node-red-node-test-helper';
import { parseInput, registerTrumaInetbox, readSettings } from '../src/index.js';
import { setPortFactory } from '../src/serial.js';
import { LIN_BAUD_RATE } from '../src/serial.js';
import { setWritablePortFactory } from '../src/serial-tx.js';
import { LocalWorkerClient, setWorkerClientFactory } from '../src/worker-client.js';
import { tempToCode } from '../src/truma/conversions.js';
import {
  fakePortFactory,
  fakeWritablePortFactory,
  type FakePort,
  type FakePortOptions,
  type FakeWritablePort,
} from './fake-port.js';
import { ScriptedMaster } from './scripted-master.js';
import { displayFrames, sessionBytes, timePayload, wireHeader } from './session.js';
import { LIN_ID } from '../src/lin/pid.js';
import { COMMAND_TIME } from '../src/truma/fields.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

helper.init(require.resolve('node-red'));

interface Status {
  fill?: string;
  shape?: string;
  text?: string;
}

function flow(overrides: Record<string, unknown> = {}) {
  return [
    {
      id: 'n1',
      type: 'truma-inetbox',
      name: 'test truma',
      port: '/dev/fake',
      baud: 9600,
      minIntervalMs: 0,
      wires: [['state'], ['events'], ['commands']],
      ...overrides,
    },
    { id: 'state', type: 'helper' },
    { id: 'events', type: 'helper' },
    { id: 'commands', type: 'helper' },
  ];
}

let ports: FakePort[] = [];

function usePorts(fake: FakePortOptions) {
  const made = fakePortFactory(fake);
  ports = made.ports;
  setPortFactory(made.factory);
}

/** Poll until `fn` returns something truthy, or give up. */
async function waitFor<T>(fn: () => T | undefined, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function trackStatus(node: ReturnType<typeof helper.getNode>): Status[] {
  const statuses: Status[] = [];
  node.on('call:status', ((call: { args: Status[] }) => {
    statuses.push(call.args[0] ?? {});
  }) as never);
  return statuses;
}

function received(node: ReturnType<typeof helper.getNode>): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  node.on('input', ((msg: Record<string, unknown>) => messages.push(msg)) as never);
  return messages;
}

/** The worker runs in-process under the tests; the thread itself is covered by worker.test.ts. */
beforeAll(async () => {
  setWorkerClientFactory(() => new LocalWorkerClient());
  await helper.startServer();
});

afterAll(async () => {
  setWorkerClientFactory(undefined);
  await helper.stopServer();
});

afterEach(async () => {
  await helper.unload();
  setPortFactory(undefined);
  setWritablePortFactory(undefined);
  ports = [];
});

describe('readSettings', () => {
  it('fills in the defaults a Truma bus needs', () => {
    const settings = readSettings({ id: 'x', type: 'truma-inetbox', z: '', name: '' });
    expect(settings).toMatchObject({
      port: '/dev/serial0',
      baud: LIN_BAUD_RATE,
      emitOnChange: true,
      emitFrames: false,
      logFrames: false,
      minIntervalMs: 1000,
      defaultTargetTempRoom: 18,
      defaultTargetTempAc: 25,
    });
    expect(settings.captureFile).toBeUndefined();
  });

  it('keeps the default targets inside what the panel offers', () => {
    const def = { id: 'x', type: 'truma-inetbox', z: '', name: '' };
    expect(readSettings({ ...def, defaultTargetTempAc: '19' }).defaultTargetTempAc).toBe(19);
    expect(readSettings({ ...def, defaultTargetTempAc: '10' }).defaultTargetTempAc).toBe(16);
    expect(readSettings({ ...def, defaultTargetTempAc: '40' }).defaultTargetTempAc).toBe(30);
    expect(readSettings({ ...def, defaultTargetTempAc: '' }).defaultTargetTempAc).toBe(25);
  });

  it('coerces the strings the editor hands back', () => {
    const settings = readSettings({
      id: 'x',
      type: 'truma-inetbox',
      z: '',
      name: '',
      baud: '9600',
      minIntervalMs: '250',
      emitFrames: 'true' as unknown as boolean,
      emitOnChange: 'false' as unknown as boolean,
    });
    expect(settings).toMatchObject({
      baud: 9600,
      minIntervalMs: 250,
      emitFrames: true,
      emitOnChange: false,
    });
  });

  it('refuses an absurd baud rate rather than silently using zero', () => {
    expect(readSettings({ id: 'x', type: 't', z: '', name: '', baud: '' }).baud).toBe(
      LIN_BAUD_RATE,
    );
    expect(readSettings({ id: 'x', type: 't', z: '', name: '', baud: '1' }).baud).toBe(300);
  });

  it('treats a blank port and capture file as unset', () => {
    const settings = readSettings({
      id: 'x',
      type: 't',
      z: '',
      name: '',
      port: '   ',
      captureFile: '  ',
    });
    expect(settings.port).toBe('/dev/serial0');
    expect(settings.captureFile).toBeUndefined();
  });
});

describe('truma-inetbox node', () => {
  it('opens the configured port on deploy', async () => {
    usePorts({ bytes: displayFrames() });
    await helper.load(registerTrumaInetbox, flow());
    await waitFor(() => ports.length > 0 || undefined);
    expect(ports[0]!.openOptions).toMatchObject({ path: '/dev/fake', baudRate: 9600 });
  });

  it('reports the panel values in its status once the bus talks', async () => {
    usePorts({ bytes: displayFrames() });
    await helper.load(registerTrumaInetbox, flow());
    const n1 = helper.getNode('n1');
    const statuses = trackStatus(n1);
    const status = await waitFor(() => statuses.find((s) => s.text?.includes('13.3V')));
    expect(status).toMatchObject({ fill: 'yellow', shape: 'dot' });
    expect(status.text).toContain('21.0°C');
  });

  it('goes green once a settings buffer has been seen', async () => {
    usePorts({ bytes: sessionBytes() });
    await helper.load(registerTrumaInetbox, flow());
    const n1 = helper.getNode('n1');
    const statuses = trackStatus(n1);
    const status = await waitFor(() => statuses.find((s) => s.fill === 'green'));
    expect(status.text).toContain('target 21.5');
  });

  it('emits the decoded state on output 1', async () => {
    // Paced delivery, so the test can attach its listener before the bytes
    // arrive; delivered in one burst the messages would precede it.
    usePorts({ bytes: sessionBytes(), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow());
    const messages = received(helper.getNode('state'));
    const msg = await waitFor(() =>
      messages.find(
        (m) => (m.payload as { meta?: { settingsKnown?: boolean } })?.meta?.settingsKnown,
      ),
    );
    expect(msg.topic).toBe('truma/state');
    const payload = msg.payload as {
      settings: Record<string, unknown>;
      display: Record<string, unknown>;
    };
    expect(payload.settings.targetTempRoom).toBe(21.5);
    expect(payload.settings.currentTempWater).toBe(19);
    expect(payload.display.voltage).toBe(13.3);
  });

  it('keeps settings and display apart, so their provenance stays clear', async () => {
    usePorts({ bytes: displayFrames(), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow());
    const messages = received(helper.getNode('state'));
    const msg = await waitFor(() => messages[0]);
    const payload = msg.payload as {
      settings: Record<string, unknown>;
      display: Record<string, unknown>;
      meta: Record<string, unknown>;
    };
    // Display frames arrived, but nothing acted as the iNet box, so the
    // settings are still unknown rather than guessed from the display.
    expect(payload.meta.settingsKnown).toBe(false);
    expect(payload.settings.targetTempRoom).toBeNull();
    expect(payload.display.targetTempRoom).toBe(21.5);
  });

  it('emits nothing on output 2 unless asked', async () => {
    usePorts({ bytes: sessionBytes(), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow());
    const states = received(helper.getNode('state'));
    const events = received(helper.getNode('events'));
    await waitFor(() => states.length > 0 || undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events).toEqual([]);
  });

  it('emits decoded events on output 2 when enabled', async () => {
    usePorts({ bytes: sessionBytes(), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow({ emitFrames: true }));
    const events = received(helper.getNode('events'));
    const msg = await waitFor(() =>
      events.find((m) => (m.payload as { kind?: string })?.kind === 'status-buffer'),
    );
    expect(msg.topic).toBe('truma/event');
  });

  it('answers an input message with the current state', async () => {
    usePorts({ bytes: sessionBytes(), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow({ emitOnChange: true, minIntervalMs: 100000 }));
    const n1 = helper.getNode('n1');
    const messages = received(helper.getNode('state'));
    await waitFor(() => (ports[0]?.pending ?? 1) === 0 || undefined);
    const before = messages.length;
    n1.receive({ topic: 'ask', payload: null });
    const msg = await waitFor(() => messages[before]);
    expect(msg.topic).toBe('truma/state');
    expect((msg.payload as { meta: { settingsKnown: boolean } }).meta.settingsKnown).toBe(true);
  });

  it('warns that something else is already answering as the iNet box', async () => {
    // The safety-relevant case: this node only listens, but the warning is how
    // the user learns not to let anything else transmit.
    usePorts({ bytes: sessionBytes(), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow());
    const n1 = helper.getNode('n1');
    const warnings: string[] = [];
    n1.on('call:warn', ((call: { args: unknown[] }) => {
      warnings.push(String(call.args[0]));
    }) as never);
    await waitFor(() => warnings.find((w) => w.includes('answering as the iNet box')));
  });

  it('reports a port that cannot be opened, and retries', async () => {
    usePorts({ openError: new Error('ENOENT: no such device') });
    await helper.load(registerTrumaInetbox, flow());
    const n1 = helper.getNode('n1');
    const errors: string[] = [];
    n1.on('call:error', ((call: { args: unknown[] }) => {
      errors.push(String(call.args[0]));
    }) as never);
    const statuses = trackStatus(n1);
    await waitFor(() => errors.find((e) => e.includes('no such device')));
    await waitFor(() => statuses.find((s) => s.fill === 'red' && s.text?.includes('retry in')));
  });

  it('releases the serial port when the flow is torn down', async () => {
    // The contract that matters on teardown: nothing is left holding the
    // device. inetbox.py opens it exclusively, so a leaked handle here would
    // stop that service from starting afterwards.
    usePorts({ bytes: displayFrames(), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow());
    await waitFor(() => (ports[0]?.isOpen ? true : undefined));
    await helper.unload();
    await waitFor(() => (ports[0]!.isOpen ? undefined : true));
    expect(ports[0]!.isOpen).toBe(false);
  });

  it('does not reconnect after being torn down', async () => {
    usePorts({ bytes: displayFrames(), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow());
    await waitFor(() => ports.length > 0 || undefined);
    await helper.unload();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ports).toHaveLength(1);
  });
});

/**
 * The lifecycle paths: reconnect, backoff, a close that lands mid-open, the
 * emit throttle, change-only emission, the capture file, and the two warnings
 * that only the absence of traffic can trigger.
 *
 * None of these had a test. Each mutation below survived the whole suite
 * before: never reconnecting, never doubling the backoff, dropping the
 * mid-open guard, ignoring minIntervalMs and emitOnChange, never opening the
 * capture file, and never issuing either warning. The timing knobs in the
 * flow definition exist so these can run in milliseconds.
 */
describe('truma-inetbox lifecycle', () => {
  const fast = { reconnectMinMs: 30, reconnectMaxMs: 60, watchdogIntervalMs: 40 };
  const repeat = (bytes: number[], n: number) => Array.from({ length: n }, () => bytes).flat();

  it('reopens the port after it closes underneath the node', async () => {
    usePorts({ bytes: displayFrames(), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow(fast));
    await waitFor(() => (ports[0]?.isOpen ? true : undefined));
    ports[0]!.disconnect();
    await waitFor(() => (ports.length >= 2 && ports[1]!.isOpen ? true : undefined));
    expect(ports[0]!.isOpen).toBe(false);
    expect(ports[1]!.isOpen).toBe(true);
  });

  it('backs off between failed opens rather than hammering the device', async () => {
    // With min 40 ms and max 160 ms the waits run 40, 80, 160, 160, ... so a
    // second of trying yields about seven attempts. Retrying every 40 ms
    // would yield around twenty-five.
    usePorts({ openError: new Error('EBUSY') });
    await helper.load(
      registerTrumaInetbox,
      flow({ reconnectMinMs: 40, reconnectMaxMs: 160, watchdogIntervalMs: 1000 }),
    );
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(ports.length).toBeGreaterThanOrEqual(4);
    expect(ports.length).toBeLessThanOrEqual(10);
  });

  it('releases a port whose open completes after the node was torn down', async () => {
    // The redeploy-mid-open case. Before the fix the orphaned port stayed
    // open for good and every later deploy failed to get the device.
    usePorts({ bytes: displayFrames(), chunking: 8, intervalMs: 1, openDelayMs: 80 });
    await helper.load(registerTrumaInetbox, flow(fast));
    await waitFor(() => (ports.length > 0 ? true : undefined));
    expect(ports[0]!.isOpen).toBe(false);
    await helper.unload();
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(ports[0]!.isOpen).toBe(false);
    expect(ports).toHaveLength(1);
  });

  it('never emits more often than minIntervalMs', async () => {
    usePorts({ bytes: sessionBytes(), chunking: 8, intervalMs: 1 });
    await helper.load(
      registerTrumaInetbox,
      flow({ ...fast, minIntervalMs: 400, emitOnChange: false }),
    );
    const messages = received(helper.getNode('state'));
    await waitFor(() => messages[0]);
    await new Promise((resolve) => setTimeout(resolve, 250));
    // Dozens of frames arrived in that window; one emission is allowed.
    expect(messages).toHaveLength(1);
    await waitFor(() => messages[1], 1500);
  });

  it('emits only on change when asked to', async () => {
    // The same three display frames six times over: three changes, then none.
    usePorts({ bytes: repeat(displayFrames(), 6), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow({ ...fast, emitOnChange: true }));
    const messages = received(helper.getNode('state'));
    await waitFor(() => (ports[0]?.pending === 0 ? true : undefined));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(messages.length).toBeGreaterThanOrEqual(1);
    expect(messages.length).toBeLessThanOrEqual(3);
  });

  it('emits every time when change-only emission is off', async () => {
    usePorts({ bytes: repeat(displayFrames(), 6), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow({ ...fast, emitOnChange: false }));
    const messages = received(helper.getNode('state'));
    await waitFor(() => (ports[0]?.pending === 0 ? true : undefined));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(messages.length).toBeGreaterThan(3);
  });

  it('records the raw traffic to the capture file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'truma-node-'));
    const captureFile = join(dir, 'flow.lin');
    usePorts({ bytes: displayFrames(), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow({ ...fast, captureFile }));
    await waitFor(() => (ports[0]?.pending === 0 ? true : undefined));
    await helper.unload();
    const text = readFileSync(captureFile, 'utf8');
    expect(text.startsWith('#!truma-capture')).toBe(true);
    expect(text).toContain('mode: passive');
    expect(text).toMatch(/^\S+ < 00 55/m);
  });

  it('does not reopen a failed capture file on reconnect, which would truncate it', async () => {
    // The directory does not exist, so the stream fails. Then the directory
    // appears and the port reconnects. Before the fix a fresh writer opened
    // the path with O_TRUNC; the file must not be created now.
    const dir = join(mkdtempSync(join(tmpdir(), 'truma-node-')), 'missing');
    const captureFile = join(dir, 'flow.lin');
    usePorts({ bytes: displayFrames(), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow({ ...fast, captureFile }));
    const n1 = helper.getNode('n1');
    const errors: string[] = [];
    n1.on('call:error', ((call: { args: unknown[] }) => {
      errors.push(String(call.args[0]));
    }) as never);
    await waitFor(() => errors.find((e) => e.includes('capture to')));
    mkdirSync(dir, { recursive: true });
    ports[0]!.disconnect();
    await waitFor(() => (ports.length >= 2 && ports[1]!.isOpen ? true : undefined));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(existsSync(captureFile)).toBe(false);
  });

  it('warns when frames arrive but nothing ever polls the iNet box', async () => {
    usePorts({ bytes: repeat(displayFrames(), 25), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow(fast));
    const n1 = helper.getNode('n1');
    const warnings: string[] = [];
    n1.on('call:warn', ((call: { args: unknown[] }) => {
      warnings.push(String(call.args[0]));
    }) as never);
    await waitFor(() => warnings.find((w) => w.includes('no 0x3C poll')));
  });

  it('turns the status red when the bus goes silent', async () => {
    usePorts({ bytes: displayFrames(), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow({ ...fast, silenceWarnMs: 120 }));
    const statuses = trackStatus(helper.getNode('n1'));
    await waitFor(() => statuses.find((s) => s.fill === 'red' && s.text?.includes('silent for')));
  });
});

describe('parseInput', () => {
  it('treats an empty or "get" payload as a state request', () => {
    for (const p of [undefined, null, '', true, 'get', 'state', { command: 'get' }]) {
      expect(parseInput(p)).toEqual({ kind: 'get' });
    }
  });

  it('recognises the command forms', () => {
    expect(parseInput('enable-tx')).toEqual({ kind: 'enable-tx' });
    expect(parseInput({ command: 'enable-tx' })).toEqual({ kind: 'enable-tx' });
    expect(parseInput({ heating: { mode: 'eco', target: 19 } })).toEqual({
      kind: 'command',
      intent: { heating: { mode: 'eco', target: 19 } },
    });
    expect(parseInput({ ac: { mode: 'vent' } })).toEqual({
      kind: 'command',
      intent: { ac: { mode: 'vent' } },
    });
  });

  it('takes a setpoint to remember, which is not a command', () => {
    expect(parseInput({ remember: { heating: { target: 23 } } })).toEqual({
      kind: 'remember',
      remember: { heating: { target: 23 } },
    });
    expect(parseInput({ remember: { ac: { target: 24.4 } } })).toEqual({
      kind: 'remember',
      remember: { ac: { target: 24 } },
    });
    expect(parseInput({ remember: { heating: { target: 3 } } })).toMatchObject({
      kind: 'invalid',
      error: expect.stringContaining('5 to 30'),
    });
    expect(parseInput({ remember: {} })).toMatchObject({ kind: 'invalid' });
  });

  it('takes a clock write, which stands on its own', () => {
    expect(parseInput({ clock: 'now' })).toEqual({ kind: 'clock', clock: 'now' });
    expect(parseInput({ clock: '14:05' })).toEqual({
      kind: 'clock',
      clock: { hours: 14, minutes: 5, seconds: 0 },
    });
    expect(parseInput({ clock: '14:05:30' })).toEqual({
      kind: 'clock',
      clock: { hours: 14, minutes: 5, seconds: 30 },
    });
    expect(parseInput({ clock: '25:00' })).toMatchObject({
      kind: 'invalid',
      error: expect.stringContaining('not a time of day'),
    });
    expect(parseInput({ clock: true })).toMatchObject({ kind: 'invalid' });
    // Not merged with a setpoint, so it cannot ride in the same message.
    expect(parseInput({ clock: 'now', heating: { on: true } })).toMatchObject({
      kind: 'invalid',
      error: expect.stringContaining('heating'),
    });
  });

  it('refuses anything it does not understand, with a reason', () => {
    expect(parseInput('warmer')).toMatchObject({
      kind: 'invalid',
      error: expect.stringContaining('{"heating":'),
    });
    expect(parseInput(42)).toMatchObject({ kind: 'invalid' });
    expect(parseInput({ command: 'reboot' })).toMatchObject({ kind: 'invalid' });
    expect(parseInput({ temperature: 19 })).toMatchObject({
      kind: 'invalid',
      error: expect.stringContaining('temperature'),
    });
    expect(parseInput({ heating: { mode: 'eco' }, extra: 1 })).toMatchObject({
      kind: 'invalid',
      error: expect.stringContaining('extra'),
    });
    expect(parseInput({ ac: 'cool' })).toMatchObject({
      kind: 'invalid',
      error: expect.stringContaining('ac must'),
    });
    // The planner's own field names are not a second vocabulary.
    expect(parseInput({ heatingMode: 'eco', targetTempRoom: 19 })).toMatchObject({
      kind: 'invalid',
      error: expect.stringContaining('heatingMode'),
    });
  });
});

describe('readSettings modes', () => {
  it('defaults to passive and falls back to dry-run for an unconfirmed active', () => {
    const base = { id: 'x', type: 'truma-inetbox', z: '', name: '' };
    expect(readSettings(base)).toMatchObject({ mode: 'passive', effectiveMode: 'passive' });
    expect(readSettings({ ...base, mode: 'active' })).toMatchObject({
      mode: 'active',
      effectiveMode: 'dry-run',
    });
    expect(readSettings({ ...base, mode: 'active', confirmActive: true })).toMatchObject({
      effectiveMode: 'active',
    });
    expect(readSettings({ ...base, mode: 'active', confirmActive: 'true' })).toMatchObject({
      effectiveMode: 'active',
    });
    expect(readSettings({ ...base, mode: 'dry-run' })).toMatchObject({ effectiveMode: 'dry-run' });
    expect(readSettings({ ...base, mode: 'loud' })).toMatchObject({ effectiveMode: 'passive' });
  });

  it('keeps heating and air conditioning exclusive unless told otherwise', () => {
    const base = { id: 'x', type: 'truma-inetbox', z: '', name: '' };
    expect(readSettings(base).exclusivity).toBe(true);
    expect(readSettings({ ...base, exclusivity: false }).exclusivity).toBe(false);
    expect(readSettings({ ...base, exclusivity: 'false' }).exclusivity).toBe(false);
  });
});

describe('truma-inetbox node in dry-run and active modes', () => {
  function useWritable(fake: FakePortOptions) {
    const made = fakeWritablePortFactory(fake);
    setWritablePortFactory(made.factory);
    return made.ports;
  }
  const fast = {
    reconnectMinMs: 30,
    reconnectMaxMs: 60,
    watchdogIntervalMs: 100,
    listenMs: 200,
    minIntervalMs: 0,
  };
  const repeat = (bytes: number[], n: number) => Array.from({ length: n }, () => bytes).flat();

  it('refuses a command in passive mode with an error on the input and a verdict on output 3', async () => {
    usePorts({ bytes: displayFrames(), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow(fast));
    const n1 = helper.getNode('n1');
    const commands = received(helper.getNode('commands'));
    const errors: string[] = [];
    n1.on('call:error', ((call: { args: unknown[] }) =>
      errors.push(String(call.args[0]))) as never);
    // Tagged the way an adapter tags its intents, so the verdict can be
    // recognised as its own and the change it is showing taken back.
    n1.receive({ payload: { heating: { mode: 'eco' } }, _trumaVictron: { node: 'v1', seq: 3 } });
    await waitFor(() => errors.find((e) => e.includes('passive mode')));
    await waitFor(() => commands[0]);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      topic: 'truma/command',
      _trumaVictron: { node: 'v1', seq: 3 },
      payload: {
        phase: 'rejected',
        terminal: true,
        ok: false,
        counters: [],
        requested: { heating: { mode: 'eco' } },
        intent: { heating: { mode: 'eco' } },
      },
    });
    expect(String((commands[0]!.payload as { detail: string }).detail)).toContain('passive mode');
  });

  it('refuses a clock write in passive mode the same way, with the time it would have sent', async () => {
    usePorts({ bytes: displayFrames(), chunking: 8, intervalMs: 1 });
    await helper.load(registerTrumaInetbox, flow(fast));
    const n1 = helper.getNode('n1');
    const commands = received(helper.getNode('commands'));
    const errors: string[] = [];
    n1.on('call:error', ((call: { args: unknown[] }) =>
      errors.push(String(call.args[0]))) as never);
    n1.receive({ payload: { clock: 'now' }, tag: 'sync' });
    await waitFor(() => errors.find((e) => e.includes('passive mode')));
    await waitFor(() => commands[0]);
    expect(commands[0]).toMatchObject({
      topic: 'truma/command',
      tag: 'sync',
      payload: {
        phase: 'rejected',
        terminal: true,
        ok: false,
        counters: [],
        requested: { clock: 'now' },
        clock: {
          hours: expect.any(Number),
          minutes: expect.any(Number),
          seconds: expect.any(Number),
        },
      },
    });
    expect(commands[0]!.payload).not.toHaveProperty('intent');
  });

  it('runs an unconfirmed active node as dry-run, and says so', async () => {
    // Unanswered data-pending polls between the display frames: the bus is
    // empty of iNet boxes, so the guard passes and the status shows the mode.
    const rw = useWritable({
      bytes: repeat([...displayFrames(), ...wireHeader(LIN_ID.DATA_PENDING)], 5),
      chunking: 8,
      intervalMs: 1,
    });
    await helper.load(registerTrumaInetbox, flow({ ...fast, mode: 'active' }));
    const statuses = trackStatus(helper.getNode('n1'));
    await waitFor(() => (rw[0]?.isOpen ? true : undefined));
    // The status names the mode actually running, and nothing is ever written.
    await waitFor(() => statuses.find((s) => s.text?.includes('dry-run')));
    await waitFor(() => (rw[0]!.pending === 0 ? true : undefined));
    expect(rw[0]!.written).toEqual([]);
  });

  it('as the iNet box, carries a command from a flow through to confirmation', async () => {
    const rw = useWritable({ bytes: [] });
    await helper.load(registerTrumaInetbox, flow({ ...fast, mode: 'active', confirmActive: true }));
    const n1 = helper.getNode('n1');
    const commands = received(helper.getNode('commands'));
    const states = received(helper.getNode('state'));
    const statuses = trackStatus(n1);
    await waitFor(() => (rw[0]?.isOpen ? true : undefined));
    const port = rw[0] as FakeWritablePort;
    const master = new ScriptedMaster(port);

    // The guard listens: polls go unanswered, nothing else answers.
    await waitFor(() => statuses.find((s) => s.text?.includes('listening')));
    for (let i = 0; i < 4; i++) {
      await master.poll18();
      await master.display();
    }
    await new Promise((r) => setTimeout(r, 600));
    expect(toHexBytes((await master.poll18())!)).toBe('fe ff ff ff ff ff ff ff 28');

    // The CP Plus pushes its settings; now a command can be merged into them.
    expect(toHexBytes((await master.pushSettings())!)).toBe('03 01 fb ff ff ff ff ff 00');
    n1.receive({
      payload: { heating: { on: true, target: 19 }, water: { mode: 'eco' } },
      tag: 'from-flow',
    });
    await waitFor(() => commands.find((m) => (m.payload as { phase: string }).phase === 'planned'));
    expect(commands[0]).toMatchObject({ topic: 'truma/command', tag: 'from-flow' });
    const planned = commands[0]!.payload as Record<string, unknown>;
    // What was asked, both as sent and as resolved: "on" kept the eco the
    // heater was already running in, and the policy added nothing, since
    // no air conditioner had reported in.
    expect(planned.requested).toEqual({
      heating: { on: true, target: 19 },
      water: { mode: 'eco' },
    });
    // The intent as the node holds it: the whole of what is asked, mode resolved.
    expect(planned.intent).toEqual({
      heating: { on: true, mode: 'eco', target: 19 },
      water: { mode: 'eco' },
    });
    expect(planned.effective).toEqual({
      heatingMode: 'eco',
      targetTempRoom: 19,
      targetTempWater: 'eco',
    });
    expect(planned).toMatchObject({ applied: [], terminal: false, ok: null });
    // And the state shows the command as pending meanwhile.
    const pendingState = states.findLast(
      (m) => (m.payload as { control: { pending: unknown } }).control.pending !== null,
    );
    expect(pendingState).toBeDefined();
    expect(
      (pendingState!.payload as { control: { pending: { intent: unknown } } }).control.pending,
    ).toMatchObject({ intent: { heating: { on: true, target: 19 } } });

    expect(toHexBytes((await master.poll18())!)).toBe('ff ff ff ff ff ff ff ff 27');
    for (let k = 0; k < 4; k++) {
      const frames = await master.requestUpload();
      expect(frames, `buffer ${k}`).toHaveLength(7);
    }
    for (let c = 1; c <= 4; c++) await master.acknowledge(c);
    await master.pushSettings({
      target_temp_room: tempToCode(19),
      heating_mode: 1,
      target_temp_water: tempToCode(40),
    });
    await waitFor(() =>
      commands.find((m) => (m.payload as { phase: string }).phase === 'confirmed'),
    );
    const phases = commands.map((m) => (m.payload as { phase: string }).phase);
    expect(phases).toContain('uploading');
    expect(phases).toContain('awaiting-ack');
    expect(phases).toContain('acked');
    expect(phases.at(-1)).toBe('confirmed');
    expect(commands.at(-1)!.payload).toMatchObject({ terminal: true, ok: true });
    expect(statuses.some((s) => s.text?.includes('active'))).toBe(true);
    // Once confirmed, nothing is pending and the control view shows the result.
    await waitFor(() => {
      const last = states.at(-1)!.payload as {
        control: { pending: unknown; heating: { on: boolean; target: number } };
      };
      return last.control.pending === null && last.control.heating.on ? true : undefined;
    });
    const control = (states.at(-1)!.payload as { control: { heating: unknown; water: unknown } })
      .control;
    expect(control.heating).toMatchObject({ on: true, mode: 'eco', target: 19 });
    expect(control.water).toMatchObject({ mode: 'eco', target: 40 });
  }, 15_000);

  /**
   * A worker client that keeps the node's commands from the n-th on until
   * released, in order - a slow IPC queue, which only the forked worker has
   * and the in-process one does not. Everything else passes at once.
   */
  function holdCommandsFrom(n: number) {
    const held: (() => void)[] = [];
    let holding = false;
    class HoldingWorkerClient extends LocalWorkerClient {
      override send(message: Parameters<LocalWorkerClient['send']>[0]): void {
        if (message.type === 'command' && message.id.endsWith(`-${n}`)) holding = true;
        if (holding && message.type === 'command') held.push(() => super.send(message));
        else super.send(message);
      }
    }
    setWorkerClientFactory(() => new HoldingWorkerClient());
    return {
      held: () => held.length,
      release: () => {
        holding = false;
        for (const send of held.splice(0)) send();
      },
      restore: () => setWorkerClientFactory(() => new LocalWorkerClient()),
    };
  }

  /** A CP Plus that has let the guard pass and pushed its settings, heating off. */
  async function activeMaster(
    settingsOverrides: Record<string, number>,
    fake: FakePortOptions = { bytes: [] },
  ) {
    const rw = useWritable(fake);
    await helper.load(registerTrumaInetbox, flow({ ...fast, mode: 'active', confirmActive: true }));
    const n1 = helper.getNode('n1');
    const commands = received(helper.getNode('commands'));
    const states = received(helper.getNode('state'));
    const statuses = trackStatus(n1);
    await waitFor(() => (rw[0]?.isOpen ? true : undefined));
    const master = new ScriptedMaster(rw[0] as FakeWritablePort);
    await waitFor(() => statuses.find((s) => s.text?.includes('listening')));
    for (let i = 0; i < 4; i++) {
      await master.poll18();
      await master.display();
    }
    await new Promise((r) => setTimeout(r, 600));
    expect(toHexBytes((await master.poll18())!)).toBe('fe ff ff ff ff ff ff ff 28');
    await master.pushSettings(settingsOverrides);
    const phase = (m: Record<string, unknown>) => (m.payload as { phase: string }).phase;
    const byTag = (tag: string) => commands.filter((m) => m.tag === tag).map(phase);
    const lastByTag = (tag: string) =>
      commands.filter((m) => m.tag === tag).at(-1)!.payload as Record<string, unknown>;
    type Control = { pending: { intent: unknown } | null; heating: Record<string, unknown> };
    const control = () => (states.at(-1)!.payload as { control: Control }).control;
    const pendingIs = (intent: unknown) =>
      waitFor(() =>
        control().pending !== null &&
        JSON.stringify(control().pending!.intent) === JSON.stringify(intent)
          ? true
          : undefined,
      );
    const uploadAndConfirm = async (push: Record<string, number>) => {
      expect(toHexBytes((await master.poll18())!)).toBe('ff ff ff ff ff ff ff ff 27');
      for (let k = 0; k < 4; k++) {
        expect(await master.requestUpload(), `buffer ${k}`).toHaveLength(7);
      }
      for (let c = 1; c <= 4; c++) await master.acknowledge(c);
      await master.pushSettings(push);
    };
    return {
      n1,
      commands,
      states,
      master,
      port: rw[0] as FakeWritablePort,
      phase,
      byTag,
      lastByTag,
      control,
      pendingIs,
      uploadAndConfirm,
    };
  }

  it('one desired state: three moves in quick succession become one command', async () => {
    // Fan to High, 22 on the dial, the switch on: one thing, three moves,
    // faster than the CP Plus asks for the upload. Each request is laid over
    // the one pending, so the worker sees one command that carries all three.
    // The two it replaced are over, in the worker's words; what they asked
    // for is in the third, and the control view shows the whole of it.
    const m = await activeMaster({ heating_mode: 0, target_temp_room: 0 });
    // The order things reach the outputs in: the state carrying a newer
    // command as pending must come before the verdict on the one it replaces,
    // or an adapter would take its change back for a moment.
    const timeline: string[] = [];
    helper.getNode('state').on('input', ((msg: Record<string, unknown>) => {
      const pending = (msg.payload as { control: { pending: { id: string } | null } }).control
        .pending;
      timeline.push(`state pending ${pending?.id.replace(/^.*-/, '') ?? 'none'}`);
    }) as never);
    helper.getNode('commands').on('input', ((msg: Record<string, unknown>) => {
      timeline.push(`${String(msg.tag)} ${(msg.payload as { phase: string }).phase}`);
    }) as never);
    m.n1.receive({ payload: { heating: { mode: 'high' } }, tag: 'first' });
    m.n1.receive({ payload: { heating: { target: 22 } }, tag: 'second' });
    m.n1.receive({ payload: { heating: { on: true } }, tag: 'third' });
    await waitFor(() => (m.byTag('second').includes('cancelled') ? true : undefined));
    expect(m.byTag('first')).toEqual(['planned', 'cancelled']);
    expect(m.byTag('second')).toEqual(['planned', 'cancelled']);
    expect(m.byTag('third')).toEqual(['planned']);
    // Each names the command that took its place, so a flow can follow it.
    expect(m.lastByTag('first')).toMatchObject({
      terminal: true,
      ok: false,
      detail: 'replaced by a newer command',
      replacedBy: expect.stringMatching(/-2$/),
    });
    expect(m.lastByTag('second')).toMatchObject({
      terminal: true,
      ok: false,
      detail: 'replaced by a newer command',
      replacedBy: expect.stringMatching(/-3$/),
    });
    // The third is the whole of it: the first's High kept under the second's
    // 22, the mode the third's "on" would otherwise have reset to eco.
    expect(m.lastByTag('third')).toMatchObject({
      intent: { heating: { on: true, mode: 'high', target: 22 } },
      effective: { heatingMode: 'high', targetTempRoom: 22 },
    });
    expect(timeline.indexOf('state pending 2')).toBeLessThan(timeline.indexOf('first cancelled'));
    expect(timeline.indexOf('state pending 3')).toBeLessThan(timeline.indexOf('second cancelled'));
    // The control view shows it as pending, over the bus's values, which no
    // request touches.
    await m.pendingIs({ heating: { on: true, mode: 'high', target: 22 } });
    expect(m.control().heating).toMatchObject({ on: false, target: null });

    // One upload sequence; the confirming push proves the bytes: high, 22.
    await m.uploadAndConfirm({ target_temp_room: tempToCode(22), heating_mode: 10 });
    await waitFor(() => (m.byTag('third').at(-1) === 'confirmed' ? true : undefined));
    expect(m.lastByTag('third')).toMatchObject({ terminal: true, ok: true });
    // The replaced requests hear nothing more.
    expect(m.byTag('first')).toEqual(['planned', 'cancelled']);
    expect(m.byTag('second')).toEqual(['planned', 'cancelled']);
    await waitFor(() =>
      m.control().pending === null && m.control().heating.on ? true : undefined,
    );
    expect(m.control().heating).toMatchObject({ on: true, mode: 'high', target: 22 });
  }, 15_000);

  it('sends boost as high while the room is not 10 °C below the target, and says so', async () => {
    // The fixture's CP Plus reports the room at 21 °C; the heating is off and
    // the node's default target is 18. Boost from the GX would be taken by
    // the panel and dropped again forty seconds later - so high goes up.
    const m = await activeMaster({ heating_mode: 0, target_temp_room: 0 });
    const logs: string[] = [];
    m.n1.on('call:log', ((call: { args: unknown[] }) => logs.push(String(call.args[0]))) as never);
    m.n1.receive({ payload: { heating: { mode: 'boost' } }, tag: 'boost' });
    await waitFor(() => (m.byTag('boost').length > 0 ? true : undefined));
    expect(m.lastByTag('boost')).toMatchObject({
      requested: { heating: { mode: 'boost' } },
      intent: { heating: { on: true, mode: 'high', target: 18 } },
      effective: { heatingMode: 'high', targetTempRoom: 18 },
    });
    expect(logs.some((l) => l.includes('boost asked for, high sent'))).toBe(true);
    expect((m.lastByTag('boost') as { applied: string[] }).applied).toEqual([
      expect.stringContaining('boost asked for, high sent'),
    ]);
    await m.pendingIs({ heating: { on: true, mode: 'high', target: 18 } });
    // The dial moves while it waits: high at 20 takes its place, carrying
    // the high the boost became. The boost request is over; the tile that
    // showed boost settles on what the pending command projects.
    m.n1.receive({ payload: { heating: { target: 20 } }, tag: 'second' });
    await waitFor(() => (m.byTag('boost').includes('cancelled') ? true : undefined));
    expect(m.byTag('boost')).toEqual(['planned', 'cancelled']);
    await m.pendingIs({ heating: { on: true, mode: 'high', target: 20 } });
    await m.uploadAndConfirm({ target_temp_room: tempToCode(20), heating_mode: 10 });
    await waitFor(() => (m.byTag('second').at(-1) === 'confirmed' ? true : undefined));
    expect((m.lastByTag('boost') as { applied: string[] }).applied).toEqual([
      expect.stringContaining('boost asked for, high sent'),
    ]);
    // The paper trail, at the default log level: what was asked and written,
    // what became of it, and what the panel then reported - with the command
    // in flight named, so the change is not mistaken for the panel's own.
    const trail = (re: RegExp) => logs.some((l) => re.test(l));
    expect(
      trail(/^command \S+ from flow: heating boost → writing heating high 18 °C \(boost asked for/),
    ).toBe(true);
    expect(trail(/^command \S+ from flow: heating 20 °C → writing heating high 20 °C$/)).toBe(true);
    expect(trail(/^command \S+ cancelled after [\d.]+s: replaced by a newer command$/)).toBe(true);
    // The change is named with the command it belongs to - still in flight,
    // or just confirmed on the very push that carries it, whichever the
    // worker reported first - rather than left to look like the panel's own.
    expect(
      trail(
        /^CP Plus: heating off → high, room target off → 20 °C \(command \S+ (in flight|confirmed)\)$/,
      ),
    ).toBe(true);
    // The note is part of the command's line, not a line of its own.
    expect(logs.filter((l) => l.startsWith('boost asked for'))).toEqual([]);
    expect(trail(/^command \S+ confirmed after [\d.]+s: the CP Plus now reports/)).toBe(true);
    // And nothing about the phases in between.
    expect(trail(/uploading|awaiting-ack|acked/)).toBe(false);
  }, 15_000);

  it('switches the AC on at the default setpoint when nothing has named one', async () => {
    // A fresh node has no AC setpoint from a UI or from the unit; the switch-on
    // must still carry one, or the upload would ask for 0 °C.
    const m = await activeMaster({ heating_mode: 0, target_temp_room: 0 });
    const nextTarget = () =>
      (m.control() as unknown as { ac: { nextTarget: number } }).ac.nextTarget;
    expect(nextTarget()).toBe(25);
    // The Aventa parks its last setpoint in frame 0x17 while off - seen on
    // the real bus as "AC off, fan low, target 22 °C" thirty seconds after a
    // restart. That is the unit's memory, not a choice made here: the default
    // stands, and the tiles keep showing it.
    await m.master.frame(LIN_ID.AC_STATUS, [0x9a, 0x0b, 0x86, 0x0b, 0x71, 0x00, 0x00, 0xff]);
    await new Promise((r) => setTimeout(r, 100));
    expect(nextTarget()).toBe(25);
    m.n1.receive({ payload: { ac: { on: true } }, tag: 'ac' });
    await waitFor(() => (m.byTag('ac').length > 0 ? true : undefined));
    expect(m.lastByTag('ac')).toMatchObject({
      requested: { ac: { on: true } },
      intent: { ac: { on: true, mode: 'auto', target: 25 } },
    });
    // A parked setpoint that then changes was somebody at the panel: that counts.
    await m.master.frame(LIN_ID.AC_STATUS, [0x9a, 0x0b, 0x9a, 0x0b, 0x71, 0x00, 0x00, 0xff]);
    await waitFor(() => (nextTarget() === 24 ? true : undefined));
  }, 15_000);

  it('takes the setpoint an appliance is running at as the next one, from the first report', async () => {
    // Cooling at 22 when Node-RED starts: that 22 is a live choice, and the
    // next switch-on should go back to it, not to the editor's default.
    const m = await activeMaster({ heating_mode: 0, target_temp_room: 0 });
    await m.master.frame(LIN_ID.AC_STATUS, [0x9a, 0x0b, 0x86, 0x0b, 0x71, 0x05, 0x00, 0xff]);
    await waitFor(() =>
      (m.control() as unknown as { ac: { nextTarget: number } }).ac.nextTarget === 22
        ? true
        : undefined,
    );
  }, 15_000);

  it('sets the clock on request, and reports the verdict with the time it sent', async () => {
    const m = await activeMaster({ heating_mode: 0, target_temp_room: 0 });
    // The panel has pushed its settings but not its clock: refused by the
    // worker, and the refusal is a verdict like any other.
    m.n1.receive({ payload: { clock: '09:07' }, tag: 'early' });
    await waitFor(() => (m.byTag('early').length > 0 ? true : undefined));
    expect(m.lastByTag('early')).toMatchObject({
      phase: 'failed',
      terminal: true,
      ok: false,
      clock: { hours: 9, minutes: 7, seconds: 0 },
      detail: expect.stringContaining('clock'),
    });

    await m.master.download(COMMAND_TIME.cid, 0, timePayload(14, 5, 30));
    m.n1.receive({ payload: { clock: '09:07:05' }, tag: 'clock' });
    await waitFor(() => (m.byTag('clock').length > 0 ? true : undefined));
    expect(m.byTag('clock')).toEqual(['planned']);
    // Not a setpoint: nothing is pending in the control view.
    expect(m.control().pending).toBeNull();
    expect(toHexBytes((await m.master.poll18())!)).toBe('ff ff ff ff ff ff ff ff 27');
    const frames = await m.master.requestUpload();
    expect(frames).toHaveLength(7);
    // Frame 0x22 carries the buffer's length, cid and counter: 10 bytes under 0x14, counter 1.
    expect(toHexBytes(frames[2]!)).toContain(' 0a 14 01 ');
    // Frame 0x23 carries the first six payload bytes: the time sent, then the push's own bytes.
    expect(toHexBytes(frames[3]!)).toMatch(/^03 23 09 07 05 00 00 00 /);
    await m.master.acknowledge(1);
    await waitFor(() => (m.byTag('clock').at(-1) === 'acked' ? true : undefined));
    // The panel's next clock push, reading what was sent plus the moment since, confirms it.
    await m.master.download(COMMAND_TIME.cid, 0, timePayload(9, 7, 6));
    await waitFor(() => (m.byTag('clock').at(-1) === 'confirmed' ? true : undefined));
    expect(m.lastByTag('clock')).toMatchObject({
      requested: { clock: '09:07:05' },
      clock: { hours: 9, minutes: 7, seconds: 5 },
      counters: [1],
      terminal: true,
      ok: true,
    });
    expect(m.lastByTag('clock')).not.toHaveProperty('intent');
  }, 15_000);

  it('a refused command changes nothing for the one before it', async () => {
    // High, then 22: the first is over, the second pending. Then a request the
    // worker refuses - heating and air conditioning in one, with no AC frame
    // seen. It ends failed, alone; the second goes on and is confirmed.
    const m = await activeMaster({ heating_mode: 0, target_temp_room: 0 });
    m.n1.receive({ payload: { heating: { mode: 'high' } }, tag: 'first' });
    m.n1.receive({ payload: { heating: { target: 22 } }, tag: 'second' });
    await waitFor(() => (m.byTag('first').includes('cancelled') ? true : undefined));
    m.n1.receive({ payload: { heating: { target: 22 }, ac: { mode: 'vent' } }, tag: 'third' });
    await waitFor(() => (m.byTag('third').length > 0 ? true : undefined));
    expect(m.byTag('third')).toEqual(['failed']);
    expect(m.lastByTag('third')).toMatchObject({ terminal: true, ok: false });
    expect(m.byTag('second')).toEqual(['planned']);
    await m.pendingIs({ heating: { on: true, mode: 'high', target: 22 } });
    await m.uploadAndConfirm({ target_temp_room: tempToCode(22), heating_mode: 10 });
    await waitFor(() => (m.byTag('second').at(-1) === 'confirmed' ? true : undefined));
    expect(m.byTag('first')).toEqual(['planned', 'cancelled']);
  }, 15_000);

  it('a request still on its way to the worker when the pending one is confirmed is answered too', async () => {
    // The third request sits in the pipe to the worker while the second is
    // confirmed; the worker then refuses it. Each has its own answer, and
    // nothing is left pending.
    const hold = holdCommandsFrom(3);
    try {
      const m = await activeMaster({ heating_mode: 0, target_temp_room: 0 });
      m.n1.receive({ payload: { heating: { mode: 'high' } }, tag: 'first' });
      m.n1.receive({ payload: { heating: { target: 22 } }, tag: 'second' });
      await waitFor(() => (m.byTag('first').includes('cancelled') ? true : undefined));
      m.n1.receive({ payload: { heating: { target: 22 }, ac: { mode: 'vent' } }, tag: 'third' });
      expect(hold.held()).toBe(1);
      await m.uploadAndConfirm({ target_temp_room: tempToCode(22), heating_mode: 10 });
      await waitFor(() => (m.byTag('second').at(-1) === 'confirmed' ? true : undefined));
      expect(m.byTag('third')).toEqual([]);
      hold.release();
      await waitFor(() => (m.byTag('third').length > 0 ? true : undefined));
      expect(m.byTag('third')).toEqual(['failed']);
      await waitFor(() => (m.control().pending === null ? true : undefined));
    } finally {
      hold.restore();
    }
  }, 15_000);

  it('a refusal between two requests changes nothing for the one after it', async () => {
    // High, 22; then air conditioning with heating (refused: no AC frame) and
    // high at 22 again, both on their way to the worker together. The worker
    // refuses the third and takes the fourth, which replaces the second.
    const hold = holdCommandsFrom(3);
    try {
      const m = await activeMaster({ heating_mode: 0, target_temp_room: 0 });
      m.n1.receive({ payload: { heating: { mode: 'high' } }, tag: 'first' });
      m.n1.receive({ payload: { heating: { target: 22 } }, tag: 'second' });
      await waitFor(() => (m.byTag('first').includes('cancelled') ? true : undefined));
      m.n1.receive({ payload: { heating: { target: 22 }, ac: { mode: 'vent' } }, tag: 'third' });
      m.n1.receive({ payload: { heating: { mode: 'high', target: 22 } }, tag: 'fourth' });
      expect(hold.held()).toBe(2);
      hold.release();
      await waitFor(() => (m.byTag('fourth').includes('planned') ? true : undefined));
      expect(m.byTag('third')).toEqual(['failed']);
      expect(m.byTag('second')).toEqual(['planned', 'cancelled']);
      expect(m.lastByTag('fourth')).toMatchObject({
        intent: { heating: { on: true, mode: 'high', target: 22 } },
      });
      await m.uploadAndConfirm({ target_temp_room: tempToCode(22), heating_mode: 10 });
      await waitFor(() => (m.byTag('fourth').at(-1) === 'confirmed' ? true : undefined));
    } finally {
      hold.restore();
    }
  }, 15_000);

  it('a command ended by the guard while its successor is unanswered still ends every request', async () => {
    // The second is pending and the third on its way when an echo comes back
    // wrong and the guard stops transmitting: the worker fails the second,
    // then refuses the third. Every request has a terminal verdict and
    // nothing is left pending.
    const hold = holdCommandsFrom(3);
    const fake: FakePortOptions = { bytes: [] };
    try {
      const m = await activeMaster({ heating_mode: 0, target_temp_room: 0 }, fake);
      m.n1.receive({ payload: { heating: { mode: 'high' } }, tag: 'first' });
      m.n1.receive({ payload: { heating: { target: 22 } }, tag: 'second' });
      await waitFor(() => (m.byTag('first').includes('cancelled') ? true : undefined));
      m.n1.receive({ payload: { heating: { target: 22 }, ac: { mode: 'vent' } }, tag: 'third' });
      expect(hold.held()).toBe(1);
      fake.corruptEchoByte = 0;
      await m.master.poll18();
      await waitFor(() => (m.byTag('second').includes('failed') ? true : undefined));
      hold.release();
      await waitFor(() => (m.byTag('third').length > 0 ? true : undefined));
      expect(m.byTag('third')).toEqual(['failed']);
      expect(m.byTag('second')).toEqual(['planned', 'failed']);
      for (const tag of ['first', 'second', 'third'])
        expect(m.lastByTag(tag)).toMatchObject({ terminal: true, ok: false });
      await waitFor(() => (m.control().pending === null ? true : undefined));
    } finally {
      hold.restore();
    }
  }, 15_000);

  it('a command held behind an upload takes over once the buffer is out', async () => {
    // The CP Plus has asked for the first command's buffer and its frames are
    // queued when the second arrives: held, and told so. The buffer goes out
    // as it is; then the first is over and the second is the command.
    const m = await activeMaster({ heating_mode: 0, target_temp_room: 0 });
    m.n1.receive({ payload: { heating: { mode: 'high' } }, tag: 'first' });
    await waitFor(() => (m.byTag('first').includes('planned') ? true : undefined));
    expect(toHexBytes((await m.master.poll18())!)).toBe('ff ff ff ff ff ff ff ff 27');
    await m.master.frame(
      LIN_ID.TP_MASTER_TO_SLAVE,
      [0x03, 0x10, 0x0b, 0xba, 0x00, 0x1f, 0x00, 0x1e],
    );
    await m.master.frame(
      LIN_ID.TP_MASTER_TO_SLAVE,
      [0x03, 0x21, 0x00, 0x00, 0x22, 0xff, 0xff, 0xff],
    );
    await waitFor(() => (m.byTag('first').includes('uploading') ? true : undefined));
    m.n1.receive({ payload: { heating: { target: 22 } }, tag: 'second' });
    await waitFor(() => (m.byTag('second').includes('planned') ? true : undefined));
    expect(m.lastByTag('second')).toMatchObject({ detail: expect.stringContaining('held') });
    expect(m.byTag('first')).not.toContain('cancelled');
    const frames: Uint8Array[] = [];
    for (let i = 0; i < 8; i++) {
      const f = await m.master.poll3d();
      if (!f) break;
      frames.push(f);
    }
    expect(frames).toHaveLength(7);
    await waitFor(() => (m.byTag('first').includes('cancelled') ? true : undefined));
    for (let k = 0; k < 4; k++)
      expect(await m.master.requestUpload(), `buffer ${k}`).toHaveLength(7);
    await waitFor(() => (m.byTag('second').includes('awaiting-ack') ? true : undefined));
    const counters = (m.lastByTag('second') as { counters: number[] }).counters;
    expect(counters).toHaveLength(4);
    for (const c of counters) await m.master.acknowledge(c);
    await m.master.pushSettings({ target_temp_room: tempToCode(22), heating_mode: 10 });
    await waitFor(() => (m.byTag('second').at(-1) === 'confirmed' ? true : undefined));
    expect(m.byTag('first')).toEqual(['planned', 'uploading', 'cancelled']);
  }, 15_000);

  it('when the worker goes away, every pending request fails at once', async () => {
    // The port closes under the worker with a command pending. The worker
    // that comes back has never heard of it, so it is failed here and now -
    // the adapter that sent it takes its change back, and nothing stays
    // pending in the control view until a sweep gets round to it.
    const m = await activeMaster({ heating_mode: 0, target_temp_room: 0 });
    const timeline: string[] = [];
    helper.getNode('state').on('input', ((msg: Record<string, unknown>) => {
      const pending = (msg.payload as { control: { pending: unknown } }).control.pending;
      timeline.push(pending ? 'state pending' : 'state clear');
    }) as never);
    helper.getNode('commands').on('input', ((msg: Record<string, unknown>) => {
      timeline.push(`${String(msg.tag)} ${(msg.payload as { phase: string }).phase}`);
    }) as never);
    m.n1.receive({ payload: { heating: { mode: 'high' } }, tag: 'first' });
    await waitFor(() => (m.byTag('first').includes('planned') ? true : undefined));
    m.port.disconnect();
    await waitFor(() => (m.byTag('first').includes('failed') ? true : undefined));
    expect(m.lastByTag('first')).toMatchObject({
      terminal: true,
      ok: false,
      detail: 'the serial port closed',
    });
    // The state with nothing pending goes out at once, ahead of the verdict -
    // not on the next state the worker happens to send.
    await waitFor(() => (timeline.includes('state clear') ? true : undefined));
    expect(timeline.indexOf('state clear')).toBe(timeline.indexOf('first failed') - 1);
    // The worker's own late word on the command, if any, is not a second verdict.
    await waitFor(() => (m.control().pending === null ? true : undefined));
    expect(m.byTag('first').filter((p) => p === 'failed')).toHaveLength(1);
  }, 15_000);

  it('a command whose buffers are already up ends unconfirmed, not failed, when the worker goes away', async () => {
    // The CP Plus has every buffer and has acknowledged them; only its push
    // is awaited. The worker dies before it comes. The write may well have
    // taken - the slave's own word for that is unconfirmed, and so is this.
    const m = await activeMaster({ heating_mode: 0, target_temp_room: 0 });
    m.n1.receive({ payload: { heating: { mode: 'high' } }, tag: 'first' });
    await waitFor(() => (m.byTag('first').includes('planned') ? true : undefined));
    expect(toHexBytes((await m.master.poll18())!)).toBe('ff ff ff ff ff ff ff ff 27');
    for (let k = 0; k < 4; k++)
      expect(await m.master.requestUpload(), `buffer ${k}`).toHaveLength(7);
    for (let c = 1; c <= 4; c++) await m.master.acknowledge(c);
    await waitFor(() => (m.byTag('first').includes('acked') ? true : undefined));
    m.port.disconnect();
    await waitFor(() => (m.byTag('first').at(-1) === 'unconfirmed' ? true : undefined));
    expect(m.lastByTag('first')).toMatchObject({ terminal: true, ok: false });
    expect(m.byTag('first')).not.toContain('failed');
    await waitFor(() => (m.control().pending === null ? true : undefined));
  }, 15_000);

  it('a request whose content a newer one drops is cancelled like any other', async () => {
    const m = await activeMaster({ heating_mode: 0, target_temp_room: 0 });
    m.n1.receive({ payload: { heating: { mode: 'high' } }, tag: 'first' });
    m.n1.receive({ payload: { heating: { on: false } }, tag: 'second' });
    await waitFor(() => (m.byTag('first').includes('cancelled') ? true : undefined));
    expect(m.byTag('first')).toEqual(['planned', 'cancelled']);
    expect(m.lastByTag('first')).toMatchObject({ terminal: true, ok: false });
    await m.pendingIs({ heating: { on: false } });
  }, 15_000);

  it('a setpoint remembered while the heating is being switched on goes with that command', async () => {
    // The GX slider, moved a moment after the switch: its node still sees
    // the heating off, so it sends a setpoint to remember rather than a
    // command. The node knows better - the heating is being switched on -
    // and the setpoint becomes that command's.
    const m = await activeMaster({ heating_mode: 0, target_temp_room: 0 });
    m.n1.receive({ payload: { heating: { on: true } }, tag: 'switch' });
    m.n1.receive({ payload: { remember: { heating: { target: 23 } } }, tag: 'slider' });
    await waitFor(() => (m.byTag('switch').includes('cancelled') ? true : undefined));
    expect(m.byTag('slider')).toEqual(['planned']);
    await m.pendingIs({ heating: { on: true, mode: 'eco', target: 23 } });
    await m.uploadAndConfirm({ target_temp_room: tempToCode(23), heating_mode: 1 });
    await waitFor(() => (m.byTag('slider').at(-1) === 'confirmed' ? true : undefined));
  }, 15_000);

  it('remembers the last known state across a redeploy when asked to', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'truma-persist-'));
    usePorts({ bytes: sessionBytes(), chunking: 8, intervalMs: 1 });
    helper.settings({ userDir: dir });
    await helper.load(registerTrumaInetbox, flow({ ...fast, persist: true }));
    let messages = received(helper.getNode('state'));
    await waitFor(() =>
      messages.find((m) => (m.payload as { meta: { settingsKnown: boolean } }).meta.settingsKnown),
    );
    await helper.unload();
    const file = join(dir, 'truma-inetbox', 'n1.json');
    expect(existsSync(file)).toBe(true);

    // A fresh deploy on a silent port: the first state it reports is the remembered one, with its age.
    usePorts({ bytes: [] });
    await helper.load(registerTrumaInetbox, flow({ ...fast, persist: true }));
    messages = received(helper.getNode('state'));
    helper.getNode('n1').receive({ payload: 'get' });
    const msg = await waitFor(() => messages[0]);
    const payload = msg.payload as {
      settings: { targetTempRoom: number };
      meta: { persistedAgeMs: number | null };
    };
    expect(payload.settings.targetTempRoom).toBe(21.5);
    expect(payload.meta.persistedAgeMs).toBeGreaterThanOrEqual(0);
  });
});

function toHexBytes(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
}
