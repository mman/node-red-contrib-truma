/**
 * Control views built from the real captures, one per decoded event, so that
 * anything mapping the control view - the adapters above all - is tested
 * against states the bus actually produced rather than ones written to suit.
 */
import { parseCapture } from '../src/capture/format.js';
import { replay } from '../src/replay.js';
import { deriveControl, type ControlInputs, type TrumaControl } from '../src/truma/control.js';
import { applyEvents, emptyState, type TrumaState } from '../src/truma/state.js';
import { fixture } from './helpers.js';

export type ControlStep = { tMs: number; state: TrumaState; control: TrumaControl };

const DEFAULTS: Omit<ControlInputs, 'state'> = {
  live: true,
  txEnabled: false,
  mode: 'passive',
  persistedAgeMs: null,
  pending: null,
};

/** Every step of a capture: the state after each event and its control view. */
export function controlSteps(
  name: string,
  overrides: Partial<Omit<ControlInputs, 'state'>> = {},
): ControlStep[] {
  const events = replay(parseCapture(fixture(name)).events).trumaEvents;
  let state = emptyState();
  const steps: ControlStep[] = [];
  for (const e of events) {
    state = applyEvents(state, [e]);
    steps.push({
      tMs: e.tMs,
      state,
      control: deriveControl({ ...DEFAULTS, ...overrides, state }),
    });
  }
  return steps;
}

/** The control view at the end of a capture. */
export function finalControl(
  name: string,
  overrides: Partial<Omit<ControlInputs, 'state'>> = {},
): TrumaControl {
  const steps = controlSteps(name, overrides);
  return steps[steps.length - 1]!.control;
}
