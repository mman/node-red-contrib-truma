/**
 * What every adapter has in common: an outside system that expects to see its
 * change take effect at once, and a heater that takes half a minute to say
 * whether it did.
 *
 * HomeKit paints a thermostat tile the moment a finger leaves it, and a GX
 * display does the same with a switch. The CP Plus asks for the upload a few
 * seconds later, acknowledges it, and pushes the confirmed values 25 to 75
 * seconds after the request. Nothing on the outside will wait that long, so
 * an adapter shows the request as done the moment it is made - `local`, the
 * intent just sent - and takes it back only if the verdict says no or never
 * comes. In between, the node's own `control.pending` takes over as soon as
 * the state carries it, since the node then knows more than we do.
 *
 * The mapping to and from one particular outside system is a plug-in: a few
 * pure functions over the control view. This module owns the sequence, the
 * optimism and the reverting, and nothing about any system in particular.
 *
 * Pure: time enters as `tMs`, and the node wrapper owns the clock, the
 * timer, and the sending.
 */

import { projectIntent, type TrumaControl } from '../truma/control.js';
import { covers, type Intent, type RememberRequest } from '../truma/intent.js';

/** What an adapter puts out: a flat record of values the other side understands. */
export type OutValues = Record<string, number | boolean>;

export type AdapterInput<I> =
  | { kind: 'state'; control: TrumaControl; tMs: number }
  /**
   * A terminal verdict on a command; `mine` when it was this adapter's, and
   * `seq` the number its intent went out with, where the verdict carries it.
   */
  | { kind: 'verdict'; ok: boolean; detail: string; mine: boolean; seq?: number; tMs: number }
  /** Something the outside system said. */
  | { kind: 'integration'; message: I; tMs: number }
  | { kind: 'tick'; tMs: number };

/**
 * How long a value we sent out is still recognised as our own when it comes
 * back. The integration echoes what we write, and the echo can arrive after
 * we have already sent something else: switching the heating on makes the
 * node switch the air conditioner off, which moves several controls twice
 * within a second. Comparing only against the newest value therefore reads a
 * late echo as a person moving the control - and acting on it moves the
 * control again, which echoes again. That loop, with the exclusivity flipping
 * both appliances, is what sent thousands of commands at a real heater.
 */
export const ECHO_WINDOW_MS = 20_000;

/** How many requests an adapter may make in {@link LOOP_WINDOW_MS} before it stops. */
export const LOOP_LIMIT = 8;
export const LOOP_WINDOW_MS = 10_000;

export interface AdapterState<M> {
  /** The control view as the node last sent it. */
  control: TrumaControl | null;
  /**
   * An intent just sent, shown as done until the node or a verdict takes
   * over - with the memory as it was before the request, so that what the
   * request taught the mapping (a setpoint, a level) goes back with it if
   * the request fails. Otherwise an off thermostat would keep showing a
   * dial value that went nowhere.
   */
  local: { intent: Intent; seq: number; sentTMs: number; memoryBefore: M } | null;
  /** Whatever the mapping remembers between calls - last setpoints and modes. */
  memory: M;
  /** The values last sent out, so that only changes go out. */
  lastOut: OutValues | null;
  /** Everything sent out lately, so a late echo is still recognised as ours. */
  recentOut: { key: string; value: unknown; tMs: number }[];
  /** When the last few requests were made, to catch a feedback loop. */
  sentTMs: number[];
  /** Counts the intents sent, to recognise their verdicts. */
  seq: number;
}

export interface AdapterMapping<I, M> {
  /** Whether the control view knows enough for this role to speak. */
  ready(control: TrumaControl): boolean;
  /** The values the outside system should show for this control view. */
  toOut(control: TrumaControl, memory: M): { out: OutValues; memory: M };
  /**
   * What an inbound message asks for, or null when it asks nothing of the
   * bus - a remembered setpoint, say. `note` is for the status line.
   */
  fromIn(
    message: I,
    control: TrumaControl,
    memory: M,
  ): { intent: Intent | null; memory: M; note?: string; remember?: RememberRequest };
  /** True when the inbound message is our own output coming back. */
  /**
   * Whether this message is only the integration repeating what we sent.
   * `recent` answers for anything sent within {@link ECHO_WINDOW_MS}, which
   * is what a late echo needs; `lastOut` is the newest values alone.
   */
  echo(
    message: I,
    lastOut: OutValues | null,
    recent: (key: string, value: unknown) => boolean,
  ): boolean;
}

export interface StepResult<M> {
  state: AdapterState<M>;
  /** Values to send out, or null when nothing changed. */
  emit: OutValues | null;
  /** An intent to send to the heater, or null. */
  intent: Intent | null;
  /** The sequence number of that intent, to recognise its verdict later. */
  seq: number | null;
  /** A setpoint for the truma node to hold - not a command, nothing to wait on. */
  remember: RememberRequest | null;
  /** Something worth showing or logging. */
  note: string | null;
}

export function initialState<M>(memory: M): AdapterState<M> {
  return { control: null, local: null, memory, lastOut: null, recentOut: [], sentTMs: [], seq: 0 };
}

/** The keys of `next` whose values differ from `prev`; null when none do. */
export function changedValues(prev: OutValues | null, next: OutValues): OutValues | null {
  const out: OutValues = {};
  let any = false;
  for (const [key, value] of Object.entries(next)) {
    if (prev === null || prev[key] !== value) {
      out[key] = value;
      any = true;
    }
  }
  return any ? out : null;
}

