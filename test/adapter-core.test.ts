import { describe, expect, it } from 'vitest';
import {
  changedValues,
  effectiveControl,
  initialState,
  sameAsLastOut,
  step,
  type AdapterMapping,
  type AdapterState,
} from '../src/adapters/core.js';
import { projectIntent, type TrumaControl } from '../src/truma/control.js';
import { finalControl } from './control-fixtures.js';

/**
 * The smallest possible outside system: one number in, "value" and "on" out.
 * Enough to exercise the sequence without any HomeKit or Victron detail.
 */
type In = { set?: number; noise?: boolean };
type Memory = { seen: number };
const mapping: AdapterMapping<In, Memory> = {
  ready: (c) => c.bus.settingsKnown,
  toOut: (c, m) => ({
    out: { value: c.heating.target ?? 0, on: c.heating.on ?? false },
    memory: { seen: m.seen + 1 },
  }),
  fromIn: (msg, _c, m) =>
    msg.set === undefined
      ? { intent: null, memory: m, note: 'nothing asked' }
      : { intent: { heating: { target: msg.set } }, memory: m },
  echo: (msg, lastOut, recent) =>
    msg.set === undefined
      ? false
      : sameAsLastOut({ value: msg.set }, lastOut) || recent('value', msg.set),
};
const opts = { revertAfterMs: 1000 };

const idle = finalControl('real-idle-inetbox.lin');
const heating = projectIntent(idle, { heating: { on: true, mode: 'eco', target: 21 } });
const unknown: TrumaControl = { ...idle, bus: { ...idle.bus, settingsKnown: false } };

function run(inputs: Parameters<typeof step<In, Memory>>[1][]) {
  let s: AdapterState<Memory> = initialState({ seen: 0 });
  const results = [];
  for (const input of inputs) {
    const r = step(s, input, mapping, opts);
    s = r.state;
    results.push(r);
  }
  return { state: s, results, last: results[results.length - 1]! };
}

describe('adapter core: state in, values out', () => {
  it('sends everything on the first state and only what changed after', () => {
    const { results } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'state', control: idle, tMs: 1 },
      { kind: 'state', control: heating, tMs: 2 },
    ]);
    expect(results[0]!.emit).toEqual({ value: 0, on: false });
    expect(results[1]!.emit).toBeNull();
    expect(results[2]!.emit).toEqual({ value: 21, on: true });
  });

  it('says nothing while the mapping is not ready, and does not take requests', () => {
    const { results } = run([
      { kind: 'state', control: unknown, tMs: 0 },
      { kind: 'integration', message: { set: 19 }, tMs: 1 },
    ]);
    expect(results[0]!.emit).toBeNull();
    expect(results[1]).toMatchObject({
      emit: null,
      intent: null,
      note: expect.stringContaining('no state'),
    });
  });

  it('shows the memory the mapping keeps across calls', () => {
    const { state } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'state', control: heating, tMs: 1 },
    ]);
    expect(state.memory.seen).toBe(2);
  });
});

