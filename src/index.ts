/**
 * The Node-RED node.
 *
 * A thin client of the worker that owns the serial port. The worker decodes
 * the bus and, in active mode, answers the CP Plus as the iNet box; this file
 * turns its messages into Node-RED messages, status and warnings, and turns
 * commands from a flow into messages to the worker.
 *
 * Three modes, chosen in the editor:
 *
 *  - passive  reads only, through a port type that cannot write. The default,
 *             and safe with a real iNet box on the bus.
 *  - dry-run  computes every answer the worker would give and reports it;
 *             never writes.
 *  - active   answers as the iNet box. Needs the confirmation checkbox, and
 *             even then the worker transmits only after listening for another
 *             box and hearing none, and stops the moment anything suggests one.
 *
 * Why a worker process: a LIN slave must start its response within a few
 * milliseconds of the header, and Node-RED's event loop is shared with every
 * other flow in the instance. The worker's own loop delay is reported in its
 * statistics and warned about when it would matter. A process rather than a
 * thread because the serial binding can only poll on a process's main loop;
 * see worker.ts.
 */

import type { Node, NodeAPI, NodeDef, NodeMessage } from 'node-red';
import { join } from 'node:path';
import { SILENCE_WARN_MS } from './bus.js';
import { LIN_BAUD_RATE } from './serial.js';
import { CaptureWriter } from './capture/writer.js';
import { renderTrumaEvent } from './render.js';
import { readPersisted, writePersisted } from './persist.js';
import {
  AC_TEMP_MAX,
  AC_TEMP_MIN,
  DEFAULT_TARGET_TEMP_AC,
  DEFAULT_TARGET_TEMP_ROOM,
  SEED_MAX_AGE_MS,
  type AcFanLabel,
  type AcModeLabel,
  type ClockTime,
  type HeatingModeLabel,
  type TrumaCommandInput,
} from './truma/command.js';
import { deriveControl, type PendingCommand } from './truma/control.js';
import { mergeIntent, type MergeContext } from './truma/desired.js';
import {
  AC_FANS,
  INTENT_EXAMPLE,
  covers,
  parseClock,
  parseIntent,
  parseRemember,
  sectionAsk,
  toCommandInput,
  type ClockRequest,
  type Intent,
  type RememberRequest,
} from './truma/intent.js';
import { COMMAND_TIMEOUT_MS, type CommandPhase } from './truma/slave.js';
import { describeClock } from './truma/command.js';
import { diffState, emptyState, summarise, type TrumaState } from './truma/state.js';
import { describeInput, describeIntent, majorChanges, sourceOf } from './journal.js';
import { GUARD_LISTEN_MS } from './worker-core.js';
import { createWorkerClient, type WorkerClientLike } from './worker-client.js';
import type { FromWorker, WorkerMode } from './worker-protocol.js';

/** Backoff between reopen attempts, as in the sibling pylontech node. */
export const RECONNECT_MIN_MS = 5_000;
export const RECONNECT_MAX_MS = 60_000;

/** Report the heater unavailable after this long with no status data. */
export const CP_PLUS_TIMEOUT_MS = 120_000;

/** How often the worker reports statistics, which drive the absence-of-traffic checks. */
export const WATCHDOG_INTERVAL_MS = 5_000;

/** Above this event-loop delay in the worker, warn that responses may be late. */
export const LOOP_DELAY_WARN_MS = 3;

/** How often the last-known state is written to disk, when something changed. */
export const PERSIST_INTERVAL_MS = 30_000;

/** A state change this soon after a command's verdict is logged as that command's. */
const RECENT_VERDICT_MS = 5_000;

export interface TrumaNodeDef extends NodeDef {
  port?: string;
  baud?: string | number;
  mode?: string;
  confirmActive?: boolean | string;
  persist?: boolean | string;
  defaultTargetTempRoom?: string | number;
  defaultTargetTempAc?: string | number;
  commandTimeoutS?: string | number;
  emitFrames?: boolean;
  emitOnChange?: boolean;
  minIntervalMs?: string | number;
  captureFile?: string;
  logFrames?: boolean;
  exclusivity?: boolean | string;
  /**
   * Timing knobs. Not in the editor: the defaults are right for a vehicle, and
   * these exist so that the reconnect, backoff, watchdog, silence and guard
   * paths can be exercised in seconds by a test rather than left to be found
   * in a van.
   */
  reconnectMinMs?: string | number;
  reconnectMaxMs?: string | number;
  watchdogIntervalMs?: string | number;
  silenceWarnMs?: string | number;
  listenMs?: string | number;
  seedMaxAgeMs?: string | number;
  uploadSequence?: string;
}

export interface TrumaSettings {
  port: string;
  baud: number;
  /** The mode the editor asked for. */
  mode: WorkerMode;
  /** The mode actually run: active without the confirmation falls back to dry-run. */
  effectiveMode: WorkerMode;
  confirmActive: boolean;
  persist: boolean;
  defaultTargetTempRoom: number;
  defaultTargetTempAc: number;
  commandTimeoutMs: number;
  emitFrames: boolean;
  emitOnChange: boolean;
  /** Never emit more often than this, however chatty the bus is. */
  minIntervalMs: number;
  captureFile?: string;
  logFrames: boolean;
  /** Heating on switches the AC off and vice versa; see truma/policy.ts. */
  exclusivity: boolean;
  reconnectMinMs: number;
  reconnectMaxMs: number;
  watchdogIntervalMs: number;
  silenceWarnMs: number;
  listenMs: number;
  seedMaxAgeMs: number;
  uploadSequence: 'full' | 'minimal';
}

