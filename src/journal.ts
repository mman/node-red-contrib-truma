/**
 * The paper trail: one line in Node-RED's log, at its default level, for each
 * thing worth knowing about afterwards - what a flow asked for, what went to
 * the bus and how it ended, and what the CP Plus changed by itself. Nothing
 * for the ordinary chatter: temperatures drifting, the clock ticking, frames
 * going by. That is what the `logFrames` option is for.
 *
 * Pure: words out of intents, inputs and state pairs. The node decides when
 * to say them.
 */

import type { TrumaCommandInput } from './truma/command.js';
import type { Intent } from './truma/intent.js';
import type { TrumaState } from './truma/state.js';

const temp = (c: number | null | undefined): string =>
  c === null || c === undefined || c === 0 ? 'off' : `${c} °C`;

/** A request in the words it was made in: "heating on high 22 °C; water hot". */
export function describeIntent(intent: Intent): string {
  const parts: string[] = [];
  if (intent.heating) {
    const h = intent.heating;
    const words = ['heating'];
    if (h.on !== undefined) words.push(h.on ? 'on' : 'off');
    if (h.mode !== undefined) words.push(h.mode);
    if (h.target !== undefined) words.push(temp(h.target));
    parts.push(words.join(' '));
  }
  if (intent.water) parts.push(`water ${intent.water.mode ?? '?'}`);
  if (intent.ac) {
    const a = intent.ac;
    const words = ['AC'];
    if (a.on !== undefined) words.push(a.on ? 'on' : 'off');
    if (a.mode !== undefined) words.push(a.mode);
    if (a.fan !== undefined) words.push(`fan ${a.fan}`);
    if (a.target !== undefined) words.push(temp(a.target));
    parts.push(words.join(' '));
  }
  if (intent.energy) {
    const e = intent.energy;
    const words = ['energy'];
    if (e.source !== undefined) words.push(e.source);
    if (e.power !== undefined) words.push(`${e.power} W`);
    parts.push(words.join(' '));
  }
  return parts.join('; ') || 'nothing';
}

/** What goes to the planner, in the same words: "heating high 22 °C; water 60 °C". */
export function describeInput(input: TrumaCommandInput): string {
  const parts: string[] = [];
  if (input.heatingMode !== undefined || input.targetTempRoom !== undefined) {
    const words = ['heating'];
    if (input.heatingMode !== undefined) words.push(input.heatingMode);
    if (input.targetTempRoom !== undefined) words.push(temp(input.targetTempRoom));
    parts.push(words.join(' '));
  }
  if (input.targetTempWater !== undefined) {
    const w = input.targetTempWater;
    parts.push(`water ${typeof w === 'number' ? temp(w) : w}`);
  }
  if (input.ac) {
    const words = ['AC'];
    if (input.ac.mode !== undefined) words.push(input.ac.mode);
    if (input.ac.fanSpeed !== undefined) words.push(`fan ${input.ac.fanSpeed}`);
    if (input.ac.targetTemp !== undefined) words.push(temp(input.ac.targetTemp));
    parts.push(words.join(' '));
  }
  if (input.energy) {
    const words = ['energy'];
    if (input.energy.source !== undefined) words.push(input.energy.source);
    if (input.energy.power !== undefined) words.push(`${input.energy.power} W`);
    parts.push(words.join(' '));
  }
  return parts.join('; ') || 'nothing';
}

/**
 * Who sent a message: an adapter, by the tag it puts on its intents, or the
 * flow. `nameOf` turns a node id into something a person recognises.
 */
export function sourceOf(msg: object, nameOf: (id: string) => string | undefined): string {
  const tagged = msg as Record<string, unknown>;
  for (const [tag, kind] of [
    ['_trumaVictron', 'victron'],
    ['_trumaHomekit', 'homekit'],
  ] as const) {
    const t = tagged[tag] as { node?: string } | undefined;
    if (t && typeof t.node === 'string') return `${kind} ${nameOf(t.node) ?? t.node}`;
  }
  return 'flow';
}

type Labelled = { label: string } | null | undefined;
const label = (v: Labelled): string | null => (v ? v.label : null);

/**
 * What changed between two states that is worth a line: the settings someone
 * or something chose, the air conditioner's mode, the heater's status and
 * error code. Not the measurements, not the clock, not the display's echo of
 * the settings, not the bookkeeping. Each as "what before → after", or just
 * "what after" the first time a value is seen.
 */
export function majorChanges(before: TrumaState, after: TrumaState): string[] {
  const out: string[] = [];
  const say = (what: string, a: string | null, b: string | null) => {
    if (a === b) return;
    if (b === null) return;
    out.push(a === null ? `${what} ${b}` : `${what} ${a} → ${b}`);
  };
  // The state keeps a target as null while the appliance is off. Once the
  // settings are known that null is a value - off - and a target going to
  // null is the switch-off, which is worth a line; before they are known it
  // is only ignorance, and says nothing.
  const t = (c: number | null, known: boolean): string | null =>
    c === null ? (known ? 'off' : null) : temp(c);
  const w = (c: number | null, known: boolean): string | null =>
    c === null ? (known ? 'off' : null) : c === 0 ? 'off' : c === 200 ? 'boost' : `${c} °C`;
  const n = (v: number | null, unit: string): string | null => (v === null ? null : `${v}${unit}`);

  const s0 = before.settings;
  const s1 = after.settings;
  const k0 = before.meta.settingsKnown;
  const k1 = after.meta.settingsKnown;
  say('heating', label(s0.heatingMode), label(s1.heatingMode));
  say('room target', t(s0.targetTempRoom, k0), t(s1.targetTempRoom, k1));
  say('water target', w(s0.targetTempWater, k0), w(s1.targetTempWater, k1));
  say('energy', label(s0.energyMix), label(s1.energyMix));
  say('power', n(s0.elPowerLevel, ' W'), n(s1.elPowerLevel, ' W'));
  say('status', label(s0.operatingStatus), label(s1.operatingStatus));
  // An error code of 0 is "none", and worth saying when it clears.
  const err = (e: number | null): string | null =>
    e === null ? null : e === 0 ? 'none' : String(e);
  say('error code', err(s0.errorCode), err(s1.errorCode));

  // The air conditioner reports no target while it is not cooling or heating;
  // once its frame has been seen at all, that too is a value.
  const a0 = before.ac;
  const a1 = after.ac;
  say('AC', label(a0.mode), label(a1.mode));
  say('AC fan', label(a0.fanSpeed), label(a1.fanSpeed));
  say('AC target', t(a0.targetTemp, a0.mode !== null), t(a1.targetTemp, a1.mode !== null));
  return out;
}