describe('adapter core: a request from outside', () => {
  it('sends the intent and shows it as done at once', () => {
    const { last, state } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'integration', message: { set: 19 }, tMs: 1 },
    ]);
    expect(last.intent).toEqual({ heating: { target: 19 } });
    expect(last.seq).toBe(1);
    // Optimism: the target alone switches the heating on, and that shows.
    expect(last.emit).toEqual({ value: 19, on: true });
    expect(state.local).toMatchObject({ seq: 1, sentTMs: 1 });
  });

  it('ignores its own values coming back', () => {
    const { last } = run([
      { kind: 'state', control: heating, tMs: 0 },
      { kind: 'integration', message: { set: 21 }, tMs: 1 },
    ]);
    expect(last).toMatchObject({ emit: null, intent: null });
  });

  it('passes a request that asks nothing of the bus through to the memory only', () => {
    const { last } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'integration', message: { noise: true }, tMs: 1 },
    ]);
    expect(last).toMatchObject({ intent: null, emit: null, note: 'nothing asked' });
  });

  it('hands over to the node once the state carries the command as pending', () => {
    // The node's pending command is the whole of what is asked - our
    // request folded in with the mode resolved and whatever else was
    // pending - so it is recognised by what it carries, not by equality.
    const pendingState: TrumaControl = {
      ...idle,
      pending: {
        id: 'x',
        phase: 'planned',
        intent: { heating: { on: true, mode: 'high', target: 19 }, water: { mode: 'hot' } },
        sinceMs: 5,
      },
    };
    const { state, results } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'integration', message: { set: 19 }, tMs: 1 },
      { kind: 'state', control: pendingState, tMs: 2 },
    ]);
    expect(state.local).toBeNull();
    // Still shown as done: the pending command projects the same way.
    expect(results[2]!.emit).toBeNull();
    expect(effectiveControl(state)!.heating).toMatchObject({ on: true, target: 19 });
  });

  it('keeps its request while the pending command asks for something else', () => {
    // Somebody switched the heating off just after we asked for 19: the
    // node's pending command does not carry our request, so we hold it -
    // and the verdict on ours, cancelled, is what takes it back.
    const pendingOff: TrumaControl = {
      ...idle,
      pending: { id: 'y', phase: 'planned', intent: { heating: { on: false } }, sinceMs: 5 },
    };
    const { state, results } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'integration', message: { set: 19 }, tMs: 1 },
      { kind: 'state', control: pendingOff, tMs: 2 },
      { kind: 'verdict', ok: false, detail: 'cancelled', mine: true, seq: 1, tMs: 3 },
    ]);
    expect(results[2]!.emit).toBeNull();
    expect(results[3]!.emit).toEqual({ value: 0, on: false });
    expect(state.local).toBeNull();
  });

  it('does not take back a request that the pending command carries', () => {
    // We asked for 19; a newer command laid over ours carries it and ours is
    // ended for it. The state showing a pending command that covers our
    // request arrives first - the node emits it before the worker can
    // answer - and clears it; the cancelled verdict then finds nothing.
    const { results, state } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'integration', message: { set: 19 }, tMs: 1 },
      {
        kind: 'state',
        control: {
          ...idle,
          pending: { id: 'x', phase: 'planned', intent: { heating: { target: 19 } }, sinceMs: 1 },
        },
        tMs: 2,
      },
      {
        kind: 'verdict',
        ok: false,
        detail: 'replaced by a newer command',
        mine: true,
        seq: 1,
        tMs: 3,
      },
    ]);
    expect(results[3]!.emit).toBeNull();
    expect(results[3]!.note).toBeNull();
    expect(state.local).toBeNull();
  });

  it('takes back a replaced request whose content the newer command dropped', () => {
    // The same, but the newer command switched the heating off: ours is not
    // carried, and its cancelled verdict takes it back like any failure.
    const pendingOff: TrumaControl = {
      ...idle,
      pending: { id: 'y', phase: 'planned', intent: { heating: { on: false } }, sinceMs: 5 },
    };
    const { results, state } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'integration', message: { set: 19 }, tMs: 1 },
      { kind: 'state', control: pendingOff, tMs: 2 },
      {
        kind: 'verdict',
        ok: false,
        detail: 'replaced by a newer command',
        mine: true,
        seq: 1,
        tMs: 3,
      },
    ]);
    expect(results[3]!.emit).toEqual({ value: 0, on: false });
    expect(results[3]!.note).toContain('reverted');
    expect(state.local).toBeNull();
  });

  it('keeps a request shown while the state has not caught up, then stops on the verdict', () => {
    const { results, state } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'integration', message: { set: 19 }, tMs: 1 },
      // The node emits a state before it has registered the command.
      { kind: 'state', control: idle, tMs: 2 },
      { kind: 'verdict', ok: true, detail: 'confirmed', mine: true, tMs: 3 },
      { kind: 'state', control: projectIntent(idle, { heating: { target: 19 } }), tMs: 4 },
    ]);
    expect(results[2]!.emit).toBeNull();
    expect(state.local).toBeNull();
    // On success nothing is re-sent: the next state carries the values.
    expect(results[3]!.emit).toBeNull();
    expect(results[4]!.emit).toBeNull();
  });

  it('takes the request back when the heater says no', () => {
    const { results } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'integration', message: { set: 19 }, tMs: 1 },
      { kind: 'verdict', ok: false, detail: 'rejected-by-panel', mine: true, tMs: 2 },
    ]);
    expect(results[2]!.emit).toEqual({ value: 0, on: false });
    expect(results[2]!.note).toContain('reverted: rejected-by-panel');
  });

  it('takes back what the request taught the memory, too', () => {
    // A mapping that remembers what was asked and shows it while the heater
    // is off - a thermostat's dial. Refused, the dial must go back as well.
    type Want = { want: number | null };
    const remembering: AdapterMapping<In, Want> = {
      ready: (c) => c.bus.settingsKnown,
      toOut: (c, m) => ({
        out: { value: c.heating.target ?? m.want ?? 0, on: c.heating.on ?? false },
        memory: m,
      }),
      fromIn: (msg, _c, m) =>
        msg.set === undefined
          ? { intent: null, memory: m }
          : { intent: { heating: { on: true, target: msg.set } }, memory: { want: msg.set } },
      echo: () => false,
    };
    let s: AdapterState<Want> = initialState({ want: null });
    const go = (input: Parameters<typeof step<In, Want>>[1]) => {
      const r = step(s, input, remembering, opts);
      s = r.state;
      return r;
    };
    go({ kind: 'state', control: idle, tMs: 0 });
    expect(go({ kind: 'integration', message: { set: 19 }, tMs: 1 }).emit).toEqual({
      value: 19,
      on: true,
    });
    expect(go({ kind: 'verdict', ok: false, detail: 'rejected', mine: true, tMs: 2 }).emit).toEqual(
      { value: 0, on: false },
    );
    expect(s.memory).toEqual({ want: null });
    // The same on a timeout.
    go({ kind: 'integration', message: { set: 23 }, tMs: 3 });
    expect(go({ kind: 'tick', tMs: 2000 }).emit).toEqual({ value: 0, on: false });
    expect(s.memory).toEqual({ want: null });
    // And kept when the heater says yes.
    go({ kind: 'integration', message: { set: 21 }, tMs: 2001 });
    go({ kind: 'verdict', ok: true, detail: 'confirmed', mine: true, tMs: 2002 });
    expect(s.memory).toEqual({ want: 21 });
  });

  it('ignores a late echo of something it sent a moment ago', () => {
    // What ran away at a real heater: switching one appliance on makes the
    // node switch the other off, so a control moves twice within a second.
    // The integration echoes the first value after the second has gone out;
    // taken as a person's doing, acting on it moves the control again.
    const { state, results } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'integration', message: { set: 19 }, tMs: 1 },
      // 19 is shown at once, so the echo of 19 is recognised as ours...
      { kind: 'integration', message: { set: 19 }, tMs: 2 },
      // ...and so is the echo of 0, which we sent with the first state.
      { kind: 'integration', message: { set: 0 }, tMs: 3 },
    ]);
    expect(results[2]!.intent).toBeNull();
    expect(results[3]!.intent).toBeNull();
    expect(state.seq).toBe(1);
  });

  it('stops when a control and this node talk only to each other', () => {
    const inputs: Parameters<typeof step<In, Memory>>[1][] = [
      { kind: 'state', control: idle, tMs: 0 },
    ];
    // Values nobody sent before, so none of them is an echo; a person cannot
    // move one control this often, and a heater cannot keep up either.
    for (let i = 0; i < 12; i++)
      inputs.push({ kind: 'integration', message: { set: 10 + i }, tMs: 100 + i });
    const { results } = run(inputs);
    const sent = results.filter((r) => r.intent !== null);
    expect(sent).toHaveLength(8);
    const stopped = results[results.length - 1]!;
    expect(stopped.intent).toBeNull();
    expect(stopped.note).toContain('loop');
    // It lets go again once the flood stops.
    const after = step(
      { ...results[results.length - 1]!.state },
      { kind: 'integration', message: { set: 25 }, tMs: 100_000 },
      mapping,
      opts,
    );
    expect(after.intent).toEqual({ heating: { target: 25 } });
  });

  it('keeps showing its request while the heater reports its own values before the upload', () => {
    // The CP Plus pushes its settings every minute or so, and a push can land
    // between the request and the upload. The state carries the bus's values
    // - the truth - with the request as pending beside them, and the outside
    // system goes on seeing the request until the verdict.
    const pushed: TrumaControl = {
      ...projectIntent(idle, { heating: { on: true, mode: 'eco', target: 23 } }),
      pending: { id: 'x', phase: 'planned', intent: { heating: { target: 19 } }, sinceMs: 500 },
    };
    const { results, state } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'integration', message: { set: 19 }, tMs: 1 },
      { kind: 'state', control: pushed, tMs: 2 },
    ]);
    expect(results[1]!.emit).toEqual({ value: 19, on: true });
    expect(results[2]!.emit).toBeNull();
    expect(state.local).toBeNull();
    expect(state.control!.heating.target).toBe(23);
    expect(effectiveControl(state)!.heating.target).toBe(19);
  });

  it('ignores the verdict of a request it has since superseded', () => {
    // Three moves of a dial within a second: the node replaces each request
    // with the next, so the first two come back cancelled while the dial
    // shows the third. Taking either as the verdict on the third snapped
    // the dial back for a moment and logged a revert that never happened.
    const { results, state } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'integration', message: { set: 20 }, tMs: 1 },
      { kind: 'integration', message: { set: 22 }, tMs: 2 },
      { kind: 'integration', message: { set: 18 }, tMs: 3 },
      { kind: 'verdict', ok: false, detail: 'replaced', mine: true, seq: 1, tMs: 4 },
      { kind: 'verdict', ok: false, detail: 'replaced', mine: true, seq: 2, tMs: 5 },
    ]);
    expect(results[4]!.emit).toBeNull();
    expect(results[5]!.emit).toBeNull();
    expect(state.local).toMatchObject({ seq: 3, intent: { heating: { target: 18 } } });
    // The third's own verdict still counts.
    const own = step(
      state,
      { kind: 'verdict', ok: false, detail: 'rejected-by-panel', mine: true, seq: 3, tMs: 6 },
      mapping,
      opts,
    );
    expect(own.emit).toEqual({ value: 0, on: false });
    expect(own.state.local).toBeNull();
  });

  it('ignores verdicts on other people’s commands', () => {
    const { results, state } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'integration', message: { set: 19 }, tMs: 1 },
      { kind: 'verdict', ok: false, detail: 'failed', mine: false, tMs: 2 },
    ]);
    expect(results[2]!.emit).toBeNull();
    expect(state.local).not.toBeNull();
  });

  it('takes the request back when no verdict ever comes', () => {
    const { results } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'integration', message: { set: 19 }, tMs: 1 },
      { kind: 'tick', tMs: 900 },
      { kind: 'tick', tMs: 1001 },
    ]);
    expect(results[2]!.emit).toBeNull();
    expect(results[3]!.emit).toEqual({ value: 0, on: false });
    expect(results[3]!.note).toContain('no verdict');
  });

  it('numbers its requests so their verdicts can be told apart', () => {
    const { results } = run([
      { kind: 'state', control: idle, tMs: 0 },
      { kind: 'integration', message: { set: 19 }, tMs: 1 },
      { kind: 'integration', message: { set: 22 }, tMs: 2 },
    ]);
    expect(results[1]!.seq).toBe(1);
    expect(results[2]!.seq).toBe(2);
    expect(results[2]!.emit).toEqual({ value: 22 });
  });
});

describe('adapter core helpers', () => {
  it('finds changed values', () => {
    expect(changedValues(null, { a: 1 })).toEqual({ a: 1 });
    expect(changedValues({ a: 1, b: true }, { a: 1, b: true })).toBeNull();
    expect(changedValues({ a: 1, b: true }, { a: 2, b: true })).toEqual({ a: 2 });
    expect(changedValues({ a: 1 }, { a: 1, b: false })).toEqual({ b: false });
  });

  it('recognises an echo only when every value matches', () => {
    expect(sameAsLastOut({ a: 1 }, { a: 1, b: 2 })).toBe(true);
    expect(sameAsLastOut({ a: 1, b: 3 }, { a: 1, b: 2 })).toBe(false);
    expect(sameAsLastOut({}, { a: 1 })).toBe(false);
    expect(sameAsLastOut({ a: 1 }, null)).toBe(false);
  });
});
