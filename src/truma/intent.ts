/**
 * What a flow asks for, in the words a person would use.
 *
 * The planner (command.ts) speaks protocol: a room target in °C or null, a
 * heating mode that is really a fan level, hot water as one of four numbers.
 * A flow driving this from a thermostat tile or a switch on a dashboard
 * thinks in "heating on", "water hot", "AC off". This module is the
 * translation, and the only shape the node and the CLI accept:
 *
 *   { "heating": { "on": true, "mode": "eco", "target": 19 } }
 *   { "water":   { "mode": "hot" } }
 *   { "ac":      { "on": true, "mode": "cool", "fan": "low", "target": 22 } }
 *   { "energy":  { "source": "mix", "power": 1800 } }
 *
 * `on` is a shorthand that needs the current values to resolve - "on" keeps
 * the mode the appliance already runs in, and only falls back to a default
 * when it was off - so resolution takes them as an argument.
 *
 * Pure: a payload in, an intent or a reason out.
 */

import type {
  AcFanLabel,
  AcModeLabel,
  ClockTime,
  EnergySourceLabel,
  HeatingModeLabel,
  TrumaCommandInput,
  WaterLabel,
} from './command.js';
import { EL_POWERS } from './command.js';

export interface Intent {
  heating?: { on?: boolean; mode?: HeatingModeLabel; target?: number | null };
  water?: { mode?: WaterLabel };
  ac?: { on?: boolean; mode?: AcModeLabel; fan?: AcFanLabel; target?: number | null };
  energy?: { source?: EnergySourceLabel; power?: number };
}

export type ParsedIntent = { ok: true; intent: Intent } | { ok: false; error: string };

/**
 * Not a command: a setpoint chosen while the appliance is off, for the truma
 * node to hold and publish as the control view's `nextTarget`, so that every
 * adapter switches on at it. Nothing goes to the bus and nothing waits on a
 * verdict. `{ "remember": { "heating": { "target": 23 } } }` on the input.
 */
export interface RememberRequest {
  heating?: { target: number };
  ac?: { target: number };
}

export function parseRemember(
  value: unknown,
): { ok: true; remember: RememberRequest } | { ok: false; error: string } {
  if (typeof value !== 'object' || value === null) {
    return { ok: false, error: 'remember must be an object such as {"heating":{"target":23}}' };
  }
  const v = value as Record<string, unknown>;
  const out: RememberRequest = {};
  const take = (key: 'heating' | 'ac', min: number, max: number) => {
    if (v[key] === undefined) return null;
    const t = (v[key] as { target?: unknown } | null)?.target;
    if (typeof t !== 'number' || !Number.isFinite(t) || t < min || t > max) {
      return `remember.${key}.target must be a number from ${min} to ${max}`;
    }
    out[key] = { target: Math.round(t) };
    return null;
  };
  const error = take('heating', 5, 30) ?? take('ac', 16, 30);
  if (error) return { ok: false, error };
  if (!out.heating && !out.ac) return { ok: false, error: 'remember names neither heating nor ac' };
  return { ok: true, remember: out };
}

/**
 * A clock write: `{ "clock": "now" }` for the host's time at that moment, or
 * `{ "clock": "HH:MM" }` / `"HH:MM:SS"` for a given one. Not a setpoint: it
 * is not merged with anything, and goes to the bus on its own.
 */
export type ClockRequest = 'now' | ClockTime;

export function parseClock(
  value: unknown,
): { ok: true; clock: ClockRequest } | { ok: false; error: string } {
  if (value === 'now') return { ok: true, clock: 'now' };
  const bad = {
    ok: false as const,
    error: 'clock must be "now" or a time such as "14:05" or "14:05:30"',
  };
  if (typeof value !== 'string') return bad;
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (!m) return bad;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  const seconds = m[3] === undefined ? 0 : Number(m[3]);
  if (hours > 23 || minutes > 59 || seconds > 59) {
    return { ok: false, error: `clock ${JSON.stringify(value)} is not a time of day` };
  }
  return { ok: true, clock: { hours, minutes, seconds } };
}

export const HEATING_MODES: readonly HeatingModeLabel[] = ['off', 'eco', 'high', 'boost'];
export const WATER_MODES: readonly WaterLabel[] = ['off', 'eco', 'hot', 'boost'];
export const AC_MODES: readonly AcModeLabel[] = ['off', 'vent', 'cool', 'hot', 'auto'];
export const AC_FANS: readonly AcFanLabel[] = ['low', 'mid', 'high', 'night'];
export const ENERGY_SOURCES: readonly EnergySourceLabel[] = ['gas', 'electricity', 'mix'];

