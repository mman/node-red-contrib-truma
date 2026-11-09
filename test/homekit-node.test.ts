import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import helper from 'node-red-node-test-helper';
import { CHARACTERISTIC_PROPERTIES } from '../src/adapters/homekit.js';
import { describeOut, readHomekitSettings, registerTrumaHomekit } from '../src/homekit-node.js';
import { projectIntent } from '../src/truma/control.js';
import { finalControl } from './control-fixtures.js';

helper.init(require.resolve('node-red'));

const idle = finalControl('real-idle-inetbox.lin');
const heating = projectIntent(idle, { heating: { on: true, mode: 'eco', target: 21 } });

function flow(role: string, overrides: Record<string, unknown> = {}) {
  return [
    {
      id: 'a',
      type: 'truma-homekit',
      name: 'under test',
      role,
      tickMs: 20,
      revertAfterMs: 150,
      wires: [['hk'], ['truma']],
      ...overrides,
    },
    { id: 'hk', type: 'helper' },
    { id: 'truma', type: 'helper' },
  ];
}

const state = (control: unknown) => ({ topic: 'truma/state', payload: { control } });
const fromHome = (payload: Record<string, unknown>) => ({
  payload,
  hap: { session: { sessionID: 's' } },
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

/** The helper's supertest client; it exists at runtime but not in the typings. */
const request = () =>
  (
    helper as unknown as {
      request(): { get(path: string): Promise<{ status: number; body: unknown }> };
    }
  ).request();

function errorsOf(node: ReturnType<typeof helper.getNode>): string[] {
  const errors: string[] = [];
  node.on('call:error', ((call: { args: unknown[] }) =>
    errors.push(String(call.args[0]))) as never);
  return errors;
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

describe('truma-homekit node', () => {
  it('sends the characteristics for the first state, then only what changed', async () => {
    await helper.load(registerTrumaHomekit, flow('room-thermostat'));
    const a = helper.getNode('a');
    const hk = received(helper.getNode('hk'));
    a.receive(state(idle));
    await waitFor(() => hk[0]);
    expect(hk[0]!.payload).toMatchObject({ TargetHeatingCoolingState: 0, TargetTemperature: 18 });
    a.receive(state(idle));
    a.receive(state(heating));
    await waitFor(() => hk[1]);
    expect(hk).toHaveLength(2);
    expect(hk[1]!.payload).toEqual({ TargetHeatingCoolingState: 1, TargetTemperature: 21 });
  });

  it('turns a change from the Home app into a tagged intent, shown at once', async () => {
    await helper.load(registerTrumaHomekit, flow('room-thermostat'));
    const a = helper.getNode('a');
    const hk = received(helper.getNode('hk'));
    const truma = received(helper.getNode('truma'));
    a.receive(state(idle));
    await waitFor(() => hk[0]);
    a.receive(fromHome({ TargetHeatingCoolingState: 1, TargetTemperature: 21 }));
    await waitFor(() => truma[0]);
    expect(truma[0]).toMatchObject({
      topic: 'truma/intent',
      payload: { heating: { on: true, target: 21 } },
      _trumaHomekit: { node: 'a', seq: 1 },
    });
    // Optimism: HomeKit sees the change before the heater has confirmed it.
    await waitFor(() => hk[1]);
    expect(hk[1]!.payload).toEqual({ TargetHeatingCoolingState: 1, TargetTemperature: 21 });
  });

  it('acts only on messages from the Home app, unless told otherwise', async () => {
    await helper.load(registerTrumaHomekit, flow('water-thermostat'));
    const a = helper.getNode('a');
    const errors = errorsOf(a);
    const truma = received(helper.getNode('truma'));
    a.receive(state(idle));
    a.receive({ payload: { TargetHeatingCoolingState: 1 } });
    await waitFor(() => errors[0]);
    expect(errors[0]).toContain('not a truma state');
    expect(truma).toHaveLength(0);
    await helper.unload();

    await helper.load(registerTrumaHomekit, flow('water-thermostat', { acceptUnsessioned: true }));
    const b = helper.getNode('a');
    const trumaB = received(helper.getNode('truma'));
    b.receive(state(idle));
    b.receive({ payload: { TargetHeatingCoolingState: 1 } });
    await waitFor(() => trumaB[0]);
    expect(trumaB[0]!.payload).toEqual({ water: { mode: 'hot' } });
  });

  it('takes a change back when its own command fails', async () => {
    await helper.load(registerTrumaHomekit, flow('room-thermostat'));
    const a = helper.getNode('a');
    const hk = received(helper.getNode('hk'));
    const truma = received(helper.getNode('truma'));
    a.receive(state(idle));
    await waitFor(() => hk[0]);
    a.receive(fromHome({ TargetHeatingCoolingState: 1 }));
    await waitFor(() => truma[0] && hk[1]);
    // Somebody else's verdict changes nothing.
    a.receive({
      topic: 'truma/command',
      payload: { terminal: true, ok: false, detail: 'failed' },
      _trumaHomekit: { node: 'other', seq: 1 },
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(hk).toHaveLength(2);
    // Ours does.
    a.receive({
      topic: 'truma/command',
      payload: { terminal: true, ok: false, detail: 'rejected-by-panel' },
      _trumaHomekit: { node: 'a', seq: 1 },
    });
    await waitFor(() => hk[2]);
    expect(hk[2]!.payload).toEqual({ TargetHeatingCoolingState: 0 });
  });

  it('never lets a value and its reversal out together', async () => {
    // What the Home app sends is one write per characteristic, and a refusal
    // comes back within milliseconds. HAP-NodeJS would batch the optimistic
    // value and the reversal into one notification, and the Home app keeps
    // the first - so only the last value per characteristic may go out.
    await helper.load(registerTrumaHomekit, flow('water-thermostat'));
    const a = helper.getNode('a');
    const hk = received(helper.getNode('hk'));
    const truma = received(helper.getNode('truma'));
    a.receive(state(idle));
    await waitFor(() => hk[0]);
    expect(hk[0]!.payload).toMatchObject({ TargetHeatingCoolingState: 0, TargetTemperature: 50 });
    const refuse = (seq: number) =>
      a.receive({
        topic: 'truma/command',
        payload: { terminal: true, ok: false, detail: 'passive', phase: 'rejected' },
        _trumaHomekit: { node: 'a', seq },
      });
    // Heat, refused on the spot.
    a.receive(fromHome({ TargetHeatingCoolingState: 1 }));
    await waitFor(() => truma[0]);
    refuse(1);
    await waitFor(() => hk[1]);
    expect(hk[1]!.payload).toEqual({ TargetHeatingCoolingState: 0 });
    // Then 60 on the dial, refused on the spot: off, and the dial back at 50.
    a.receive(fromHome({ TargetTemperature: 60 }));
    await waitFor(() => truma[1]);
    expect(truma[1]!.payload).toEqual({ water: { mode: 'boost' } });
    refuse(2);
    await waitFor(() => hk[2]);
    expect(hk[2]!.payload).toEqual({ TargetHeatingCoolingState: 0, TargetTemperature: 50 });
    await new Promise((r) => setTimeout(r, 150));
    expect(hk).toHaveLength(3);
  });

  it('takes a change back when no verdict ever comes', async () => {
    await helper.load(registerTrumaHomekit, flow('room-thermostat'));
    const a = helper.getNode('a');
    const hk = received(helper.getNode('hk'));
    a.receive(state(idle));
    await waitFor(() => hk[0]);
    a.receive(fromHome({ TargetHeatingCoolingState: 1 }));
    await waitFor(() => hk[1]);
    await waitFor(() => hk[2], 1500);
    expect(hk[2]!.payload).toEqual({ TargetHeatingCoolingState: 0 });
  });

  it('says nothing until the heater has reported', async () => {
    await helper.load(registerTrumaHomekit, flow('ac-thermostat'));
    const a = helper.getNode('a');
    const hk = received(helper.getNode('hk'));
    const truma = received(helper.getNode('truma'));
    a.receive(fromHome({ Active: 1 }));
    await new Promise((r) => setTimeout(r, 50));
    expect(hk).toHaveLength(0);
    expect(truma).toHaveLength(0);
  });

  it('refuses a role it does not know', async () => {
    await helper.load(registerTrumaHomekit, flow('kettle'));
    const errors = errorsOf(helper.getNode('a'));
    helper.getNode('a').receive(state(idle));
    await waitFor(() => errors[0] ?? undefined, 500).catch(() => undefined);
    // Registered with no role: the constructor reported it.
    expect(
      readHomekitSettings({ id: 'x', type: 'truma-homekit', z: '', name: '', role: 'kettle' }).role,
    ).toBeUndefined();
  });

  it('serves the characteristic properties to the editor', async () => {
    await helper.load(registerTrumaHomekit, flow('room-thermostat'));
    const res = await request().get('/truma-homekit/properties/room-thermostat');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(CHARACTERISTIC_PROPERTIES['room-thermostat']);
    const roles = await request().get('/truma-homekit/roles');
    expect((roles.body as { role: string }[]).map((r) => r.role)).toContain('ac-fan');
    const bad = await request().get('/truma-homekit/properties/kettle');
    expect(bad.status).toBe(404);
  });
});

describe('describeOut', () => {
  it('summarises in a few words', () => {
    expect(describeOut('room-thermostat', null)).toContain('waiting');
    expect(
      describeOut('room-thermostat', {
        TargetHeatingCoolingState: 1,
        TargetTemperature: 21,
        CurrentHeatingCoolingState: 1,
        CurrentTemperature: 19.5,
      }),
    ).toBe('heat 21°C · heating · 19.5°C');
    expect(describeOut('room-fan', { Active: 1, RotationSpeed: 67 })).toBe('on 67%');
    expect(describeOut('ac-fan', { Active: 1, RotationSpeed: 75 })).toBe('on 75%');
    expect(
      describeOut('ac-thermostat', {
        TargetHeatingCoolingState: 2,
        CurrentHeatingCoolingState: 2,
        TargetTemperature: 22,
      }),
    ).toBe('cool 22°C · cooling');
    expect(
      describeOut('ac-thermostat', {
        TargetHeatingCoolingState: 0,
        CurrentHeatingCoolingState: 0,
        TargetTemperature: 22,
        CurrentTemperature: 24,
      }),
    ).toBe('off · 24°C');
    expect(describeOut('sensor-room', { StatusActive: false, StatusFault: 1 })).toBe(
      'no reading · inactive · fault',
    );
  });
});
