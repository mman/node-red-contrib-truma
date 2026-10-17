import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import helper from 'node-red-node-test-helper';
import { registerTrumaInetbox, readSettings } from '../src/index.js';
import { setPortFactory } from '../src/serial.js';
import { LIN_BAUD_RATE } from '../src/serial.js';
import { fakePortFactory, type FakePort, type FakePortOptions } from './fake-port.js';
import { displayFrames, sessionBytes } from './session.js';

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
      wires: [['state'], ['events']],
      ...overrides,
    },
    { id: 'state', type: 'helper' },
    { id: 'events', type: 'helper' },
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

beforeAll(async () => {
  await helper.startServer();
});

afterAll(async () => {
  await helper.stopServer();
});

afterEach(async () => {
  await helper.unload();
  setPortFactory(undefined);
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