function num(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

function mode(value: unknown): WorkerMode {
  return value === 'dry-run' || value === 'active' ? value : 'passive';
}

/**
 * Coerce the editor's values into settings.
 *
 * Exported and pure so it can be tested directly: the Node-RED editor hands
 * back strings for numeric fields, and silently treating "" as 0 for the baud
 * rate would be a confusing way to fail.
 */
export function readSettings(def: TrumaNodeDef): TrumaSettings {
  const asked = mode(def.mode);
  const confirmActive = bool(def.confirmActive, false);
  return {
    port: (def.port ?? '').trim() || '/dev/serial0',
    baud: Math.max(300, num(def.baud, LIN_BAUD_RATE)),
    mode: asked,
    effectiveMode: asked === 'active' && !confirmActive ? 'dry-run' : asked,
    confirmActive,
    persist: bool(def.persist, false),
    defaultTargetTempRoom: Math.min(
      30,
      Math.max(5, num(def.defaultTargetTempRoom, DEFAULT_TARGET_TEMP_ROOM)),
    ),
    defaultTargetTempAc: Math.min(
      AC_TEMP_MAX,
      Math.max(AC_TEMP_MIN, num(def.defaultTargetTempAc, DEFAULT_TARGET_TEMP_AC)),
    ),
    commandTimeoutMs: Math.max(1000, num(def.commandTimeoutS, COMMAND_TIMEOUT_MS / 1000) * 1000),
    emitFrames: bool(def.emitFrames, false),
    emitOnChange: bool(def.emitOnChange, true),
    minIntervalMs: Math.max(0, num(def.minIntervalMs, 1000)),
    captureFile: (def.captureFile ?? '').trim() || undefined,
    logFrames: bool(def.logFrames, false),
    exclusivity: bool(def.exclusivity, true),
    reconnectMinMs: Math.max(1, num(def.reconnectMinMs, RECONNECT_MIN_MS)),
    reconnectMaxMs: Math.max(1, num(def.reconnectMaxMs, RECONNECT_MAX_MS)),
    watchdogIntervalMs: Math.max(1, num(def.watchdogIntervalMs, WATCHDOG_INTERVAL_MS)),
    silenceWarnMs: Math.max(1, num(def.silenceWarnMs, SILENCE_WARN_MS)),
    listenMs: Math.max(1, num(def.listenMs, GUARD_LISTEN_MS)),
    seedMaxAgeMs: Math.max(1, num(def.seedMaxAgeMs, SEED_MAX_AGE_MS)),
    uploadSequence: def.uploadSequence === 'minimal' ? 'minimal' : 'full',
  };
}

/**
 * What an input message asks for. Exported and pure so the shapes are tested
 * without a flow: an unrecognised payload must be refused, not sent to the bus.
 */
export type InputRequest =
  | { kind: 'get' }
  | { kind: 'enable-tx' }
  | { kind: 'command'; intent: Intent }
  | { kind: 'remember'; remember: RememberRequest }
  | { kind: 'clock'; clock: ClockRequest }
  | { kind: 'invalid'; error: string };

export function parseInput(payload: unknown): InputRequest {
  if (payload === undefined || payload === null || payload === '' || payload === true) {
    return { kind: 'get' };
  }
  if (typeof payload === 'string') {
    if (payload === 'get' || payload === 'state') return { kind: 'get' };
    if (payload === 'enable-tx') return { kind: 'enable-tx' };
    return {
      kind: 'invalid',
      error: `unknown command "${payload}"; send an object such as ${INTENT_EXAMPLE}`,
    };
  }
  if (typeof payload !== 'object') {
    return {
      kind: 'invalid',
      error: `payload must be an object or a command string, got ${typeof payload}`,
    };
  }
  const obj = payload as Record<string, unknown>;
  if (typeof obj.command === 'string') {
    if (obj.command === 'get' || obj.command === 'state') return { kind: 'get' };
    if (obj.command === 'enable-tx') return { kind: 'enable-tx' };
    return { kind: 'invalid', error: `unknown command "${obj.command}"` };
  }
  if (obj.remember !== undefined) {
    const r = parseRemember(obj.remember);
    return r.ok ? { kind: 'remember', remember: r.remember } : { kind: 'invalid', error: r.error };
  }
  if (obj.clock !== undefined) {
    // On its own: a clock sync is not merged with a setpoint, so it cannot
    // share a message with one.
    const others = Object.keys(obj).filter((k) => k !== 'clock');
    if (others.length > 0) {
      return { kind: 'invalid', error: `clock cannot be combined with ${others.join(', ')}` };
    }
    const c = parseClock(obj.clock);
    return c.ok ? { kind: 'clock', clock: c.clock } : { kind: 'invalid', error: c.error };
  }
  const parsed = parseIntent(obj);
  return parsed.ok
    ? { kind: 'command', intent: parsed.intent }
    : { kind: 'invalid', error: parsed.error };
}

/** A command a flow asked for, from the moment it was sent until its verdict. */
interface CommandOrigin {
  id: string;
  msg: NodeMessage;
  /** What this message itself asked for, in its own words, for the log. */
  requested: Intent;
  /** The same as sent - a boost the rule turned into high reads high - for judging what a later command covers. */
  asked: Intent;
  /** The whole of what is asked of the appliances: the request merged into what was pending. */
  intent: Intent;
  input: TrumaCommandInput;
  /** Earlier commands this one carries forward. */
  absorbs: string[];
  /** What the node changed on the way, in words: a boost sent as high. */
  notes: string[];
  /** What the worker will actually write, once it has said so. */
  effective?: TrumaCommandInput;
  phase: CommandPhase;
  askedAt: number;
  /** The log has had its line about what this command asks; a retry's `planned` does not repeat it. */
  announced?: boolean;
}

/** The phases after which a command is over, one way or the other. */
const TERMINAL_PHASES: readonly CommandPhase[] = [
  'confirmed',
  'failed',
  'rejected-by-panel',
  'unconfirmed',
  'cancelled',
  'rejected',
];

type Fill = 'red' | 'green' | 'yellow' | 'blue' | 'grey';
type Shape = 'ring' | 'dot';

export function registerTrumaInetbox(RED: NodeAPI): void {
  function TrumaInetboxNode(this: Node, def: TrumaNodeDef): void {
    RED.nodes.createNode(this, def);
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const node = this;
    const settings = readSettings(def);

    const status = (fill: Fill, shape: Shape, text: string) => node.status({ fill, shape, text });

    let client: WorkerClientLike | undefined;
    let writer: CaptureWriter | undefined;
    /**
     * Set once the capture stream has failed. The file is never reopened
     * after that: the writer truncates on open, so a reconnect that created a
     * fresh one would destroy everything recorded before the failure.
     */
    let captureFailed = false;
    let closed = false;
    let reconnectDelay = settings.reconnectMinMs;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let state: TrumaState = emptyState();
    let lastEmitAt = 0;
    let pendingEmit = false;
    let emitTimer: ReturnType<typeof setTimeout> | undefined;
    let txEnabled = false;
    let txNote: string | undefined;
    let guardText: string | undefined;
    let busQuiet = false;
    let uploadingText: string | undefined;
    /** The last command or clock write to end, so a state change on its heels is attributed to it in the log. */
    let lastVerdict: { id: string; phase: CommandPhase; at: number } | undefined;
    let commandSeq = 0;
    /**
     * Each command still in flight, by id: the message that asked for it, so
     * the lifecycle can carry it, and what it asked, so the state can show
     * it as pending. Entries leave on a terminal phase, so whatever is here
     * is pending - normally one at most, since the slave holds one command.
     */
    const commandOrigins = new Map<string, CommandOrigin>();
    /**
     * A newer command carries an older one's content forward (see
     * truma/desired.ts). The older one is then not over: it ends `merged`,
     * and gets the newer one's verdict when that comes. `absorbedInto` is
     * set when the newer command is sent and acted on when the worker ends
     * the older one; `absorbed` holds, per live command, the origins already
     * folded into it, to repeat its verdict under their ids.
     */
    const absorbedInto = new Map<string, string>();
    const absorbed = new Map<string, CommandOrigin[]>();
    /**
     * Clock writes in flight, by id. Kept apart from the commands: a clock
     * sync is not a setpoint, so it is neither pending in the control view
     * nor merged into or absorbed by anything. The verdict goes out on
     * output 3 like a command's, with `clock` in place of `intent`.
     */
    const clockOrigins = new Map<string, { msg: NodeMessage; time: ClockTime; askedAt: number }>();
    /**
     * The next values, published in the control view as `nextTarget` and
     * `nextFan`: the setpoint a UI chose while the appliance was off, or the
     * last one the heater reported - whichever came later - and the fan the
     * air conditioner last ran at. The Aventa reports a target while off, so
     * only a *change* in what is reported counts, else a repeat of the same
     * frame would keep overwriting what a UI chose. Both start at the
     * editor's defaults, so switching on always has a temperature - an AC
     * switch-on with none would write 0 °C.
     */
    const remembered: { heating: number | null; ac: number | null; acFan: AcFanLabel | null } = {
      heating: settings.defaultTargetTempRoom,
      ac: settings.defaultTargetTempAc,
      acFan: null,
    };
    /**
     * What the appliances last reported as their setpoints, kept to tell a
     * change from a repeat. A setpoint an appliance reports while it is off is
     * its own memory, not a choice anyone made here - the Aventa parks its
     * last one in frame 0x17 for good - so the first sighting of one leaves
     * the editor's default standing. What replaces the default: a change in
     * what is reported after that (somebody at the panel), or a setpoint the
     * appliance is actually running at.
     */
    const reported: { heating: number | null; ac: number | null } = { heating: null, ac: null };
    const noteReported = () => {
      const heatingRunning =
        state.settings.heatingMode !== null && state.settings.heatingMode.label !== 'off';
      const room = state.meta.settingsKnown ? state.settings.targetTempRoom : null;
      if (
        room !== null &&
        room > 0 &&
        room !== reported.heating &&
        (reported.heating !== null || heatingRunning)
      )
        remembered.heating = room;
      reported.heating = room;
      const acRunning = state.ac.mode !== null && state.ac.mode.label !== 'off';
      const ac = state.ac.targetTemp;
      if (ac !== null && ac > 0 && ac !== reported.ac && (reported.ac !== null || acRunning))
        remembered.ac = ac;
      reported.ac = ac;
      const fan = state.ac.fanSpeed?.label;
      if (acRunning && fan !== undefined && (AC_FANS as readonly string[]).includes(fan))
        remembered.acFan = fan as AcFanLabel;
    };

    // Persistence: what we knew last time, and when.
    const persistPath = settings.persist
      ? join(String(RED.settings.userDir ?? '.'), 'truma-inetbox', `${node.id}.json`)
      : undefined;
    let persistedAt: number | null = null;
    let liveStateSeen = false;
    let persistDirty = false;
    let counterStart: number | null | undefined;
    if (persistPath) {
      const persisted = readPersisted(persistPath);
      if (persisted) {
        state = persisted.state;
        persistedAt = persisted.savedAt;
        counterStart = persisted.commandCounter;
        node.log(
          `restored last-known state from ${persistPath}, saved ${new Date(persisted.savedAt).toISOString()}`,
        );
      }
    }

    // Warn at most once each, so a persistent condition does not flood the log.
    const warned = {
      noPoll: false,
      loopDelay: false,
      inetbox: false,
      unavailable: false,
      dryRunFallback: false,
    };

    /**
     * A message on output 3 about one command, on the message that asked for
     * it, so that whoever asked - a flow, an adapter - recognises it as theirs.
     */
    const sendVerdict = (origin: CommandOrigin, fields: Record<string, unknown>) => {
      node.send([
        null,
        null,
        {
          ...origin.msg,
          topic: 'truma/command',
          payload: {
            id: origin.id,
            requested: origin.msg.payload,
            intent: origin.intent,
            effective: origin.effective,
            ...(origin.absorbs.length > 0 ? { absorbed: origin.absorbs } : {}),
            ...fields,
            // The worker's `applied` says what the policy added; the node's
            // notes go in front of it, so one field tells the whole story.
            ...(origin.notes.length > 0
              ? { applied: [...origin.notes, ...((fields.applied as string[] | undefined) ?? [])] }
              : {}),
          },
        },
      ]);
    };

    /**
     * A command is over: so are the ones it carried, with the same verdict -
     * and with the carrier's `intent` and `effective`, since those are what
     * went to the bus; the absorbed command's own would describe a write
     * that was never made.
     */
    const endAbsorbed = (id: string, fields: Record<string, unknown>, carrier?: CommandOrigin) => {
      const list = absorbed.get(id) ?? [];
      absorbed.delete(id);
      for (const [older, into] of absorbedInto) if (into === id) absorbedInto.delete(older);
      for (const origin of list) {
        origin.phase = fields.phase as CommandPhase;
        sendVerdict(origin, {
          ...fields,
          mergedInto: id,
          ...(carrier ? { intent: carrier.intent, effective: carrier.effective } : {}),
        });
        node.log(`command ${origin.id} ${String(fields.phase)} with ${id}`);
      }
    };

    /**
     * A safety net under the worker's bookkeeping: a command that has had no
     * terminal phase long after its timeout is declared over here, so that
     * the control view's pending command - which every adapter projects over
     * the real state - cannot outlive the command it stands for. The worker
     * is told too, so that what was declared over here is withdrawn there
     * if it has not gone out - a verdict given should not be followed by
     * the write it ruled on.
     */
    const sweepStalePending = () => {
      const limit = settings.commandTimeoutMs + 120_000;
      for (const [id, origin] of commandOrigins) {
        if (Date.now() - origin.askedAt < limit) continue;
        commandOrigins.delete(id);
        client?.send({ type: 'cancel', id });
        node.warn(
          `command ${id} had no verdict after ${Math.round(limit / 1000)}s; treating it as over`,
        );
        const fields = {
          phase: 'unconfirmed',
          detail: 'no verdict from the worker in time',
          counters: [],
          terminal: true,
          ok: false,
        };
        sendVerdict(origin, fields);
        endAbsorbed(id, fields, origin);
      }
      for (const [id, origin] of clockOrigins) {
        if (Date.now() - origin.askedAt < limit) continue;
        clockOrigins.delete(id);
        client?.send({ type: 'cancel', id });
        node.warn(
          `clock write ${id} had no verdict after ${Math.round(limit / 1000)}s; treating it as over`,
        );
        sendClockVerdict(id, origin, {
          phase: 'unconfirmed',
          detail: 'no verdict from the worker in time',
          counters: [],
          terminal: true,
          ok: false,
        });
      }
    };

    /** Output 3 for a clock write, on the message that asked for it. */
    const sendClockVerdict = (
      id: string,
      origin: { msg: NodeMessage; time: ClockTime },
      fields: Record<string, unknown>,
    ) => {
      node.send([
        null,
        null,
        {
          ...origin.msg,
          topic: 'truma/command',
          payload: { id, requested: origin.msg.payload, clock: origin.time, ...fields },
        },
      ]);
    };

    /** The command in flight as the control view shows it, the newest if several. */
    const pendingCommand = (): PendingCommand | null => {
      let latest: [string, CommandOrigin] | undefined;
      for (const entry of commandOrigins) latest = entry;
      if (!latest) return null;
      const [id, origin] = latest;
      return {
        id,
        phase: origin.phase,
        intent: origin.intent,
        sinceMs: Date.now() - origin.askedAt,
      };
    };

    /** The modes running now, for resolving "on" in a request. */
    const currentModes = () => ({
      heating: (state.settings.heatingMode?.label as HeatingModeLabel | undefined) ?? null,
      ac: (state.ac.mode?.label as AcModeLabel | undefined) ?? null,
    });

    /** What a request is merged against: the bus's view, and the next values held here. */
    const mergeContext = (): MergeContext => ({
      bus: {
        ...currentModes(),
        heatingTarget: state.meta.settingsKnown ? state.settings.targetTempRoom : null,
        roomTemp: state.settings.currentTempRoom ?? state.display.currentTempRoom,
      },
      remembered,
    });

    /** The state as consumers see it: the state plus what only the node knows. */
    const outgoing = () => {
      const persistedAgeMs =
        liveStateSeen || persistedAt === null ? null : Date.now() - persistedAt;
      return {
        ...state,
        meta: {
          ...state.meta,
          mode: settings.effectiveMode,
          txEnabled,
          persistedAgeMs,
        },
        control: deriveControl({
          state,
          live: liveStateSeen && !busQuiet,
          txEnabled,
          mode: settings.effectiveMode,
          persistedAgeMs,
          pending: pendingCommand(),
          remembered: (noteReported(), remembered),
        }),
      };
    };

    const describe = () => {
      const parts: string[] = [];
      if (settings.effectiveMode !== 'passive') parts.push(settings.effectiveMode);
      if (uploadingText) parts.push(uploadingText);
      parts.push(summarise(state));
      if (!state.meta.settingsKnown)
        parts.push(liveStateSeen || persistedAt === null ? 'waiting for settings' : 'last known');
      return parts.join(' · ');
    };

    const showStatus = () => {
      if (closed) return;
      if (txNote) {
        status('red', 'dot', txNote);
        return;
      }
      if (guardText) {
        status('yellow', 'ring', guardText);
        return;
      }
      if (busQuiet) {
        status('yellow', 'ring', `bus quiet${uploadingText ? ` · ${uploadingText}` : ''}`);
        return;
      }
      status(state.meta.settingsKnown && liveStateSeen ? 'green' : 'yellow', 'dot', describe());
    };

    const emitState = () => {
      pendingEmit = false;
      lastEmitAt = Date.now();
      const message: NodeMessage & Record<string, unknown> = {
        topic: 'truma/state',
        payload: outgoing(),
      };
      node.send([message, null, null]);
    };

    const scheduleEmit = () => {
      if (pendingEmit) return;
      const since = Date.now() - lastEmitAt;
      if (since >= settings.minIntervalMs) {
        emitState();
        return;
      }
      pendingEmit = true;
      emitTimer = setTimeout(() => emitState(), settings.minIntervalMs - since);
    };

    /**
     * Now, whatever the interval: a change to what is asked for is rare and
     * every adapter builds its next request from it, so the sooner they
     * have it the less often one of them asks on a view a second old.
     */
    const emitNow = () => {
      if (emitTimer) clearTimeout(emitTimer);
      emitState();
    };

    const persistNow = () => {
      if (!persistPath || !persistDirty) return;
      persistDirty = false;
      try {
        writePersisted(persistPath, {
          savedAt: Date.now(),
          state,
          commandCounter: state.meta.commandCounter,
        });
      } catch (err) {
        node.warn(
          `could not persist state to ${persistPath}: ${err instanceof Error ? err.message : err}`,
        );
      }
    };
    const persistTimer = persistPath ? setInterval(persistNow, PERSIST_INTERVAL_MS) : undefined;
    persistTimer?.unref?.();

    const onState = (next: TrumaState) => {
      const before = state;
      state = next;
      liveStateSeen = true;
      persistDirty = true;

      if (state.meta.inetboxPresent && !warned.inetbox && settings.effectiveMode === 'passive') {
        warned.inetbox = true;
        node.warn(
          'another device is answering as the iNet box on this bus. This node only listens, so' +
            ' that is fine - but nothing else must be allowed to transmit while it is there.',
        );
      }

      const changed = diffState(before, state);
      if (!settings.emitOnChange || changed.length > 0) scheduleEmit();
      // The paper trail: what the CP Plus now reports that it did not before,
      // whether it chose it, somebody at the panel did, or a command of ours
      // is landing - which the suffix tells apart from the panel's own doing.
      const major = majorChanges(before, state);
      if (major.length > 0) {
        // A command's verdict is decided on the very push that carries the
        // change, and reaches here first - so a change right after a verdict
        // is named with it, not left to look like the panel's own doing.
        const pending = pendingCommand();
        const recent =
          lastVerdict && Date.now() - lastVerdict.at < RECENT_VERDICT_MS ? lastVerdict : undefined;
        const why = pending
          ? ` (command ${pending.id} in flight)`
          : clockOrigins.size > 0
            ? ' (clock write in flight)'
            : recent
              ? ` (command ${recent.id} ${recent.phase})`
              : '';
        node.log(`CP Plus: ${major.join(', ')}${why}`);
      }
      showStatus();
    };

    /** Seconds since a command was asked for, for its closing line. */
    const since = (askedAt: number) => `${((Date.now() - askedAt) / 1000).toFixed(1)}s`;
    /** The name of a node, for saying who asked. */
    const nameOf = (id: string): string | undefined => {
      const n = RED.nodes.getNode(id) as { name?: string } | null;
      return n?.name || undefined;
    };

    const onMessage = (m: FromWorker) => {
      if (closed) return;
      switch (m.type) {
        case 'state':
          onState(m.state);
          sweepStalePending();
          break;
        case 'events':
          for (const event of m.events) {
            if (settings.emitFrames && event.kind !== 'problem') {
              node.send([null, { topic: 'truma/event', payload: event }, null]);
            }
            if (settings.logFrames) for (const line of renderTrumaEvent(event)) node.log(line);
          }
          break;
        case 'chunk':
          writer?.write({ kind: m.kind, tMs: m.tMs, bytes: m.bytes });
          break;
        case 'would-tx':
          if (settings.logFrames) {
            node.log(
              `would answer 0x${m.id.toString(16)} (${m.tag}) after ${m.decidedAfterMs.toFixed(2)} ms`,
            );
          }
          break;
        case 'stats': {
          if (
            settings.effectiveMode === 'active' &&
            m.stats.loopDelayP99 > LOOP_DELAY_WARN_MS &&
            !warned.loopDelay
          ) {
            warned.loopDelay = true;
            node.warn(
              `the iNet box worker's event loop delay p99 is ${m.stats.loopDelayP99.toFixed(1)} ms;` +
                ' responses to the CP Plus may be late. Check what else is loading this machine.',
            );
          }
          if (!warned.noPoll && m.stats.framer.frames > 50 && !m.stats.framer.sawMasterPoll) {
            warned.noPoll = true;
            node.warn(
              'frames are arriving but no 0x3C poll has been seen. The CP Plus may be idle, or not' +
                ' configured for an iNet box - try "PR SET" in its settings menu.',
            );
          }
          break;
        }
        case 'guard':
          guardText =
            m.phase === 'listening' || m.phase === 'waiting'
              ? `listening ${(m.listenedMs / 1000).toFixed(0)}s/${(settings.listenMs / 1000).toFixed(0)}s`
              : undefined;
          if (m.phase === 'failed') node.warn(`not transmitting: ${m.detail}`);
          if (m.phase === 'passed') node.log(`collision guard passed: ${m.detail}`);
          showStatus();
          break;
        case 'tx-state': {
          const changed = txEnabled !== m.txEnabled;
          txEnabled = m.txEnabled;
          if (!m.txEnabled && m.reason && m.reason !== 'mode') {
            if (m.reason !== 'guard') {
              txNote = `TX disabled: ${m.reason}`;
              node.error(`transmission disabled (${m.reason}): ${m.detail ?? ''}`);
            }
          } else {
            txNote = undefined;
          }
          if (m.txEnabled) node.log('transmitting as the iNet box');
          if (changed) scheduleEmit();
          showStatus();
          break;
        }
        case 'command-update': {
          const clockOrigin = clockOrigins.get(m.id);
          if (clockOrigin) {
            const terminal = TERMINAL_PHASES.includes(m.phase);
            if (terminal) {
              clockOrigins.delete(m.id);
              lastVerdict = { id: m.id, phase: m.phase, at: Date.now() };
            }
            uploadingText =
              m.phase === 'uploading' || m.phase === 'planned' || m.phase === 'awaiting-ack'
                ? `clock ${m.phase}`
                : undefined;
            sendClockVerdict(m.id, clockOrigin, {
              phase: m.phase,
              detail: m.detail,
              counters: m.counters ?? [],
              terminal,
              ok: terminal ? m.phase === 'confirmed' : null,
            });
            if (m.phase === 'failed' || m.phase === 'rejected-by-panel')
              node.warn(`clock write ${m.id} ${m.phase}: ${m.detail}`);
            else if (m.phase === 'planned')
              node.log(
                `clock write ${m.id} from ${sourceOf(clockOrigin.msg, nameOf)}: ${describeClock(clockOrigin.time)}`,
              );
            else if (terminal)
              node.log(
                `clock write ${m.id} ${m.phase} after ${since(clockOrigin.askedAt)}: ${m.detail}`,
              );
            showStatus();
            break;
          }
          const origin = commandOrigins.get(m.id);
          if (origin && m.effective) origin.effective = m.effective;
          // Ended by the worker because a newer command took its place - and
          // that command carries what this one asked for, so it is not over:
          // it is merged, and will get the newer one's verdict. Whether the
          // slave says cancelled (replaced before or between buffers) or
          // failed (its retries ran out and the held one was seated) makes
          // no difference to that: the newer command still carries it.
          const into = absorbedInto.get(m.id);
          const carrier = into !== undefined ? commandOrigins.get(into) : undefined;
          if ((m.phase === 'cancelled' || m.phase === 'failed') && into !== undefined) {
            absorbedInto.delete(m.id);
            if (origin && carrier) {
              commandOrigins.delete(m.id);
              origin.phase = 'merged';
              // Along with whatever it carried itself - each judged against
              // the carrier, not waved through: this command may have been
              // folded into the carrier for what it asked itself, while the
              // carrier drops something an older one asked. That older one
              // is over, and must not be told the carrier's verdict as its own.
              const carried = absorbed.get(m.id) ?? [];
              absorbed.delete(m.id);
              const kept: CommandOrigin[] = [];
              for (const older of carried) {
                if (covers(carrier.intent, older.asked)) {
                  kept.push(older);
                } else {
                  older.phase = 'cancelled';
                  sendVerdict(older, {
                    phase: 'cancelled',
                    detail: 'replaced by a newer command that asks for something else',
                    counters: [],
                    terminal: true,
                    ok: false,
                  });
                }
              }
              absorbed.set(into, [...(absorbed.get(into) ?? []), origin, ...kept]);
              sendVerdict(origin, {
                phase: 'merged',
                detail: `merged into command ${into}`,
                counters: m.counters ?? [],
                mergedInto: into,
                terminal: false,
                ok: null,
              });
              node.log(`command ${m.id} merged into ${into}`);
              showStatus();
              break;
            }
          }
          const terminal = TERMINAL_PHASES.includes(m.phase);
          if (origin) origin.phase = m.phase;
          if (terminal) {
            commandOrigins.delete(m.id);
            lastVerdict = { id: m.id, phase: m.phase, at: Date.now() };
          }
          uploadingText =
            m.phase === 'uploading' || m.phase === 'planned' || m.phase === 'awaiting-ack'
              ? `command ${m.phase}`
              : undefined;
          const fields = {
            phase: m.phase,
            detail: m.detail,
            counters: m.counters ?? [],
            applied: m.applied,
            terminal,
            ok: terminal ? m.phase === 'confirmed' : null,
          };
          if (origin) sendVerdict(origin, fields);
          else {
            node.send([
              null,
              null,
              { topic: 'truma/command', payload: { id: m.id, effective: m.effective, ...fields } },
            ]);
          }
          if (terminal) endAbsorbed(m.id, fields, origin);
          // The paper trail: what was asked and what is being written, once;
          // how it ended, once. Failures are warnings, and said as such.
          if (m.phase === 'failed' || m.phase === 'rejected-by-panel') {
            node.warn(`command ${m.id} ${m.phase}: ${m.detail}`);
          } else if (origin && m.phase === 'planned' && !origin.announced) {
            origin.announced = true;
            const added = [...origin.notes, ...(m.applied ?? [])];
            node.log(
              `command ${m.id} from ${sourceOf(origin.msg, nameOf)}: ${describeIntent(origin.requested)}` +
                ` → writing ${describeInput(m.effective ?? origin.input)}` +
                (added.length > 0 ? ` (${added.join('; ')})` : ''),
            );
          } else if (terminal) {
            const counters =
              m.counters && m.counters.length > 0 ? ` [counters ${m.counters.join(', ')}]` : '';
            node.log(
              `command ${m.id} ${m.phase}${origin ? ` after ${since(origin.askedAt)}` : ''}: ${m.detail}${counters}`,
            );
          }
          // The control view carries the pending command, so it changed too.
          scheduleEmit();
          showStatus();
          break;
        }
        case 'presence':
          if (busQuiet === m.busActive) {
            busQuiet = !m.busActive;
            // `control.bus.live` just flipped.
            scheduleEmit();
          }
          showStatus();
          break;
        case 'silence':
          if (m.recovered) {
            busQuiet = false;
            scheduleEmit();
            node.warn(`LIN bus data resumed after ${(m.forMs / 1000).toFixed(1)}s of silence`);
            showStatus();
            return;
          }
          node.warn(
            `no data from the LIN bus for ${(m.forMs / 1000).toFixed(1)}s. The CP Plus pauses while` +
              ' idle, so short gaps are normal; a long one means wiring, baud rate, or another' +
              ' process holding the port.',
          );
          status('red', 'ring', `silent for ${(m.forMs / 1000).toFixed(0)}s`);
          break;
        case 'log':
          node[m.level](m.text);
          break;
        case 'error':
          node.error(`iNet box worker: ${m.message}`);
          if (m.fatal) scheduleReconnect('the worker failed');
          break;
        case 'closed':
          scheduleReconnect('the serial port closed');
          break;
        case 'ready':
        case 'opened':
          break;
      }
    };

    const connect = async () => {
      if (closed) return;
      status('yellow', 'ring', `connecting ${settings.port}`);

      const next = createWorkerClient();
      client = next;
      next.on('message', onMessage);
      next.on('exit', () => {
        if (closed || client !== next) return;
        scheduleReconnect('the worker stopped');
      });
      next.on('error', (err) => node.error(`iNet box worker: ${err.message}`));

      try {
        await next.start();
        await next.open({
          port: settings.port,
          baud: settings.baud,
          mode: settings.effectiveMode,
          listenMs: settings.listenMs,
          counterStart,
          sequence: settings.uploadSequence,
          events: settings.emitFrames || settings.logFrames,
          chunks: settings.captureFile !== undefined,
          stateIntervalMs: 0,
          stateEvery: !settings.emitOnChange,
          statsIntervalMs: settings.watchdogIntervalMs,
          silenceWarnMs: settings.silenceWarnMs,
          defaultTargetTempRoom: settings.defaultTargetTempRoom,
          defaultTargetTempAc: settings.defaultTargetTempAc,
          commandTimeoutMs: settings.commandTimeoutMs,
          seedMaxAgeMs: settings.seedMaxAgeMs,
          exclusivity: settings.exclusivity,
        });
      } catch (err) {
        await next.terminate().catch(() => undefined);
        if (client === next) client = undefined;
        node.error(`cannot open ${settings.port}: ${err instanceof Error ? err.message : err}`);
        scheduleReconnect('the port could not be opened');
        return;
      }

      // A redeploy or a node close can land inside the awaits above. If it
      // did, this client is already orphaned: close it rather than wiring it
      // up, or the port stays held and the next deploy cannot have it.
      if (closed || client !== next) {
        await next.close().catch(() => undefined);
        return;
      }

      reconnectDelay = settings.reconnectMinMs;
      startCapture();
      showStatus();
      if (
        settings.mode === 'active' &&
        settings.effectiveMode !== 'active' &&
        !warned.dryRunFallback
      ) {
        warned.dryRunFallback = true;
        node.warn(
          'active mode was selected without confirming that the real iNet box is disconnected;' +
            ' running in dry-run instead. Tick the confirmation in the node settings once it is.',
        );
      }
    };

    /**
     * Open the capture file once, on the first successful connection.
     *
     * Deliberately not per connection: the writer truncates on open, so
     * recreating it on every reconnect would throw away everything recorded so
     * far and leak the previous file handle and its sampling timer.
     */
    const startCapture = () => {
      if (!settings.captureFile || writer || captureFailed) return;
      writer = new CaptureWriter({
        path: settings.captureFile,
        fields: {
          port: settings.port,
          baud: settings.baud,
          mode: settings.effectiveMode,
          started: new Date().toISOString(),
          clock: 'hrtime-monotonic, ms since started',
          tool: 'node-red-contrib-truma',
          note: 'recorded by a Node-RED flow',
        },
        onError: (err) => {
          node.error(
            `capture to ${settings.captureFile} failed: ${err.message}. Recording has stopped` +
              ' and will not resume until the node is redeployed, so the file is not truncated.',
          );
          captureFailed = true;
          const failed = writer;
          writer = undefined;
          void failed?.close().catch(() => undefined);
        },
      });
      node.log(`recording raw traffic to ${settings.captureFile}`);
    };

    const scheduleReconnect = (why: string) => {
      if (closed || reconnectTimer) return;
      const old = client;
      client = undefined;
      void old?.close().catch(() => undefined);
      txEnabled = false;
      guardText = undefined;
      status('red', 'ring', `${why} · retry in ${Math.round(reconnectDelay / 1000)}s`);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        reconnectDelay = Math.min(settings.reconnectMaxMs, reconnectDelay * 2);
        void connect();
      }, reconnectDelay);
      reconnectTimer.unref?.();
    };

    node.on('input', (msg, send, done) => {
      const request = parseInput(msg.payload);
      switch (request.kind) {
        case 'get':
          send([{ ...msg, topic: 'truma/state', payload: outgoing() }, null, null]);
          done();
          return;
        case 'invalid':
          done(new Error(request.error));
          return;
        case 'enable-tx':
          if (!client) {
            done(new Error('the worker is not running'));
            return;
          }
          client.send({ type: 'enable-tx' });
          done();
          return;
        case 'remember': {
          // Not a command: nothing goes to the bus, no verdict. The control
          // view changes, so it goes out, and every adapter sees it. Unless
          // the appliance is being switched on right now - then the setpoint
          // belongs to that command, and goes to the bus with it.
          const r = request.remember;
          if (r.heating) remembered.heating = r.heating.target;
          if (r.ac) remembered.ac = r.ac.target;
          const pending = pendingCommand()?.intent;
          const intent: Intent = {};
          if (r.heating && pending && sectionAsk(pending.heating) === 'on')
            intent.heating = { target: r.heating.target };
          if (r.ac && pending && sectionAsk(pending.ac) === 'on' && pending.ac?.mode !== 'vent')
            intent.ac = { target: r.ac.target };
          // With the worker gone the pending command is on its way to being
          // swept; the setpoint is simply held for the next switch-on, and a
          // message that is not a command is not answered with a rejection.
          if ((intent.heating || intent.ac) && client) {
            startCommand(msg, intent, send, done);
            return;
          }
          const chosen: string[] = [];
          if (r.heating) chosen.push(`heating ${r.heating.target} °C`);
          if (r.ac) chosen.push(`AC ${r.ac.target} °C`);
          node.log(`next setpoint from ${sourceOf(msg, nameOf)}: ${chosen.join(', ')}`);
          emitNow();
          done();
          return;
        }
        case 'command':
          startCommand(msg, request.intent, send, done);
          return;
        case 'clock':
          startClock(msg, request.clock, send, done);
          return;
      }
    });

    /**
     * Send the time to the bus. "now" is read here, at the input, and goes
     * up when the CP Plus next asks for an upload - seconds later, which a
     * clock set to the minute does not mind.
     */
    const startClock = (
      msg: NodeMessage,
      clock: ClockRequest,
      send: (msg: (NodeMessage | null)[]) => void,
      done: (err?: Error) => void,
    ) => {
      commandSeq += 1;
      const id = `${(msg as { _msgid?: string })._msgid ?? 'clock'}-${commandSeq}`;
      const now = new Date();
      const time: ClockTime =
        clock === 'now'
          ? { hours: now.getHours(), minutes: now.getMinutes(), seconds: now.getSeconds() }
          : clock;
      const refuse = (detail: string) => {
        send([
          null,
          null,
          {
            ...msg,
            topic: 'truma/command',
            payload: {
              id,
              phase: 'rejected',
              detail,
              counters: [],
              requested: msg.payload,
              clock: time,
              terminal: true,
              ok: false,
            },
          },
        ]);
        done(new Error(detail));
      };
      if (settings.effectiveMode !== 'active') {
        refuse(
          `this node is in ${settings.effectiveMode} mode and cannot set the clock; set the mode to active`,
        );
        return;
      }
      if (!client) {
        refuse('the worker is not running');
        return;
      }
      clockOrigins.set(id, { msg, time, askedAt: Date.now() });
      client.send({ type: 'clock', id, time });
      done();
    };

    /**
     * Send a request to the bus - as the whole of what is now asked of the
     * appliances it names, with the command already pending folded in; see
     * truma/desired.ts. The commands it carries forward end `merged` when
     * the worker takes them off, and get this one's verdict.
     */
    const startCommand = (
      msg: NodeMessage,
      intent: Intent,
      send: (msg: (NodeMessage | null)[]) => void,
      done: (err?: Error) => void,
    ) => {
      commandSeq += 1;
      const id = `${(msg as { _msgid?: string })._msgid ?? 'cmd'}-${commandSeq}`;
      // A command refused here is still a command with a verdict. The
      // error on the input is for the flow; the terminal message on
      // output 3 is for whoever sent it - an adapter has already shown
      // the change on its switch or tile, and without this it would hold
      // that until its revert timer ran out, four minutes later.
      const refuse = (detail: string) => {
        send([
          null,
          null,
          {
            ...msg,
            topic: 'truma/command',
            payload: {
              id,
              phase: 'rejected',
              detail,
              counters: [],
              requested: msg.payload,
              intent,
              terminal: true,
              ok: false,
            },
          },
        ]);
        done(new Error(detail));
      };
      if (settings.effectiveMode !== 'active') {
        refuse(
          `this node is in ${settings.effectiveMode} mode and cannot change settings; set the mode to active`,
        );
        return;
      }
      if (!client) {
        refuse('the worker is not running');
        return;
      }
      const base = pendingCommand();
      const notes: string[] = [];
      const merged = mergeIntent(base?.intent ?? null, intent, mergeContext(), notes);
      // What this message asked for, as sent: a boost the rule turned into
      // high is remembered as high, so that a later request carrying high
      // is seen to cover it, and it ends merged rather than cancelled.
      const asked: Intent =
        intent.heating?.mode === 'boost' && merged.heating?.mode === 'high'
          ? { ...intent, heating: { ...intent.heating, mode: 'high' } }
          : intent;
      const input = toCommandInput(merged, currentModes());
      // Which of the commands still waiting this one carries forward: the
      // live ones whose content survives in it, and the ones already folded
      // into the newest. One whose content it drops - High, then off - is
      // over for good, and says so.
      const absorbs: string[] = [];
      // Judged on what each one asked for itself, not on the values the node
      // filled in or carried for it.
      for (const [older, origin] of commandOrigins) {
        if (covers(merged, origin.asked)) {
          absorbedInto.set(older, id);
          absorbs.push(older);
        }
      }
      if (base) {
        const earlier = absorbed.get(base.id) ?? [];
        absorbed.delete(base.id);
        const kept: CommandOrigin[] = [];
        for (const origin of earlier) {
          if (covers(merged, origin.asked)) {
            kept.push(origin);
            absorbs.push(origin.id);
          } else {
            origin.phase = 'cancelled';
            sendVerdict(origin, {
              phase: 'cancelled',
              detail: 'replaced by a newer command that asks for something else',
              counters: [],
              terminal: true,
              ok: false,
            });
          }
        }
        if (kept.length > 0) absorbed.set(id, kept);
      }
      commandOrigins.set(id, {
        id,
        msg,
        requested: intent,
        asked,
        intent: merged,
        input,
        absorbs,
        notes,
        phase: 'planned',
        askedAt: Date.now(),
      });
      client.send({ type: 'command', id, input });
      emitNow();
      done();
    };

    node.on('close', async (done: () => void) => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (emitTimer) clearTimeout(emitTimer);
      if (persistTimer) clearInterval(persistTimer);
      node.status({});
      try {
        await client?.close();
        await writer?.close();
        persistNow();
      } finally {
        client = undefined;
        writer = undefined;
        done();
      }
    });

    void connect();
  }

  RED.nodes.registerType(
    'truma-inetbox',
    TrumaInetboxNode as unknown as Parameters<NodeAPI['nodes']['registerType']>[1],
  );
}
