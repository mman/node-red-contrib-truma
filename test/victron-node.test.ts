import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import helper from 'node-red-node-test-helper';
import { describeOut, readVictronSettings, registerTrumaVictron } from '../src/victron-node.js';
import { projectIntent } from '../src/truma/control.js';
import { finalControl } from './control-fixtures.js';

helper.init(require.resolve('node-red'));

const idle = finalControl('real-idle-inetbox.lin');
const heating = projectIntent(idle, { heating: { on: true, mode: 'eco', target: 21 } });
const P = 'SwitchableOutput/output_1/';

function flow(role: string, overrides: Record<string, unknown> = {}) {
  return [
    {
      id: 'a',
      type: 'truma-victron',
      name: 'under test',
      role,
      tickMs: 20,
      revertAfterMs: 150,
      wires: [['gx'], ['truma']],
      ...overrides,
    },
    { id: 'gx', type: 'helper' },
    { id: 'truma', type: 'helper' },
  ];
}

const state = (control: unknown) => ({ topic: 'truma/state', payload: { control } });
const fromGx = (path: string, payload: unknown) => ({
  payload,
  topic: 'under test/state',
  source_path: `/${P}${path}`,
});

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for a condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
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
});

describe('truma-victron node', () => {
  it('pushes the heater to the switch on the first state, then only changes', async () => {
    await helper.load(registerTrumaVictron, flow('heater-setpoint'));
    const a = helper.getNode('a');
    const gx = received(helper.getNode('gx'));
    a.receive(state(idle));
    await waitFor(() => gx[0]);
    // The default, not zero: off, the control shows what On would give.
    expect(gx[0]!.payload).toEqual({
      [`${P}Dimming`]: 18,
      [`${P}Measurement`]: idle.heating.current,
    });
    a.receive(state(idle));
    a.receive(state(heating));
    await waitFor(() => gx[1]);
    expect(gx).toHaveLength(2);
    expect(gx[1]!.payload).toEqual({ [`${P}Dimming`]: 21 });
  });

  it('turns a change on the GX into a tagged intent, shown at once', async () => {
    await helper.load(registerTrumaVictron, flow('heater-switch'));
    const a = helper.getNode('a');
    const gx = received(helper.getNode('gx'));
    const truma = received(helper.getNode('truma'));
    a.receive(state(idle));
    await waitFor(() => gx[0]);
    a.receive(fromGx('State', 1));
    await waitFor(() => truma[0]);
    expect(truma[0]).toMatchObject({
      topic: 'truma/intent',
      payload: { heating: { on: true } },
      _trumaVictron: { node: 'a', seq: 1 },
    });
    await waitFor(() => gx[1]);
    expect(gx[1]!.payload).toEqual({ [`${P}State`]: 1 });
  });

  it('ignores the GX until the heater has reported, so a replay after a restart writes nothing', async () => {
    await helper.load(registerTrumaVictron, flow('heater-switch'));
    const a = helper.getNode('a');
    const truma = received(helper.getNode('truma'));
    a.receive(fromGx('State', 1));
    await new Promise((r) => setTimeout(r, 50));
    expect(truma).toHaveLength(0);
  });

  it('ignores its own value coming back, and takes a change back on a refusal', async () => {
    await helper.load(registerTrumaVictron, flow('heater-switch'));
    const a = helper.getNode('a');
    const gx = received(helper.getNode('gx'));
    const truma = received(helper.getNode('truma'));
    a.receive(state(heating));
    await waitFor(() => gx[0]);
    a.receive(fromGx('State', 1)); // what we just pushed
    await new Promise((r) => setTimeout(r, 50));
    expect(truma).toHaveLength(0);
    a.receive(fromGx('State', 0));
    await waitFor(() => truma[0] && gx[1]);
    expect(gx[1]!.payload).toEqual({ [`${P}State`]: 0 });
    a.receive({
      topic: 'truma/command',
      payload: { terminal: true, ok: false, detail: 'failed' },
      _trumaVictron: { node: 'a', seq: 1 },
    });
    await waitFor(() => gx[2]);
    expect(gx[2]!.payload).toEqual({ [`${P}State`]: 1 });
  });

  it('publishes a temperature on the configured path', async () => {
    await helper.load(
      registerTrumaVictron,
      flow('temp-water', { temperaturePath: '/Temperature' }),
    );
    const a = helper.getNode('a');
    const gx = received(helper.getNode('gx'));
    a.receive(state(idle));
    await waitFor(() => gx[0]);
    expect(gx[0]!.payload).toEqual({ Temperature: idle.water.current });
  });

  it('reads its settings', () => {
    const base = { id: 'x', type: 'truma-victron', z: '', name: '' };
    expect(readVictronSettings({ ...base, role: 'ac-fan', output: ' output_3 ' })).toMatchObject({
      role: 'ac-fan',
      output: 'output_3',
      temperaturePath: 'Temperature',
    });
    expect(readVictronSettings({ ...base, role: 'kettle' }).role).toBeUndefined();
  });
});

describe('describeOut', () => {
  it('summarises in a few words', () => {
    expect(describeOut('heater-switch', null)).toContain('waiting');
    expect(describeOut('heater-switch', { [`${P}State`]: 1 })).toBe('on');
    expect(describeOut('heater-mode', { [`${P}State`]: 1, [`${P}Dimming`]: 3 })).toBe('Boost');
    expect(describeOut('heater-mode', { [`${P}State`]: 0, [`${P}Dimming`]: 1 })).toBe('off (Eco)');
    expect(describeOut('heater-setpoint', { [`${P}Dimming`]: 20, [`${P}Measurement`]: 19.4 })).toBe(
      '20°C · 19.4°C',
    );
    expect(describeOut('ac-setpoint', { [`${P}Dimming`]: 22, [`${P}Measurement`]: 24 })).toBe(
      '22°C · 24°C',
    );
    expect(describeOut('temp-room', { Temperature: 19.4 })).toBe('19.4°C');
    expect(describeOut('temp-room', {})).toBe('no reading');
  });
});
