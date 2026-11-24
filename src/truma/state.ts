/**
 * The accumulated picture of the heater, built up from decoded events.
 *
 * Two sections, kept apart on purpose:
 *
 *  - `settings` comes from the status buffers exchanged over the transport
 *    layer. These are the authoritative values, and the only ones that can be
 *    written back.
 *  - `display` comes from the broadcast frames 0x20-0x22 and mirrors the panel.
 *    It arrives without any handshake, so a passive listener sees it
 *    immediately, but it cannot be written and some of it is still guesswork.
 *
 * Values are null until something on the bus has told us what they are. A
 * consumer can therefore tell "off" from "not yet known", which matters when a
 * capture starts mid-conversation.
 */

import {
  CLOCK_MODE,
  CLOCK_SOURCE,
  ENERGY_MIX,
  HEATING_MODE,
  OPERATING_STATUS,
  enumerate,
  errorCodeFromBytes,
  tempFromCode,
  type Enumerated,
} from './conversions.js';
import type { TrumaEvent } from './decoder.js';
import type { DisplayFields } from './display.js';
import { AC_FAN_SPEED, AC_MODE } from './ac.js';
import {
  COMMAND_AC,
  COMMAND_AC_TIMER,
  COMMAND_ENERGY,
  COMMAND_STATUS,
  COMMAND_TIME,
  COMMAND_TIMER,
  decodeFields,
} from './fields.js';

export interface TrumaSettings {
  targetTempRoom: number | null;
  targetTempWater: number | null;
  currentTempRoom: number | null;
  currentTempWater: number | null;
  heatingMode: Enumerated | null;
  energyMix: Enumerated | null;
  /** Electric heating power in watts. */
  elPowerLevel: number | null;
  operatingStatus: Enumerated | null;
  /** Zero when there is no error. */
  errorCode: number | null;
  /** "HH:MM:SS" as the CP Plus reports its clock. */
  wallTime: string | null;
  clockMode: Enumerated | null;
  clockSource: Enumerated | null;
  timerActive: number | null;
  timerHeatingMode: Enumerated | null;
  timerTargetTempRoom: number | null;
  timerTargetTempWater: number | null;
  /** "HH:MM", or null when the timer has no start set. */
  timerStart: string | null;
  timerStop: string | null;
  /** The air-conditioning timer, same shape as the heating one. */
  acTimerActive: number | null;
  acTimerMode: Enumerated | null;
  acTimerFanSpeed: Enumerated | null;
  acTimerTargetTemp: number | null;
  acTimerStart: string | null;
  acTimerStop: string | null;
}

export interface TrumaDisplay {
  targetTempRoom: number | null;
  targetTempWater: number | null;
  currentTempRoom: number | null;
  currentTempWater: number | null;
  /** Supply voltage in volts. */
  voltage: number | null;
  energyMix: Enumerated | null;
  energyMode: Enumerated | null;
  energyMode2: Enumerated | null;
  ventMode: Enumerated | null;
  ventOrOperatingLevel: Enumerated | null;
  ventOrOperatingState: Enumerated | null;
  cpPlusDisplayStatus: Enumerated | null;
  heatingStatus: Enumerated | null;
  heatingStatus2: Enumerated | null;
}

/**
 * Air conditioning. Kept separate from `settings` because it is a different
 * appliance reported by different frames, and because much less of it is
 * understood.
 */
export interface TrumaAc {
  mode: Enumerated | null;
  fanSpeed: Enumerated | null;
  /** Target temperature in °C, or null when not cooling. */
  targetTemp: number | null;
  /** A second temperature the status frame carries; probably its own sensor. */
  ambientTemp: number | null;
}

