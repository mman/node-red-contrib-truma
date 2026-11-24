/**
 * One desired state per appliance, owned by the truma node while a command is
 * in flight.
 *
 * A person does one thing in several moves: heating on, 22 °C, the level to
 * high, within a few seconds and often from more than one control. Each move
 * arrives as its own intent, and the worker holds one command at a time, so
 * a newer request has to carry the content of the one it replaces or the
 * earlier moves are lost. This is that merge: the request is laid over what
 * is already asked for, section by section, and the result is the whole of
 * what the person wants from that appliance.
 *
 * It also fills what a switch-on does not name, from what the node holds as
 * the next values - the setpoint a slider chose while the appliance was off,
 * the fan the air conditioner last ran at - so that no control has to carry
 * a copy of them that may be stale.
 *
 * Pure: the pending intent, the request and the bus's view in; the merged
 * intent out.
 */

import type { AcFanLabel, AcModeLabel, HeatingModeLabel } from './command.js';
import { sectionAsk, type Intent } from './intent.js';

export interface MergeContext {
  /** What the bus reports the appliances are doing; null when unknown. */
  bus: {
    heating: HeatingModeLabel | null;
    ac: AcModeLabel | null;
    /** The room setpoint the heater runs at; null when off or unknown. */
    heatingTarget?: number | null;
    /** The room temperature, from the settings or the display; null when unknown. */
    roomTemp?: number | null;
  };
  /** The next values the node holds; see TrumaControl.heating.nextTarget. */
  remembered: {
    heating: number | null;
    ac: number | null;
    acFan: AcFanLabel | null;
  };
}

type Heating = NonNullable<Intent['heating']>;
type Ac = NonNullable<Intent['ac']>;

/** Drop the keys that carry no value, so a merge never sees `target: undefined`. */
function defined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** The base section with its "off" markers removed: a switch-on starts from what else it named. */
function withoutOff<S extends Heating | Ac>(s: S | undefined): Partial<S> {
  if (!s) return {};
  const out = { ...s } as Record<string, unknown>;
  if (out.on === false) delete out.on;
  if (out.mode === 'off') delete out.mode;
  if (out.target === null || out.target === 0) delete out.target;
  return out as Partial<S>;
}

function running<T extends string>(mode: T | null): mode is Exclude<T, 'off'> {
  return mode !== null && mode !== 'off';
}

function mergeHeating(
  base: Heating | undefined,
  request: Heating | undefined,
  ctx: MergeContext,
  notes: string[],
): Heating | undefined {
  if (!request) return base ? { ...base } : undefined;
  const ask = sectionAsk(request);
  if (ask === 'off') return { on: false };
  if (ask === undefined) return defined({ ...base, ...request });
  const named: Heating = defined({ ...withoutOff(base), ...request });
  const baseMode = base?.mode !== undefined && base.mode !== 'off' ? base.mode : undefined;
  let mode = request.mode ?? baseMode ?? (running(ctx.bus.heating) ? ctx.bus.heating : 'eco');
  // Running, the seed carries the setpoint; off, the next one the node holds.
  let target = named.target;
  if (target === undefined && !running(ctx.bus.heating) && ctx.remembered.heating !== null)
    target = ctx.remembered.heating;
  // Whatever would put boost on the bus is judged by the panel's rule - the
  // request's own boost, a pending one, or the level already running when
  // only the setpoint moves - because the write carries the level either way,
  // and the panel will not keep it. Said in the notes, as the request itself
  // may never have mentioned boost.
  if (
    mode === 'boost' &&
    !boostAllowed(target ?? ctx.bus.heatingTarget ?? null, ctx.bus.roomTemp)
  ) {
    mode = 'high';
    const source =
      request.mode === 'boost'
        ? 'boost asked for'
        : baseMode === 'boost'
          ? 'boost pending'
          : 'boost running';
    notes.push(
      `${source}, high sent: the room is not more than ${BOOST_MIN_DIFFERENCE_C} °C below the target, so the panel would not keep boost`,
    );
  }
  // In a fixed order, so that the same wish always reads the same.
  return defined({ on: true, mode, target });
}

