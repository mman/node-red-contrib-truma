/**
 * Heating and air conditioning are kept mutually exclusive.
 *
 * The bus only half demands it. The CP Plus itself drops the room heating
 * the moment the air conditioner is put into cool or hot from the panel -
 * seen in both sessions - yet it has held room heat, hot water and the
 * air conditioner's auto mode all at once, for seventeen seconds of the
 * panel walk-through, and nothing in the protocol couples the two
 * appliances. The Truma app enforces the rule in every direction on its
 * own: switching the heating on from it makes the box upload an AC-off
 * buffer before the heating one. So this policy is the app's rule, stricter
 * than the panel's only for vent and auto, for a vehicle in which running
 * the furnace and the compressor against each other is only ever a mistake.
 * It lives here in front of the planner so that the node, the CLI and
 * anything else that writes share it. It also makes "AC on" from a dashboard
 * a single command that turns the heating off on the way, rather than two
 * commands with a window between them: a heating command's uploads already
 * carry the air-conditioning buffer, so there is no cost.
 *
 * Hot water is left alone. It heats independently of the room, and the panel
 * proves it by holding water at 60 with the room heating off. So is the
 * energy selection, which chooses the fuel rather than an appliance.
 *
 * Pure: a request and the current values in, the request to send out.
 */

import type { TrumaCommandInput, WriteValues } from './command.js';

export interface PolicyCurrent {
  heatingOn: boolean;
  acOn: boolean;
}

export type PolicyResult =
  { ok: true; input: TrumaCommandInput; applied: string[] } | { ok: false; error: string };

/** What is currently running, read out of the values a write merges into. */
export function policyCurrent(values: WriteValues): PolicyCurrent {
  return { heatingOn: values.heating_mode !== 0, acOn: values.ac_mode !== 0 };
}

/** What a request asks of an appliance: switch it on, switch it off, or leave it be. */
type Ask = 'on' | 'off' | undefined;

function heatingAsk(input: TrumaCommandInput): Ask {
  if (input.heatingMode !== undefined) return input.heatingMode === 'off' ? 'off' : 'on';
  // A target alone switches the heating on, or off for null/0 - the planner's rule.
  if (input.targetTempRoom !== undefined) {
    return input.targetTempRoom === null || input.targetTempRoom === 0 ? 'off' : 'on';
  }
  return undefined;
}

function acAsk(input: TrumaCommandInput): Ask {
  const mode = input.ac?.mode;
  if (mode === undefined) return undefined;
  return mode === 'off' ? 'off' : 'on';
}

/**
 * Switching one appliance on switches the other off, when it is running.
 * Every AC mode counts, vent included: it is the same unit on the roof, and
 * the decision was that it and the furnace never run together.
 *
 * Only an appliance believed to be on is written off. Writing "AC off" over
 * an AC that is already off would also write its fan as off, where the real
 * box carries whatever speed frame 0x17 last showed - and the uploads are
 * kept byte-identical to the box's wherever the captures allow.
 */
export function applyExclusivity(input: TrumaCommandInput, current: PolicyCurrent): PolicyResult {
  const heating = heatingAsk(input);
  const ac = acAsk(input);
  if (heating === 'on' && ac === 'on') {
    return {
      ok: false,
      error: 'heating and air conditioning cannot both be on; ask for one of them',
    };
  }
  const applied: string[] = [];
  let out = input;
  if (heating === 'on' && ac === undefined && current.acOn) {
    out = { ...out, ac: { ...out.ac, mode: 'off' } };
    applied.push('air conditioning off');
  }
  if (ac === 'on' && heating === undefined && current.heatingOn) {
    out = { ...out, heatingMode: 'off' };
    applied.push('heating off');
  }
  return { ok: true, input: out, applied };
}