export interface TrumaMeta {
  /**
   * True once the heating settings buffer (cid 0x33/0x32) has been seen, i.e.
   * the values in `settings` are real rather than merely not-yet-known.
   *
   * Specifically *not* set by any other buffer. The clock (0x15) and the AC
   * buffer (0x34) are status buffers too, and on a real bus the clock is often
   * the first to arrive - it has been observed 40 s ahead of the settings. A
   * flag that the clock could set would assert knowledge of the heating
   * settings while every one of those fields is still null, which is the exact
   * confusion between "unknown" and "off" this flag exists to prevent.
   */
  settingsKnown: boolean;
  /** Command ids seen, which says how much of the protocol this bus uses. */
  seenCids: number[];
  /**
   * Latest command counter the iNet box itself has used, i.e. the value a
   * writer must continue from. Taken only from the box's own uploads: the CP
   * Plus's pushes all carry zero, so they would reset this to nothing useful.
   */
  commandCounter: number | null;
  /**
   * The counter the CP Plus last echoed back in its counter-only 0x0D buffer,
   * which is how it acknowledges an upload. Matches `commandCounter` once the
   * box's latest upload has been accepted.
   */
  acknowledgedCounter: number | null;
  /** True when something other than us is answering as the iNet box. */
  inetboxPresent: boolean;
  /** Last data-pending flag the iNet box published. */
  dataPendingFlag: number | null;
  /** Time of the last decoded frame of any kind. */
  lastFrameTMs: number | null;
  /** Time of the last heating settings buffer, on the same basis as `settingsKnown`. */
  lastSettingsTMs: number | null;
  /** Time of the last status buffer of any command id. */
  lastBufferTMs: number | null;
  /** Time of the last display frame. */
  lastDisplayTMs: number | null;
}

export interface TrumaState {
  settings: TrumaSettings;
  display: TrumaDisplay;
  ac: TrumaAc;
  /** Bytes whose meaning is not yet known, so they are not silently lost. */
  unknown: Record<string, number>;
  meta: TrumaMeta;
}

export function emptyState(): TrumaState {
  return {
    settings: {
      targetTempRoom: null,
      targetTempWater: null,
      currentTempRoom: null,
      currentTempWater: null,
      heatingMode: null,
      energyMix: null,
      elPowerLevel: null,
      operatingStatus: null,
      errorCode: null,
      wallTime: null,
      clockMode: null,
      clockSource: null,
      timerActive: null,
      timerHeatingMode: null,
      timerTargetTempRoom: null,
      timerTargetTempWater: null,
      timerStart: null,
      timerStop: null,
      acTimerActive: null,
      acTimerMode: null,
      acTimerFanSpeed: null,
      acTimerTargetTemp: null,
      acTimerStart: null,
      acTimerStop: null,
    },
    display: {
      targetTempRoom: null,
      targetTempWater: null,
      currentTempRoom: null,
      currentTempWater: null,
      voltage: null,
      energyMix: null,
      energyMode: null,
      energyMode2: null,
      ventMode: null,
      ventOrOperatingLevel: null,
      ventOrOperatingState: null,
      cpPlusDisplayStatus: null,
      heatingStatus: null,
      heatingStatus2: null,
    },
    ac: { mode: null, fanSpeed: null, targetTemp: null, ambientTemp: null },
    unknown: {},
    meta: {
      settingsKnown: false,
      seenCids: [],
      commandCounter: null,
      acknowledgedCounter: null,
      inetboxPresent: false,
      dataPendingFlag: null,
      lastFrameTMs: null,
      lastSettingsTMs: null,
      lastBufferTMs: null,
      lastDisplayTMs: null,
    },
  };
}

type Scalar = number | Uint8Array;

/** How a status-buffer field becomes a settings field. */
interface Mapping {
  key: keyof TrumaSettings;
  map: (value: Scalar) => unknown;
}

const asTemp = (v: Scalar) => (typeof v === 'number' ? tempFromCode(v) : null);
const asNumber = (v: Scalar) => (typeof v === 'number' ? v : null);
const asEnum = (table: Readonly<Record<number, string>>) => (v: Scalar) =>
  typeof v === 'number' ? enumerate(table, v) : null;