/** Whether every value in `values` equals what was last sent out. */
export function sameAsLastOut(values: Record<string, unknown>, lastOut: OutValues | null): boolean {
  if (lastOut === null) return false;
  const keys = Object.keys(values);
  return keys.length > 0 && keys.every((k) => lastOut[k] === values[k]);
}

/**
 * The control view as the outside system should see it: what the node
 * reports, with the command in flight projected onto it, and then our own
 * just-sent intent on top while the node has not caught up with it.
 */
export function effectiveControl<M>(s: AdapterState<M>): TrumaControl | null {
  if (!s.control) return null;
  let c = s.control;
  if (c.pending) c = projectIntent(c, c.pending.intent);
  if (s.local) c = projectIntent(c, s.local.intent);
  return c;
}

export function step<I, M>(
  s: AdapterState<M>,
  input: AdapterInput<I>,
  mapping: AdapterMapping<I, M>,
  options: { revertAfterMs: number },
): StepResult<M> {
  const none = (state: AdapterState<M>, note: string | null = null): StepResult<M> => ({
    state,
    emit: null,
    intent: null,
    seq: null,
    remember: null,
    note,
  });

  /** Recompute the outbound values and return what changed. */
  const refresh = (
    state: AdapterState<M>,
    note: string | null = null,
    intent: Intent | null = null,
    seq: number | null = null,
  ): StepResult<M> => {
    const control = effectiveControl(state);
    if (!control || !mapping.ready(control)) return { ...none(state, note), intent, seq };
    const mapped = mapping.toOut(control, state.memory);
    const emit = changedValues(state.lastOut, mapped.out);
    // Keep what goes out for a while: the echo may be late (ECHO_WINDOW_MS).
    const recentOut = emit
      ? [
          ...state.recentOut.filter((e) => input.tMs - e.tMs < ECHO_WINDOW_MS),
          ...Object.entries(emit).map(([key, value]) => ({ key, value, tMs: input.tMs })),
        ]
      : state.recentOut;
    return {
      state: {
        ...state,
        memory: mapped.memory,
        lastOut: emit ? mapped.out : state.lastOut,
        recentOut,
      },
      emit,
      intent,
      seq,
      remember: null,
      note,
    };
  };

  /** Whether we sent this value for this key recently enough to own the echo. */
  const recent = (key: string, value: unknown): boolean =>
    s.recentOut.some(
      (e) => e.key === key && e.value === value && input.tMs - e.tMs < ECHO_WINDOW_MS,
    );

  switch (input.kind) {
    case 'state': {
      let local = s.local;
      // The node now carries the command we sent - on its own or folded into
      // a newer one with more in it; its view is better than ours, since it
      // will see the verdict first.
      if (local && input.control.pending && covers(input.control.pending.intent, local.intent))
        local = null;
      return refresh({ ...s, control: input.control, local });
    }

    case 'integration': {
      const control = effectiveControl(s);
      if (!control || !mapping.ready(control)) {
        return none(s, 'ignored: no state from the heater yet');
      }
      if (mapping.echo(input.message, s.lastOut, recent)) return none(s);
      const read = mapping.fromIn(input.message, control, s.memory);
      const withMemory = { ...s, memory: read.memory };
      if (!read.intent) {
        return { ...refresh(withMemory, read.note ?? null), remember: read.remember ?? null };
      }
      // A loop breaker. Nothing a person does moves one control this often,
      // and a heater takes tens of seconds per command, so this can only be
      // the integration and this node talking to each other.
      const sentTMs = [...s.sentTMs.filter((t) => input.tMs - t < LOOP_WINDOW_MS), input.tMs];
      if (sentTMs.length > LOOP_LIMIT) {
        return none(
          { ...withMemory, sentTMs },
          `ignored: ${sentTMs.length} changes in ${Math.round(LOOP_WINDOW_MS / 1000)}s - the control and this node are in a loop`,
        );
      }
      const seq = s.seq + 1;
      const local = { intent: read.intent, seq, sentTMs: input.tMs, memoryBefore: s.memory };
      return refresh({ ...withMemory, local, seq, sentTMs }, read.note ?? null, read.intent, seq);
    }

    case 'verdict': {
      if (!input.mine || !s.local) return none(s);
      // Three moves of a dial within a second are three requests, and the
      // node replaces each with the next: the first two come back cancelled
      // while the dial shows the third. A verdict on a request this adapter
      // has since superseded says nothing about the one it is showing.
      if (input.seq !== undefined && input.seq !== s.local.seq) return none(s);
      // Either way the command is over. On failure the real values come back
      // out right now. On success nothing goes out: the state that carries
      // the confirmed values is on its way, and recomputing from the last
      // state before it arrives would show the old values for a moment.
      if (input.ok) return none({ ...s, local: null });
      return refresh(
        { ...s, local: null, memory: s.local.memoryBefore },
        `reverted: ${input.detail}`,
      );
    }

    case 'tick': {
      if (!s.local || input.tMs - s.local.sentTMs < options.revertAfterMs) return none(s);
      return refresh(
        { ...s, local: null, memory: s.local.memoryBefore },
        'reverted: no verdict from the heater',
      );
    }
  }
}
