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
import { displayFrames, sessionBytes, wireHeader } from './session.js';
import { LIN_ID } from '../src/lin/pid.js';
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
    });
    expect(settings.captureFile).toBeUndefined();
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
    expect(planned.intent).toEqual({ heating: { on: true, target: 19 }, water: { mode: 'eco' } });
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