const SECTIONS = ['heating', 'water', 'ac', 'energy'] as const;
type Section = (typeof SECTIONS)[number];
const FIELDS: Readonly<Record<Section, readonly string[]>> = {
  heating: ['on', 'mode', 'target'],
  water: ['mode'],
  ac: ['on', 'mode', 'fan', 'target'],
  energy: ['source', 'power'],
};

/** For error messages and help text: the smallest useful command. */
export const INTENT_EXAMPLE = '{"heating":{"on":true,"target":19}}';

/** The modes an appliance runs in, as the state reports them; null when unknown. */
export interface CurrentModes {
  heating: HeatingModeLabel | null;
  ac: AcModeLabel | null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function checkEnum<T extends string>(
  path: string,
  value: unknown,
  allowed: readonly T[],
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) return undefined;
  return `${path} must be one of ${allowed.join(', ')}; got ${JSON.stringify(value)}`;
}

function checkOn(path: string, value: unknown): string | undefined {
  if (value === undefined || typeof value === 'boolean') return undefined;
  return `${path} must be true or false; got ${JSON.stringify(value)}`;
}

function checkTarget(path: string, value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return undefined;
  return `${path} must be a number of °C or null; got ${JSON.stringify(value)}`;
}

function checkPower(path: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number' && EL_POWERS.includes(value)) return undefined;
  return `${path} must be one of ${EL_POWERS.join(', ')} W; got ${JSON.stringify(value)}`;
}

/**
 * Read an intent out of a payload. Shape and vocabulary are checked here, so
 * a mistyped request fails on the input with a reason; ranges and the merge
 * into the current settings are the planner's, and fail on the command output.
 */
export function parseIntent(payload: unknown): ParsedIntent {
  if (!isRecord(payload)) {
    return {
      ok: false,
      error: `payload must be an object such as ${INTENT_EXAMPLE}, got ${
        payload === null ? 'null' : Array.isArray(payload) ? 'an array' : typeof payload
      }`,
    };
  }
  const keys = Object.keys(payload);
  const unknown = keys.filter((k) => !(SECTIONS as readonly string[]).includes(k));
  if (unknown.length > 0) {
    return {
      ok: false,
      error: `unknown field(s) ${unknown.join(', ')}; expected only ${SECTIONS.join(', ')}`,
    };
  }
  if (keys.length === 0) {
    return { ok: false, error: `nothing to set; expected one of ${SECTIONS.join(', ')}` };
  }

  const intent: Intent = {};
  let fields = 0;
  for (const section of SECTIONS) {
    const value = payload[section];
    if (value === undefined) continue;
    if (!isRecord(value)) {
      return { ok: false, error: `${section} must be an object; got ${JSON.stringify(value)}` };
    }
    const bad = Object.keys(value).filter((k) => !FIELDS[section].includes(k));
    if (bad.length > 0) {
      return {
        ok: false,
        error: `unknown field(s) ${bad.map((k) => `${section}.${k}`).join(', ')}; expected only ${FIELDS[section].map((k) => `${section}.${k}`).join(', ')}`,
      };
    }
    if (Object.keys(value).length === 0) {
      return { ok: false, error: `nothing to set in ${section}` };
    }
    fields += Object.keys(value).length;

    const problems = [
      checkOn(`${section}.on`, value.on),
      section === 'heating' ? checkEnum('heating.mode', value.mode, HEATING_MODES) : undefined,
      section === 'water' ? checkEnum('water.mode', value.mode, WATER_MODES) : undefined,
      section === 'ac' ? checkEnum('ac.mode', value.mode, AC_MODES) : undefined,
      section === 'ac' ? checkEnum('ac.fan', value.fan, AC_FANS) : undefined,
      checkTarget(`${section}.target`, value.target),
      section === 'energy' ? checkEnum('energy.source', value.source, ENERGY_SOURCES) : undefined,
      section === 'energy' ? checkPower('energy.power', value.power) : undefined,
    ].filter((p): p is string => p !== undefined);
    if (problems.length > 0) return { ok: false, error: problems.join('; ') };
    // Gas has no electric power; asking for both is a contradiction, not a merge.
    if (section === 'energy' && value.source === 'gas' && value.power !== undefined) {
      return { ok: false, error: 'energy.source is gas but energy.power is set' };
    }

    // "on: true, mode: off" asks for two things at once; refuse rather than pick.
    if (value.on === true && value.mode === 'off') {
      return { ok: false, error: `${section}.on is true but ${section}.mode is off` };
    }
    if (value.on === false && value.mode !== undefined && value.mode !== 'off') {
      return { ok: false, error: `${section}.on is false but ${section}.mode is ${value.mode}` };
    }
    (intent as Record<string, unknown>)[section] = { ...value };
  }
  if (fields === 0)
    return { ok: false, error: `nothing to set; expected one of ${SECTIONS.join(', ')}` };
  return { ok: true, intent };
}