/** Boost needs the setpoint this far above the room, by Truma's CP Plus instructions. */
export const BOOST_MIN_DIFFERENCE_C = 10;

/**
 * Whether the panel would offer boost. Its instructions say: only when the
 * selected room temperature is more than 10 °C above the current one. Below
 * that the panel hides the level - and takes it from the bus all the same,
 * reports it for some forty seconds, then drops back to eco by itself, so a
 * boost sent then ends as eco and is never confirmed. High is what was
 * meant. With the room temperature or the target unknown, the panel decides.
 *
 * Room heating only. Hot water's `boost` is a different thing - a water
 * setpoint, not a fan level - and no room temperature has any say in it.
 */
export function boostAllowed(target: number | null, roomTemp: number | null | undefined): boolean {
  if (target === null || roomTemp === null || roomTemp === undefined) return true;
  return target - roomTemp > BOOST_MIN_DIFFERENCE_C;
}

function mergeAc(base: Ac | undefined, request: Ac | undefined, ctx: MergeContext): Ac | undefined {
  if (!request) return base ? { ...base } : undefined;
  const ask = sectionAsk(request);
  if (ask === 'off') return { on: false };
  if (ask === undefined) return defined({ ...base, ...request });
  const named: Ac = defined({ ...withoutOff(base), ...request });
  const baseMode = base?.mode !== undefined && base.mode !== 'off' ? base.mode : undefined;
  const mode = request.mode ?? baseMode ?? (running(ctx.bus.ac) ? ctx.bus.ac : 'auto');
  const off = !running(ctx.bus.ac);
  // Vent has no setpoint; auto chooses its own fan, and the planner refuses one named for it.
  let target = named.target;
  if (mode !== 'vent' && target === undefined && off && ctx.remembered.ac !== null)
    target = ctx.remembered.ac;
  let fan = named.fan;
  if (mode === 'auto') {
    if (request.fan === undefined) fan = undefined;
  } else if (fan === undefined && off && ctx.remembered.acFan !== null) {
    fan = ctx.remembered.acFan;
  }
  return defined({ on: true, mode, fan, target });
}

/**
 * Lay a request over the intent already pending, and fill what a switch-on
 * leaves unsaid.
 *
 *  - A section the request does not name stays as it was asked for.
 *  - A request that switches an appliance off discards everything else asked
 *    of it; one that switches it on starts from what else was asked and
 *    resolves the mode: the request's, else the pending one's, else the one
 *    the bus reports if running, else eco (heating) or auto (AC).
 *  - A request that switches one appliance on drops a pending switch-on of
 *    the other: the policy keeps them exclusive, and the newer wish wins. A
 *    request naming both on is left as it is, for the policy to refuse.
 *  - Energy: gas carries no power, and a power named on its own replaces a
 *    pending gas; both as the planner would otherwise refuse them.
 *
 * `notes` collects, in words, what was changed on the way and why - a boost
 * sent as high - for the log and the command's verdict.
 */
export function mergeIntent(
  base: Intent | null,
  request: Intent,
  ctx: MergeContext,
  notes: string[] = [],
): Intent {
  const b = base ?? {};
  const out: Intent = {};
  const heating = mergeHeating(b.heating, request.heating, ctx, notes);
  const ac = mergeAc(b.ac, request.ac, ctx);
  if (heating) out.heating = heating;
  if (ac) out.ac = ac;
  if (request.heating && !request.ac && sectionAsk(heating) === 'on' && sectionAsk(ac) === 'on')
    delete out.ac;
  if (request.ac && !request.heating && sectionAsk(ac) === 'on' && sectionAsk(heating) === 'on')
    delete out.heating;

  const water = request.water?.mode ?? b.water?.mode;
  if (water !== undefined) out.water = { mode: water };

  if (b.energy || request.energy) {
    const energy = defined({ ...b.energy, ...request.energy });
    if (request.energy?.source === 'gas') delete energy.power;
    if (
      request.energy?.power !== undefined &&
      request.energy.source === undefined &&
      b.energy?.source === 'gas'
    )
      delete energy.source;
    if (Object.keys(energy).length > 0) out.energy = energy;
  }
  return out;
}