const STATUS_MAPPINGS: Readonly<Record<string, Mapping>> = {
  target_temp_room: { key: 'targetTempRoom', map: asTemp },
  target_temp_water: { key: 'targetTempWater', map: asTemp },
  current_temp_room: { key: 'currentTempRoom', map: asTemp },
  current_temp_water: { key: 'currentTempWater', map: asTemp },
  heating_mode: { key: 'heatingMode', map: asEnum(HEATING_MODE) },
  energy_mix: { key: 'energyMix', map: asEnum(ENERGY_MIX) },
  el_power_level: { key: 'elPowerLevel', map: asNumber },
  operating_status: { key: 'operatingStatus', map: asEnum(OPERATING_STATUS) },
  error_code: {
    key: 'errorCode',
    map: (v) => (v instanceof Uint8Array ? errorCodeFromBytes(v) : null),
  },
};

const TIME_MAPPINGS: Readonly<Record<string, Mapping>> = {
  clock_mode: { key: 'clockMode', map: asEnum(CLOCK_MODE) },
  clock_source: { key: 'clockSource', map: asEnum(CLOCK_SOURCE) },
};

const TIMER_MAPPINGS: Readonly<Record<string, Mapping>> = {
  timer_active: { key: 'timerActive', map: asNumber },
  timer_heating_mode: { key: 'timerHeatingMode', map: asEnum(HEATING_MODE) },
  timer_target_temp_room: { key: 'timerTargetTempRoom', map: asTemp },
  timer_target_temp_water: { key: 'timerTargetTempWater', map: asTemp },
};

const AC_TIMER_MAPPINGS: Readonly<Record<string, Mapping>> = {
  ac_timer_active: { key: 'acTimerActive', map: asNumber },
  ac_timer_mode: { key: 'acTimerMode', map: asEnum(AC_MODE) },
  ac_timer_fan_speed: { key: 'acTimerFanSpeed', map: asEnum(AC_FAN_SPEED) },
  ac_timer_target_temp: { key: 'acTimerTargetTemp', map: asTemp },
};

/**
 * The air-conditioning and energy read forms repeat values the settings
 * buffer carries, measured in the same second; taking them keeps the
 * temperatures fresher between settings pushes. The AC values themselves
 * come from frame 0x17, which is broadcast every cycle.
 */
const AC_READ_MAPPINGS: Readonly<Record<string, Mapping>> = {
  energy_mix: STATUS_MAPPINGS.energy_mix!,
  el_power_level: STATUS_MAPPINGS.el_power_level!,
  current_temp_water: STATUS_MAPPINGS.current_temp_water!,
};

const ENERGY_MAPPINGS: Readonly<Record<string, Mapping>> = {
  energy_mix: STATUS_MAPPINGS.energy_mix!,
  el_power_level: STATUS_MAPPINGS.el_power_level!,
  target_temp_water: STATUS_MAPPINGS.target_temp_water!,
  current_temp_room: STATUS_MAPPINGS.current_temp_room!,
  current_temp_water: STATUS_MAPPINGS.current_temp_water!,
};

/** Which fields of which command become settings, keyed by the read-form cid. */
const MAPPINGS_BY_CID: Readonly<Record<number, Readonly<Record<string, Mapping>>>> = {
  [COMMAND_STATUS.cid]: STATUS_MAPPINGS,
  [COMMAND_TIME.cid]: TIME_MAPPINGS,
  [COMMAND_TIMER.cid]: TIMER_MAPPINGS,
  [COMMAND_AC_TIMER.cid]: AC_TIMER_MAPPINGS,
  [COMMAND_AC.cid]: AC_READ_MAPPINGS,
  [COMMAND_ENERGY.cid]: ENERGY_MAPPINGS,
};

function pad2(n: number): string {
  return n.toString().padStart(2, '0');
}

const DISPLAY_KEYS: readonly (keyof TrumaDisplay)[] = [
  'targetTempRoom',
  'targetTempWater',
  'currentTempRoom',
  'currentTempWater',
  'voltage',
  'energyMix',
  'energyMode',
  'energyMode2',
  'ventMode',
  'ventOrOperatingLevel',
  'ventOrOperatingState',
  'cpPlusDisplayStatus',
  'heatingStatus',
  'heatingStatus2',
];

/**
 * Fold one decoded event into the state, returning a new state object.
 *
 * Immutable so that a consumer can hold on to a snapshot and compare it with
 * the next one - which is what change-only emission needs.
 */