/**
 * Resolve an intent into what the planner takes.
 *
 * `on: true` without a mode keeps the current mode when the appliance is
 * already running, and switches it on in `eco` (heating) or `auto` (AC) when
 * it was off. `on: false` is simply the mode `off`; anything else given
 * alongside it is dropped, since the planner zeroes it anyway. A target on
 * its own passes through: the planner already treats a room target alone as
 * "switch on at this temperature". Energy passes through as it is; the
 * planner couples source and power.
 */
export function toCommandInput(intent: Intent, current: CurrentModes): TrumaCommandInput {
  const out: TrumaCommandInput = {};
  const h = intent.heating;
  if (h) {
    if (h.on === false) out.heatingMode = 'off';
    else {
      if (h.mode !== undefined) out.heatingMode = h.mode;
      else if (h.on === true)
        out.heatingMode = current.heating && current.heating !== 'off' ? current.heating : 'eco';
      if (h.target !== undefined) out.targetTempRoom = h.target;
    }
  }
  if (intent.water?.mode !== undefined) out.targetTempWater = intent.water.mode;
  const a = intent.ac;
  if (a) {
    const ac: NonNullable<TrumaCommandInput['ac']> = {};
    if (a.on === false) ac.mode = 'off';
    else {
      if (a.mode !== undefined) ac.mode = a.mode;
      else if (a.on === true) ac.mode = current.ac && current.ac !== 'off' ? current.ac : 'auto';
      if (a.fan !== undefined) ac.fanSpeed = a.fan;
      if (a.target !== undefined) ac.targetTemp = a.target;
    }
    out.ac = ac;
  }
  const e = intent.energy;
  if (e) {
    const energy: NonNullable<TrumaCommandInput['energy']> = {};
    if (e.source !== undefined) energy.source = e.source;
    if (e.power !== undefined) energy.power = e.power;
    out.energy = energy;
  }
  return out;
}

/** What a heating or air-conditioning section asks of its appliance. */
export type Ask = 'on' | 'off' | undefined;

type ApplianceSection = NonNullable<Intent['heating'] | Intent['ac']>;

/**
 * On, off, or neither: `on: true`, a mode other than off and a room target
 * all mean on; `on: false`, the mode off and a null or zero target all mean
 * off; a fan on its own asks nothing of the on/off.
 */
export function sectionAsk(s: ApplianceSection | undefined): Ask {
  if (!s) return undefined;
  if (s.on === false || s.mode === 'off') return 'off';
  if (s.on === true || s.mode !== undefined) return 'on';
  if (s.target === null || s.target === 0) return 'off';
  if (typeof s.target === 'number') return 'on';
  return undefined;
}

/**
 * Whether what `local` asked for is carried by `pending`: a newer request
 * that keeps an older one's content, or the node's pending command seen from
 * the adapter that sent part of it. Semantic, not field equality - "on" is
 * covered by any switched-on section, whatever mode it resolved to - and
 * everything the older request named has to be there with the same value.
 */
export function covers(pending: Intent, local: Intent): boolean {
  for (const key of ['heating', 'ac'] as const) {
    const l = local[key] as ApplianceSection | undefined;
    if (!l) continue;
    const p = pending[key] as ApplianceSection | undefined;
    const ask = sectionAsk(l);
    if (ask === 'off') {
      if (sectionAsk(p) !== 'off') return false;
      continue;
    }
    if (!p) return false;
    if (ask === 'on' && sectionAsk(p) !== 'on') return false;
    for (const field of ['mode', 'target', 'fan'] as const) {
      const v = (l as Record<string, unknown>)[field];
      if (v === undefined || v === null) continue;
      const pv = (p as Record<string, unknown>)[field];
      // A boost the node sends as high (see desired.ts, `boostAllowed`) is
      // carried by the high. Taken as a rule, since a pending command does not
      // say which it was: an unrelated older high also covers a boost then,
      // and an adapter may show high for one state message before the boost
      // it asked for is pending - rare, brief, and the better side to err on.
      if (field === 'mode' && v === 'boost' && pv === 'high') continue;
      if (pv !== v) return false;
    }
  }
  if (local.water?.mode !== undefined && pending.water?.mode !== local.water.mode) return false;
  if (local.energy) {
    for (const field of ['source', 'power'] as const) {
      const v = local.energy[field];
      if (v !== undefined && pending.energy?.[field] !== v) return false;
    }
  }
  return true;
}