export function applyEvent(state: TrumaState, event: TrumaEvent): TrumaState {
  switch (event.kind) {
    case 'display': {
      const display = { ...state.display };
      const fields = event.fields as DisplayFields & Record<string, unknown>;
      for (const key of DISPLAY_KEYS) {
        const value = fields[key];
        if (value !== undefined) (display as Record<string, unknown>)[key] = value;
      }
      return {
        ...state,
        display,
        unknown: { ...state.unknown, ...event.fields.unknown },
        meta: { ...state.meta, lastFrameTMs: event.tMs, lastDisplayTMs: event.tMs },
      };
    }

    case 'ac': {
      const f = event.fields;
      return {
        ...state,
        ac: {
          mode: f.mode,
          fanSpeed: f.fanSpeed,
          targetTemp: f.targetTemp,
          // Only the status frame carries it; the change frame does not, and
          // must not blank what the status frame reported.
          ambientTemp: f.ambientTemp === undefined ? state.ac.ambientTemp : f.ambientTemp,
        },
        unknown: { ...state.unknown, ...f.unknown },
        meta: { ...state.meta, lastFrameTMs: event.tMs },
      };
    }

    case 'status-buffer': {
      const { buffer } = event;
      const meta: TrumaMeta = {
        ...state.meta,
        lastFrameTMs: event.tMs,
        lastBufferTMs: event.tMs,
        seenCids: state.meta.seenCids.includes(buffer.cid)
          ? state.meta.seenCids
          : [...state.meta.seenCids, buffer.cid].sort((a, b) => a - b),
      };
      // A buffer coming from the iNet box proves something else is already
      // acting as the slave - which is exactly what we must not collide with.
      if (event.direction === 'from-inetbox') {
        meta.inetboxPresent = true;
        // Only the box's own uploads carry the counter a writer must continue
        // from. The CP Plus's pushes all carry zero, and its counter-only 0x0D
        // buffer echoes the box's last value back as an acknowledgement; taking
        // either as "the" counter would hand a future writer a stale number.
        meta.commandCounter = buffer.commandCounter;
      } else if (buffer.counterOnly) {
        meta.acknowledgedCounter = buffer.commandCounter;
      }

      // A buffer that fails its own checksum, or arrived cut short, is not a
      // statement of the settings - it is damage, or a layout we have wrong -
      // and must not be allowed to overwrite good values or to claim that the
      // settings are now known. It is still recorded as having been seen.
      if (!buffer.checksumOk || buffer.truncated) return { ...state, meta };

      // The counter-only buffer carries no settings.
      if (buffer.counterOnly || !buffer.spec) return { ...state, meta };

      const settings = { ...state.settings };
      const unknown = { ...state.unknown };
      // The AC and energy read forms only repeat the settings buffer; the
      // box's write forms of them are what it asked for, not what is set.
      // The same for a clock write: the time is the panel's until it says so.
      const mappings =
        buffer.form === 'write' &&
        (buffer.spec.cid === COMMAND_AC.cid ||
          buffer.spec.cid === COMMAND_ENERGY.cid ||
          buffer.spec.cid === COMMAND_TIME.cid)
          ? {}
          : (MAPPINGS_BY_CID[buffer.spec.cid] ?? {});

      const raw: Record<string, Scalar> = {};
      for (const field of decodeFields(buffer.spec, buffer.payload, buffer.form)) {
        raw[field.name] = field.value;
        if (field.unknown) {
          if (typeof field.value === 'number') unknown[field.name] = field.value;
          continue;
        }
        const mapping = mappings[field.name];
        if (mapping) (settings as Record<string, unknown>)[mapping.key] = mapping.map(field.value);
      }

      // Fields assembled from several bytes, which no single mapping can do.
      if (buffer.spec.cid === COMMAND_TIME.cid && buffer.form !== 'write') {
        const h = raw.wall_time_hours;
        const m = raw.wall_time_minutes;
        const s = raw.wall_time_seconds;
        if (typeof h === 'number' && typeof m === 'number' && typeof s === 'number') {
          settings.wallTime = `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
        }
      }
      const pair = (hh: Scalar | undefined, mm: Scalar | undefined) =>
        typeof hh === 'number' && typeof mm === 'number' ? `${pad2(hh)}:${pad2(mm)}` : null;
      if (buffer.spec.cid === COMMAND_TIMER.cid) {
        settings.timerStart = pair(raw.timer_start_hours, raw.timer_start_minutes);
        settings.timerStop = pair(raw.timer_stop_hours, raw.timer_stop_minutes);
      }
      if (buffer.spec.cid === COMMAND_AC_TIMER.cid) {
        settings.acTimerStart = pair(raw.ac_timer_start_hours, raw.ac_timer_start_minutes);
        settings.acTimerStop = pair(raw.ac_timer_stop_hours, raw.ac_timer_stop_minutes);
      }

      const isSettings = buffer.spec.cid === COMMAND_STATUS.cid;
      return {
        ...state,
        settings,
        unknown,
        meta: {
          ...meta,
          settingsKnown: meta.settingsKnown || isSettings,
          lastSettingsTMs: isSettings ? event.tMs : meta.lastSettingsTMs,
          lastBufferTMs: event.tMs,
        },
      };
    }

    case 'data-pending':
      return {
        ...state,
        meta: {
          ...state.meta,
          dataPendingFlag: event.flag,
          // Only a slave publishes this frame, so seeing it answered at all
          // means an iNet box is on the bus.
          inetboxPresent: true,
          lastFrameTMs: event.tMs,
        },
      };

    case 'service':
      return {
        ...state,
        meta: {
          ...state.meta,
          inetboxPresent:
            state.meta.inetboxPresent || (event.direction === 'from-inetbox' && event.forUs),
          lastFrameTMs: event.tMs,
        },
      };

    case 'idle-slot':
      return { ...state, meta: { ...state.meta, lastFrameTMs: event.tMs } };

    case 'unanswered':
    case 'problem':
      return state;
  }
}

export function applyEvents(state: TrumaState, events: Iterable<TrumaEvent>): TrumaState {
  let next = state;
  for (const event of events) next = applyEvent(next, event);
  return next;
}

/**
 * Keys whose value changed between two states, as dotted paths.
 *
 * Timestamps in `meta` are excluded: they change on every frame, so including
 * them would make every comparison report a change and defeat the point.
 */
export function diffState(before: TrumaState, after: TrumaState): string[] {
  const changed: string[] = [];
  const compare = (section: 'settings' | 'display' | 'ac' | 'unknown', a: object, b: object) => {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const av = (a as Record<string, unknown>)[key];
      const bv = (b as Record<string, unknown>)[key];
      if (JSON.stringify(av ?? null) !== JSON.stringify(bv ?? null))
        changed.push(`${section}.${key}`);
    }
  };
  compare('settings', before.settings, after.settings);
  compare('display', before.display, after.display);
  compare('ac', before.ac, after.ac);
  compare('unknown', before.unknown, after.unknown);
  for (const key of [
    'settingsKnown',
    'commandCounter',
    'acknowledgedCounter',
    'inetboxPresent',
    'dataPendingFlag',
  ] as const) {
    if (JSON.stringify(before.meta[key]) !== JSON.stringify(after.meta[key])) {
      changed.push(`meta.${key}`);
    }
  }
  if (before.meta.seenCids.join() !== after.meta.seenCids.join()) changed.push('meta.seenCids');
  return changed;
}

/** A one-line summary, for a node status line or a terminal. */
export function summarise(state: TrumaState): string {
  const { settings, display } = state;
  const room = settings.currentTempRoom ?? display.currentTempRoom;
  const target = settings.targetTempRoom ?? display.targetTempRoom;
  const parts: string[] = [];
  if (room !== null && room !== undefined) parts.push(`${room.toFixed(1)}°C`);
  if (target !== null && target !== undefined) parts.push(`target ${target.toFixed(1)}`);
  else if (state.meta.settingsKnown) parts.push('target off');
  const mode = settings.heatingMode?.label ?? display.energyMode2?.label;
  if (mode) parts.push(mode);
  if (display.voltage !== null) parts.push(`${display.voltage.toFixed(1)}V`);
  return parts.join(' · ') || 'no data yet';
}
