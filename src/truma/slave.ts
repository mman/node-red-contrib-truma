/**
 * The iNet box, as a state machine: what to answer on the bus, and how a
 * command becomes an upload and then a confirmed setting.
 *
 * Pure. It is told what arrived (`onHeader`, `onFrame`, `onEvents`), what the
 * clock says (`tick`), and what was actually transmitted (`markSent`); it
 * returns the bytes to send and notices about what happened. Nothing here
 * touches a port or a timer, so the same object runs under a replayed
 * capture, a scripted master, a dry run and the real bus - and the shadow
 * conformance tests hold it to what the real box did.
 *
 * The timing contract is the reason for the shape of `onHeader`: it is called
 * synchronously the instant a header is recognised and must return a
 * prebuilt answer, because the response has to start within a few
 * milliseconds. Everything slower - requests, acknowledgements, commands -
 * goes through `onEvents`.
 */

import { checksumFor } from '../lin/checksum.js';
import { LIN_ID, rawPid } from '../lin/pid.js';
import type { LinFrame } from '../lin/framer.js';
import type { TrumaEvent } from './decoder.js';
import { TRUMA_NAD } from './decoder.js';
import { nextCommandCounter } from './statusbuffer.js';
import { COMMAND_STATUS, COMMAND_TIME } from './fields.js';
import {
  DEFAULT_TARGET_TEMP_AC,
  DEFAULT_TARGET_TEMP_ROOM,
  acReportMatches,
  clockMatches,
  clockUpload,
  describeClock,
  describeValues,
  planUploads,
  seedValues,
  uploadBuffer,
  validateCommand,
  type ClockTime,
  type TrumaCommandInput,
  type UploadBuffer,
  type ValidatedCommand,
  type WriteSeed,
} from './command.js';
import { applyExclusivity, policyCurrent } from './policy.js';
import {
  ASSIGN_NAD_ACK,
  DATA_PENDING_IDLE,
  DATA_PENDING_READY,
  DOWNLOAD_ACK,
  HEARTBEAT_ANSWER,
  IDENTIFIER_PAGE_ANSWERS,
  isAssignNad,
  isHeartbeat,
  isUploadRequest,
  readByIdentifierPage,
  uploadFrames,
} from './slave-duties.js';

/** A response ready to go on the wire the moment its header arrives. */
export interface PreparedResponse {
  /** The frame id this answers. */
  id: number;
  /** The eight data bytes. */
  data: Uint8Array;
  /** Data plus checksum: exactly what is written to the port. */
  bytes: Uint8Array;
  /** What it is, for logs and tests. */
  tag: string;
  /** When it was prepared; a queued answer is only valid for a short while. */
  preparedTMs: number;
  /** When the header it answers arrived; set by the caller when it transmits. */
  headerTMs?: number;
}

/** The phases a command does not come back from. */
export const COMMAND_OVER: readonly CommandPhase[] = [
  'confirmed',
  'rejected-by-panel',
  'unconfirmed',
  'failed',
  'cancelled',
  'rejected',
];

export type CommandPhase =
  | 'planned'
  | 'uploading'
  | 'awaiting-ack'
  | 'acked'
  | 'confirmed'
  | 'rejected-by-panel'
  | 'unconfirmed'
  | 'stalled'
  | 'failed'
  | 'cancelled'
  /**
   * Refused by the node at its input - wrong mode, or no worker - so it
   * never reached this state machine. Terminal from the first moment, which
   * is what lets an adapter take its optimistic change back at once instead
   * of waiting out its revert timer.
   */
  | 'rejected';

export type SlaveNotice =
  | {
      kind: 'command';
      id: string;
      phase: CommandPhase;
      detail: string;
      counters?: number[];
      /** On `planned`: what will actually be written, after the policy. */
      effective?: TrumaCommandInput;
      /** On `planned`: what the policy added, in words. */
      applied?: string[];
      /** On `cancelled` or `failed`: the newer command that took this one's place, if one did. */
      replacedBy?: string;
    }
  | { kind: 'echo-ok'; tag: string; latencyMs: number; fromHeaderMs: number | null }
  | { kind: 'echo-mismatch'; tag: string; sent: Uint8Array; received: Uint8Array }
  | { kind: 'echo-missing'; tag: string }
  | { kind: 'foreign-answer'; id: number; data: Uint8Array }
  | { kind: 'stale-dropped'; tag: string; ageMs: number }
  | { kind: 'bus-quiet'; sinceTMs: number }
  | { kind: 'seed'; statusTMs: number };

export type CommandNotice = Extract<SlaveNotice, { kind: 'command' }>;

export interface SlaveOptions {
  /** Upload the box's full sequence, or inetbox.py's single buffer. */
  sequence?: 'full' | 'minimal';
  /** A queued 0x3D answer older than this is dropped rather than sent. */
  responseMaxAgeMs?: number;
  /** How long after the last of our frames its echo may take. */
  echoMaxAgeMs?: number;
  /** No upload request this long after planning, while polls continue: stalled. */
  uploadRequestTimeoutMs?: number;
  /** Give up on a command after this long. */
  commandTimeoutMs?: number;
  /** All acknowledgements and the confirming push should arrive within this. */
  ackTimeoutMs?: number;
  /** No 0x18 poll for this long means the master has gone quiet. */
  busQuietMs?: number;
  /** Retries of one buffer before the command fails. */
  maxRetries?: number;
  defaultTargetTempRoom?: number;
  defaultTargetTempAc?: number;
  seedMaxAgeMs?: number;
  acSeedMaxAgeMs?: number;
  /** Keep heating and air conditioning mutually exclusive; see policy.ts. */
  exclusivity?: boolean;
}

export const RESPONSE_MAX_AGE_MS = 1_000;
export const ECHO_MAX_AGE_MS = 40;
export const UPLOAD_REQUEST_TIMEOUT_MS = 30_000;
export const COMMAND_TIMEOUT_MS = 120_000;
/**
 * After the last upload, how long to wait for the acknowledgements and the
 * settings push that carries the values. The CP Plus pushes promptly when
 * something changed, and a write that changed nothing is confirmed by its last
 * acknowledgement instead - which is as well, since at rest the next ordinary
 * push can be ten minutes away. The window spans the slowest confirming push
 * measured, around a minute.
 */
export const ACK_TIMEOUT_MS = 90_000;
export const BUS_QUIET_MS = 20_000;
export const MAX_RETRIES = 3;

export interface SlaveStats {
  headers: number;
  prepared: number;
  sent: number;
  echoOk: number;
  echoMismatch: number;
  echoMissing: number;
  foreignAnswers: number;
  staleDropped: number;
  requestsAnswered: number;
  uploads: number;
}

/**
 * What is being written: the appliance settings, confirmed by the next
 * settings push or AC report, or the clock, confirmed by the next clock push.
 * The upload and acknowledgement lifecycle is the same for both.
 */
type InFlightCommand = InFlightBase &
  ({ kind: 'settings'; command: ValidatedCommand } | { kind: 'clock'; time: ClockTime });

interface InFlightBase {
  id: string;
  uploads: UploadBuffer[];
  /** Index of the next buffer to upload. */
  next: number;
  /** Counters used, in upload order; acknowledgements are matched to these. */
  counters: number[];
  acked: Set<number>;
  retries: number;
  phase: CommandPhase;
  plannedTMs: number;
  /** When the frames of the buffer in flight were queued; set on each upload request. */
  uploadQueuedTMs?: number;
  /** Set when the last buffer has gone out. */
  sentAllTMs?: number;
  /** Responses still queued for the buffer in flight; empty when none. */
  inFlight: number;
  /** A settings push (or AC report) arrived after the last upload without matching. */
  sawPushAfterSend: boolean;
}

export class TrumaSlave {
  readonly stats: SlaveStats = {
    headers: 0,
    prepared: 0,
    sent: 0,
    echoOk: 0,
    echoMismatch: 0,
    echoMissing: 0,
    foreignAnswers: 0,
    staleDropped: 0,
    requestsAnswered: 0,
    uploads: 0,
  };

  private readonly options: Required<SlaveOptions>;
  private seed?: WriteSeed;
  private responses: PreparedResponse[] = [];
  private sentUnverified: { response: PreparedResponse; sentTMs: number }[] = [];
  private current?: InFlightCommand;
  /**
   * A command that arrived while a buffer's frames were queued for the CP
   * Plus to poll. Installed in place of the current one as soon as that
   * buffer is out, so that a request landing in those few hundred
   * milliseconds is held rather than refused.
   */
  private next?: { cmd: InFlightCommand; effective: TrumaCommandInput; applied: string[] };
  private lastCounter: number | null = null;
  private lastPollTMs: number | null = null;
  private quietReported = false;
  private consecutiveMissing = 0;
  /**
   * Notices raised on the header path, which has nobody to hand them to: it
   * returns the bytes to send and nothing else. They go out with the next
   * batch of events or the next tick, a quarter of a second at most.
   */
  private deferred: SlaveNotice[] = [];

  constructor(options: SlaveOptions = {}) {
    this.options = {
      sequence: options.sequence ?? 'full',
      responseMaxAgeMs: options.responseMaxAgeMs ?? RESPONSE_MAX_AGE_MS,
      echoMaxAgeMs: options.echoMaxAgeMs ?? ECHO_MAX_AGE_MS,
      uploadRequestTimeoutMs: options.uploadRequestTimeoutMs ?? UPLOAD_REQUEST_TIMEOUT_MS,
      commandTimeoutMs: options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS,
      ackTimeoutMs: options.ackTimeoutMs ?? ACK_TIMEOUT_MS,
      busQuietMs: options.busQuietMs ?? BUS_QUIET_MS,
      maxRetries: options.maxRetries ?? MAX_RETRIES,
      defaultTargetTempRoom: options.defaultTargetTempRoom ?? DEFAULT_TARGET_TEMP_ROOM,
      defaultTargetTempAc: options.defaultTargetTempAc ?? DEFAULT_TARGET_TEMP_AC,
      seedMaxAgeMs: options.seedMaxAgeMs ?? 180_000,
      acSeedMaxAgeMs: options.acSeedMaxAgeMs ?? 10_000,
      exclusivity: options.exclusivity ?? true,
    };
  }

  /**
   * Apply options that arrive after construction. The worker builds its slave
   * before it knows how the node is configured - the settings come with the
   * open request - so this is how the editor's timeouts and the upload
   * sequence actually reach the state machine. Only defined values change.
   */
  configure(options: SlaveOptions): void {
    const target = this.options as Record<keyof SlaveOptions, unknown>;
    for (const key of Object.keys(options) as (keyof SlaveOptions)[]) {
      if (options[key] !== undefined) target[key] = options[key];
    }
  }

  /** The last command counter used or acknowledged, so a restart can continue from it. */
  get commandCounter(): number | null {
    return this.lastCounter;
  }

  /** Continue counting from a known value, e.g. one persisted or observed from the real box. */
  setCommandCounter(counter: number | null): void {
    this.lastCounter = counter;
  }

  /** The settings a write would currently be merged into. */
  get currentSeed(): WriteSeed | undefined {
    return this.seed;
  }

  /** True while an upload is pending: what frame 0x18 reports. */
  get updatePending(): boolean {
    const c = this.current;
    return c !== undefined && (c.phase === 'planned' || c.phase === 'uploading');
  }

  /** The command in flight, if any. */
  get activeCommand(): { id: string; phase: CommandPhase; counters: number[] } | undefined {
    const c = this.current;
    return c && { id: c.id, phase: c.phase, counters: [...c.counters] };
  }

  /**
   * A header was just recognised. Returns the answer to send now, or null
   * when this slave has nothing to say on that frame. Must be cheap: it is on
   * the path between the PID byte and the first response byte.
   */
  onHeader(id: number, tMs: number): PreparedResponse | null {
    this.stats.headers += 1;
    if (id === LIN_ID.DATA_PENDING) {
      this.lastPollTMs = tMs;
      this.quietReported = false;
      return this.prepare(
        id,
        this.updatePending ? DATA_PENDING_READY : DATA_PENDING_IDLE,
        this.updatePending ? 'data-pending ready' : 'data-pending idle',
        tMs,
      );
    }
    if (id === LIN_ID.TP_SLAVE_TO_MASTER) {
      // Answering a poll with something prepared for an earlier one would
      // answer the wrong request, so anything too old is dropped first. A
      // stale upload frame spoils its whole buffer: the rest of that upload
      // is withdrawn and the buffer goes again on the next request.
      let uploadSpoilt = false;
      while (
        this.responses.length > 0 &&
        tMs - this.responses[0]!.preparedTMs > this.options.responseMaxAgeMs
      ) {
        const stale = this.responses.shift()!;
        this.stats.staleDropped += 1;
        if (stale.tag.startsWith('upload')) uploadSpoilt = true;
      }
      if (uploadSpoilt) {
        const kept = this.responses.filter((r) => !r.tag.startsWith('upload'));
        this.stats.staleDropped += this.responses.length - kept.length;
        this.responses = kept;
        this.abortUpload('a queued frame went stale before it could be sent', tMs);
      }
      const next = this.responses.shift();
      if (!next) return null;
      if (this.current && this.current.inFlight > 0 && next.tag.startsWith('upload')) {
        this.current.inFlight -= 1;
        if (this.current.inFlight === 0) this.bufferSent(tMs);
      }
      return next;
    }
    return null;
  }

  /** The caller actually wrote this response to the port. Its echo is now expected. */
  markSent(response: PreparedResponse, tMs: number): void {
    this.stats.sent += 1;
    this.sentUnverified.push({ response, sentTMs: tMs });
  }

  /**
   * A complete frame arrived. For the frames this slave answers, that is
   * either the echo of what it just sent - verified byte for byte - or
   * somebody else answering as the iNet box, which is the one thing that
   * must never go unnoticed.
   */
  onFrame(frame: LinFrame, tMs: number): SlaveNotice[] {
    const ours =
      frame.id === LIN_ID.DATA_PENDING ||
      (frame.id === LIN_ID.TP_SLAVE_TO_MASTER && frame.data[0] === TRUMA_NAD);
    if (!ours) return [];
    const pending = this.sentUnverified.shift();
    if (!pending) {
      this.stats.foreignAnswers += 1;
      return [{ kind: 'foreign-answer', id: frame.id, data: frame.data }];
    }
    const received = Uint8Array.from([...frame.data, frame.checksum]);
    if (!sameBytes(received, pending.response.bytes)) {
      this.stats.echoMismatch += 1;
      return [
        {
          kind: 'echo-mismatch',
          tag: pending.response.tag,
          sent: pending.response.bytes,
          received,
        },
      ];
    }
    this.stats.echoOk += 1;
    this.consecutiveMissing = 0;
    return [
      {
        kind: 'echo-ok',
        tag: pending.response.tag,
        latencyMs: tMs - pending.sentTMs,
        fromHeaderMs:
          pending.response.headerTMs === undefined ? null : tMs - pending.response.headerTMs,
      },
    ];
  }

  /** Decoded traffic: requests to answer, seeds to keep, acknowledgements to match. */
  onEvents(events: TrumaEvent[], tMs: number): SlaveNotice[] {
    const out = this.takeDeferred();
    for (const e of events) {
      switch (e.kind) {
        case 'status-buffer':
          if (e.direction !== 'from-cp-plus') break;
          // A download cut short - a capture or a session starting mid-way
          // through one - never reached the box in full, so the box never
          // acknowledged it; queueing an ack here would answer the next poll
          // with the wrong thing and put every later answer one poll late.
          if (e.buffer.truncated) break;
          // Every completed download is acknowledged, whatever it carried.
          this.enqueue(LIN_ID.TP_SLAVE_TO_MASTER, DOWNLOAD_ACK, 'download ack', tMs);
          if (!e.buffer.checksumOk) break;
          if (e.buffer.counterOnly) {
            out.push(...this.onAck(e.buffer.commandCounter, tMs));
            break;
          }
          if (e.buffer.cid === COMMAND_STATUS.cid) {
            this.seed = { ...this.seed, status: e.buffer.payload, statusTMs: tMs };
            out.push({ kind: 'seed', statusTMs: tMs });
            out.push(...this.onSettingsPush(e.buffer.payload, tMs));
          } else if (e.buffer.cid === COMMAND_TIME.cid) {
            this.seed = {
              ...this.seed,
              status: this.seed?.status ?? new Uint8Array(0),
              statusTMs: this.seed?.statusTMs ?? Number.NEGATIVE_INFINITY,
              time: e.buffer.payload,
              timeTMs: tMs,
            };
            out.push(...this.onClockPush(e.buffer.payload, tMs));
          }
          break;

        // Frame 0x20's setpoints, kept beside the seed so that a settings
        // buffer older than the age limit can still be shown to be current;
        // see seedCorroborated. The other display frames carry nothing a
        // write merges into.
        case 'display':
          if (e.id !== LIN_ID.DISPLAY_0) break;
          this.seed = {
            ...this.seed,
            status: this.seed?.status ?? new Uint8Array(0),
            statusTMs: this.seed?.statusTMs ?? Number.NEGATIVE_INFINITY,
            display: {
              targetTempRoom: e.fields.targetTempRoom ?? null,
              targetTempWater: e.fields.targetTempWater ?? null,
            },
            displayTMs: tMs,
          };
          break;

        case 'ac':
          if (e.id !== LIN_ID.AC_STATUS) break;
          this.seed = {
            ...this.seed,
            status: this.seed?.status ?? new Uint8Array(0),
            statusTMs: this.seed?.statusTMs ?? Number.NEGATIVE_INFINITY,
            ac: {
              mode: e.fields.mode.code,
              fanSpeed: e.fields.fanSpeed.code,
              targetTemp: e.fields.targetTemp,
            },
            acTMs: tMs,
          };
          out.push(
            ...this.onAcReport(
              e.fields.mode.code,
              e.fields.fanSpeed.code,
              e.fields.targetTemp,
              tMs,
            ),
          );
          break;

        case 'service': {
          if (e.direction !== 'from-cp-plus') break;
          const msg = { nad: e.nad, sid: e.sid, payload: e.payload };
          const page = readByIdentifierPage(msg);
          if (page !== undefined) {
            const answer = IDENTIFIER_PAGE_ANSWERS[page];
            if (answer)
              this.enqueue(
                LIN_ID.TP_SLAVE_TO_MASTER,
                answer,
                `identifier page 0x${page.toString(16)}`,
                tMs,
              );
          } else if (isHeartbeat(msg)) {
            this.enqueue(LIN_ID.TP_SLAVE_TO_MASTER, HEARTBEAT_ANSWER, 'heartbeat', tMs);
          } else if (isAssignNad(msg)) {
            this.enqueue(LIN_ID.TP_SLAVE_TO_MASTER, ASSIGN_NAD_ACK, 'assign nad ack', tMs);
          } else if (isUploadRequest(msg)) {
            out.push(...this.onUploadRequest(tMs));
          }
          break;
        }

        default:
          break;
      }
    }
    return out;
  }

  /** Ask for a change. Validation errors are returned, not thrown. */
  queueCommand(
    id: string,
    input: TrumaCommandInput,
    tMs: number,
  ): { ok: true; notices: SlaveNotice[] } | { ok: false; errors: string[] } {
    const seed = this.seedIfUsable();
    // The policy runs here, against the seed, because the seed is the one
    // authoritative picture of what is running - and the very thing the write
    // is about to be merged into, so the two cannot disagree.
    let effective = input;
    let applied: string[] = [];
    if (this.options.exclusivity && seed) {
      const policed = applyExclusivity(input, policyCurrent(seedValues(seed)));
      if (!policed.ok) return { ok: false, errors: [policed.error] };
      effective = policed.input;
      applied = policed.applied;
    }
    const checked = validateCommand(effective, seed, {
      tMs,
      defaultTargetTempRoom: this.options.defaultTargetTempRoom,
      defaultTargetTempAc: this.options.defaultTargetTempAc,
      seedMaxAgeMs: this.options.seedMaxAgeMs,
      acSeedMaxAgeMs: this.options.acSeedMaxAgeMs,
    });
    if (!checked.ok) return checked;
    const notices: SlaveNotice[] = [];
    const planned = this.plan(id, checked.command, tMs);
    const plannedNotice = (prefix: string): CommandNotice => ({
      ...this.setPhase(
        planned,
        'planned',
        `${prefix}${planned.uploads.length} buffer(s) to upload: ${JSON.stringify(describeValues(checked.command.values))}` +
          (applied.length > 0 ? `; also ${applied.join(', ')}` : ''),
      ),
      effective,
      applied,
    });
    if (this.current && !COMMAND_OVER.includes(this.current.phase)) {
      if (this.current.phase === 'uploading') {
        // A buffer's frames are queued for the CP Plus to poll; they go out
        // as they are, and the newer command takes over the moment the
        // buffer is complete. Held, not refused: whoever asked did not
        // choose the moment.
        if (this.next)
          notices.push(
            this.setPhase(this.next.cmd, 'cancelled', 'replaced by a newer command', planned.id),
          );
        this.next = { cmd: planned, effective, applied };
        notices.push(plannedNotice('held until the buffer in flight is out; '));
        return { ok: true, notices };
      }
      // Every command ends in a terminal phase, or whoever is waiting on it
      // - the node's pending list, an adapter's optimistic value - waits for
      // ever. Not yet asked for, the newer request simply replaces it; sent
      // and awaiting the panel's word, the newer one supersedes it, and the
      // panel's answer will show in the state either way.
      notices.push(
        this.setPhase(
          this.current,
          'cancelled',
          this.current.phase === 'planned'
            ? 'replaced by a newer command'
            : 'superseded by a newer command while awaiting confirmation',
          planned.id,
        ),
      );
    }
    this.current = planned;
    notices.push(plannedNotice(''));
    return { ok: true, notices };
  }

  /**
   * Ask for the CP Plus clock to be set. One buffer, built on the clock the
   * panel last pushed; refused rather than queued while another command is in
   * flight, because a clock sync chooses its own moment and a setpoint does not.
   */
  queueClock(
    id: string,
    time: ClockTime,
    tMs: number,
  ): { ok: true; notices: SlaveNotice[] } | { ok: false; errors: string[] } {
    const seedTime = this.seed?.time;
    const seedTMs = this.seed?.timeTMs ?? Number.NEGATIVE_INFINITY;
    if (!seedTime) {
      return {
        ok: false,
        errors: ['the CP Plus has not pushed its clock yet; it does so once a minute'],
      };
    }
    if (tMs - seedTMs > this.options.seedMaxAgeMs) {
      return {
        ok: false,
        errors: [
          `the last clock push is ${Math.round((tMs - seedTMs) / 1000)}s old; waiting for a fresh one`,
        ],
      };
    }
    if (this.next || (this.current && !COMMAND_OVER.includes(this.current.phase))) {
      return {
        ok: false,
        errors: ['a command is in flight; sync the clock when nothing is pending'],
      };
    }
    const planned: InFlightCommand = {
      kind: 'clock',
      id,
      time,
      uploads: [clockUpload(seedTime, time)],
      next: 0,
      counters: [],
      acked: new Set(),
      retries: 0,
      phase: 'planned',
      plannedTMs: tMs,
      inFlight: 0,
      sawPushAfterSend: false,
    };
    this.current = planned;
    return {
      ok: true,
      notices: [
        this.setPhase(planned, 'planned', `1 buffer to upload: clock ${describeClock(time)}`),
      ],
    };
  }

  /**
   * Withdraw the named command, if it has not gone out: one still waiting to
   * be asked for, or held behind an upload. One whose bytes are on their way,
   * or out, runs to its own end; cancelling it would only lose its verdict.
   */
  cancel(id: string, tMs: number): SlaveNotice[] {
    void tMs;
    const held = this.next;
    if (held && held.cmd.id === id) {
      this.next = undefined;
      return [this.setPhase(held.cmd, 'cancelled', 'cancelled before the CP Plus asked for it')];
    }
    const c = this.current;
    if (!c || c.id !== id || (c.phase !== 'planned' && c.phase !== 'stalled')) return [];
    this.current = undefined;
    return [this.setPhase(c, 'cancelled', 'cancelled before the CP Plus asked for it')];
  }

  /** Periodic housekeeping: timeouts and silence. */
  tick(tMs: number): SlaveNotice[] {
    const out = this.takeDeferred();
    const c = this.current;

    // Echoes that never came.
    while (
      this.sentUnverified.length > 0 &&
      tMs - this.sentUnverified[0]!.sentTMs > this.options.echoMaxAgeMs
    ) {
      const missing = this.sentUnverified.shift()!;
      this.stats.echoMissing += 1;
      this.consecutiveMissing += 1;
      out.push({ kind: 'echo-missing', tag: missing.response.tag });
    }

    if (
      this.lastPollTMs !== null &&
      !this.quietReported &&
      tMs - this.lastPollTMs > this.options.busQuietMs
    ) {
      this.quietReported = true;
      out.push({ kind: 'bus-quiet', sinceTMs: this.lastPollTMs });
    }

    // A command held behind an upload has a clock of its own: it was asked
    // for at a moment, and is over at the same age as any other, whatever
    // the buffer in front of it is doing.
    const held = this.next;
    if (held && tMs - held.cmd.plannedTMs > this.options.commandTimeoutMs) {
      this.next = undefined;
      out.push(
        this.setPhase(held.cmd, 'cancelled', 'held too long behind an upload that never finished'),
      );
    }

    if (!c) return out;
    const age = tMs - c.plannedTMs;
    if (c.phase === 'uploading') {
      // The CP Plus polls 0x3D every few tens of milliseconds while a buffer
      // crosses; this long without draining the frames, it has stopped
      // mid-transfer. The frames are withdrawn and the buffer retried as
      // for a stale frame, so the command ends in its own time instead of
      // resuming whenever polling comes back - by which time the node, and
      // everyone behind it, has long given it up.
      if (
        c.uploadQueuedTMs !== undefined &&
        tMs - c.uploadQueuedTMs > this.options.uploadRequestTimeoutMs
      ) {
        const kept = this.responses.filter((r) => !r.tag.startsWith('upload'));
        this.stats.staleDropped += this.responses.length - kept.length;
        this.responses = kept;
        this.abortUpload('the CP Plus stopped polling mid-buffer', tMs);
        out.push(...this.takeDeferred());
      }
    } else if (c.phase === 'planned' || c.phase === 'stalled') {
      if (age > this.options.commandTimeoutMs) {
        out.push(this.setPhase(c, 'failed', 'the CP Plus never asked for the upload'));
        this.current = undefined;
      } else if (
        c.phase === 'planned' &&
        age > this.options.uploadRequestTimeoutMs &&
        this.lastPollTMs !== null
      ) {
        out.push(this.setPhase(c, 'stalled', 'no upload request yet; still pending'));
      }
    } else if (c.phase === 'awaiting-ack' || c.phase === 'acked') {
      if (c.sentAllTMs !== undefined && tMs - c.sentAllTMs > this.options.ackTimeoutMs) {
        const allAcked = c.acked.size === c.counters.length;
        // Every upload was acknowledged and the CP Plus has since reported
        // its settings without ever showing ours: it declined them. Anything
        // less certain is reported as unconfirmed, not as a rejection.
        const clock = c.kind === 'clock';
        if (allAcked && c.sawPushAfterSend) {
          out.push(
            this.setPhase(
              c,
              'rejected-by-panel',
              clock
                ? 'every upload was acknowledged, but the CP Plus reports a different time from the one sent'
                : 'every upload was acknowledged, but the CP Plus reports different values from those sent',
            ),
          );
        } else {
          out.push(
            this.setPhase(
              c,
              'unconfirmed',
              allAcked
                ? clock
                  ? 'acknowledged, but no clock push confirmed the time'
                  : 'acknowledged, but no settings push confirmed the values'
                : `only ${c.acked.size} of ${c.counters.length} uploads were acknowledged`,
            ),
          );
        }
        this.current = undefined;
      }
    }
    return out;
  }

  /** How many consecutive echoes have gone missing; the caller's guard reads this. */
  get missingEchoes(): number {
    return this.consecutiveMissing;
  }

  /** Something in the caller's world (a guard trip) ends the command in flight. */
  abort(reason: string): SlaveNotice[] {
    const c = this.current;
    const held = this.next;
    this.responses = this.responses.filter((r) => !r.tag.startsWith('upload'));
    this.current = undefined;
    this.next = undefined;
    const out: SlaveNotice[] = [];
    if (c) out.push(this.setPhase(c, 'failed', reason));
    if (held) out.push(this.setPhase(held.cmd, 'failed', reason));
    return out;
  }

  snapshot(): {
    seed: { statusTMs: number; acTMs?: number } | undefined;
    queued: string[];
    command: InFlightCommand | undefined;
    /** The id of a command held behind the buffer in flight, if any. */
    next: string | undefined;
    commandCounter: number | null;
  } {
    return {
      seed: this.seed && { statusTMs: this.seed.statusTMs, acTMs: this.seed.acTMs },
      queued: this.responses.map((r) => r.tag),
      command: this.current && { ...this.current, acked: new Set(this.current.acked) },
      next: this.next?.cmd.id,
      commandCounter: this.lastCounter,
    };
  }

  // ---- internals -----------------------------------------------------------

  private plan(id: string, command: ValidatedCommand, tMs: number): InFlightCommand {
    return {
      kind: 'settings',
      id,
      command,
      uploads: planUploads(command, this.options.sequence),
      next: 0,
      counters: [],
      acked: new Set(),
      retries: 0,
      phase: 'planned',
      plannedTMs: tMs,
      inFlight: 0,
      sawPushAfterSend: false,
    };
  }

  /**
   * The held command takes the place of the current one, which ends. Called
   * from the header path, which has nobody to hand notices to, so they are
   * deferred; the held command's own `planned` was reported when it arrived.
   */
  private installNext(detail: string): void {
    const held = this.next;
    if (!held) return;
    this.next = undefined;
    if (this.current)
      this.deferred.push(this.setPhase(this.current, 'cancelled', detail, held.cmd.id));
    this.current = held.cmd;
  }

  private seedIfUsable(): WriteSeed | undefined {
    if (!this.seed || this.seed.status.length === 0) return undefined;
    return this.seed;
  }

  private prepare(id: number, data: readonly number[], tag: string, tMs: number): PreparedResponse {
    this.stats.prepared += 1;
    const bytes = Uint8Array.from(data);
    const checksum = checksumFor(id, rawPid(id), bytes);
    return { id, data: bytes, bytes: Uint8Array.from([...bytes, checksum]), tag, preparedTMs: tMs };
  }

  private enqueue(
    id: number,
    data: readonly number[] | Uint8Array,
    tag: string,
    tMs: number,
  ): void {
    this.stats.requestsAnswered += 1;
    this.responses.push(this.prepare(id, Array.from(data), tag, tMs));
  }

  private nextCounter(): number {
    const next = this.lastCounter === null ? 1 : nextCommandCounter(this.lastCounter);
    this.lastCounter = next;
    return next;
  }

  private onUploadRequest(tMs: number): SlaveNotice[] {
    const c = this.current;
    if (
      !c ||
      c.next >= c.uploads.length ||
      (c.phase !== 'planned' && c.phase !== 'uploading' && c.phase !== 'stalled')
    ) {
      // Nothing to upload: the real box has never been seen asked in this
      // state, and it has nothing to answer with. Leave the poll alone.
      return [];
    }
    const upload = c.uploads[c.next]!;
    const counter = this.nextCounter();
    c.counters.push(counter);
    const frames = uploadFrames(uploadBuffer(upload, counter));
    frames.forEach((data, i) =>
      this.enqueue(
        LIN_ID.TP_SLAVE_TO_MASTER,
        data,
        `upload ${c.next + 1}/${c.uploads.length} frame ${i + 1}/${frames.length}`,
        tMs,
      ),
    );
    c.inFlight = frames.length;
    c.uploadQueuedTMs = tMs;
    this.stats.uploads += 1;
    return [
      this.setPhase(
        c,
        'uploading',
        `buffer ${c.next + 1} of ${c.uploads.length} (cid 0x${upload.cid.toString(16)}, counter ${counter})`,
      ),
    ];
  }

  private takeDeferred(): SlaveNotice[] {
    if (this.deferred.length === 0) return [];
    const out = this.deferred;
    this.deferred = [];
    return out;
  }

  private bufferSent(tMs: number): void {
    const c = this.current!;
    c.next += 1;
    if (this.next) {
      this.installNext(
        `replaced by a newer command after buffer ${c.next} of ${c.uploads.length} had gone out`,
      );
      return;
    }
    if (c.next < c.uploads.length) {
      c.phase = 'planned';
      return;
    }
    c.sentAllTMs = tMs;
    this.deferred.push(
      this.setPhase(
        c,
        'awaiting-ack',
        `all ${c.uploads.length} buffers sent; waiting for the acknowledgements`,
      ),
    );
  }

  private abortUpload(reason: string, tMs: number): void {
    const c = this.current;
    if (!c) return;
    c.inFlight = 0;
    // The counter just used is burnt; the retry gets a fresh one.
    c.counters.pop();
    c.retries += 1;
    void tMs;
    if (c.retries > this.options.maxRetries) {
      this.current = undefined;
      // A command held behind it is unaffected by the failure: it goes next,
      // and carries what this one asked for, since it was laid over it.
      this.deferred.push(
        this.setPhase(
          c,
          'failed',
          `gave up after ${this.options.maxRetries} retries: ${reason}`,
          this.next?.cmd.id,
        ),
      );
      if (this.next) this.current = this.next.cmd;
      this.next = undefined;
      return;
    }
    this.deferred.push(
      this.setPhase(c, 'planned', `retry ${c.retries} of ${this.options.maxRetries}: ${reason}`),
    );
    // Nothing is in flight now, so a held command need not wait for the retry.
    this.installNext('replaced by a newer command while its upload was being retried');
  }

  private onAck(counter: number, tMs: number): SlaveNotice[] {
    void tMs;
    this.lastCounter = this.lastCounter === null ? counter : Math.max(this.lastCounter, counter);
    const c = this.current;
    if (!c || !c.counters.includes(counter)) return [];
    c.acked.add(counter);
    if (c.phase === 'awaiting-ack' && c.acked.size === c.counters.length) {
      const out = [this.setPhase(c, 'acked', `all ${c.counters.length} uploads acknowledged`)];
      // A write that asked for what the CP Plus already reports gets no
      // prompt push - there is nothing new to report - so the last push is
      // the confirmation. Seen on the real bus with a no-op write.
      if (this.seedMatchesCommand(c)) {
        this.current = undefined;
        out.push(
          this.setPhase(
            c,
            'confirmed',
            'acknowledged, and the CP Plus already reports the values that were sent',
          ),
        );
      }
      return out;
    }
    return [];
  }

  /**
   * Whether the settings the CP Plus last pushed already carry what the
   * command sent. Never for the clock: the push in hand is from before the
   * write, and a panel that happened to read near the time sent would pass
   * whether it took the write or not. The clock push comes once a minute,
   * well inside the acknowledgement window, so there is one to wait for.
   */
  private seedMatchesCommand(c: InFlightCommand): boolean {
    if (!this.seed || c.kind === 'clock') return false;
    const ours = settingsUploadOf(c);
    if (ours) return sameBytes(this.seed.status.subarray(0, ours.length), ours);
    const ac = this.seed.ac;
    return ac !== undefined && acReportMatches(c.command.values, ac);
  }

  /**
   * A settings push after our uploads. One that carries what we sent is the
   * confirmation; one that does not is remembered but is no verdict by itself,
   * because the CP Plus applies the buffers one at a time and pushes between
   * them - the real bus showed two intermediate pushes before the matching
   * one. The verdict for a command that never matches is made in tick().
   */
  private onSettingsPush(payload: Uint8Array, tMs: number): SlaveNotice[] {
    void tMs;
    const c = this.current;
    if (!c || c.kind !== 'settings') return [];
    if (c.phase !== 'awaiting-ack' && c.phase !== 'acked') return [];
    const ours = settingsUploadOf(c);
    if (!ours) return [];
    if (sameBytes(payload.subarray(0, ours.length), ours)) {
      this.current = undefined;
      return [this.setPhase(c, 'confirmed', 'the CP Plus now reports the values that were sent')];
    }
    c.sawPushAfterSend = true;
    return [];
  }

  /**
   * The clock push after a clock write; the same verdict as onSettingsPush,
   * judged against the time sent plus the time since the upload went out.
   */
  private onClockPush(payload: Uint8Array, tMs: number): SlaveNotice[] {
    const c = this.current;
    if (!c || c.kind !== 'clock') return [];
    if (c.phase !== 'awaiting-ack' && c.phase !== 'acked') return [];
    if (clockMatches(c.time, payload, tMs - (c.sentAllTMs ?? tMs))) {
      this.current = undefined;
      return [this.setPhase(c, 'confirmed', 'the CP Plus now reports the time that was sent')];
    }
    c.sawPushAfterSend = true;
    return [];
  }

  /** Frame 0x17 after an AC-only command either shows it or does not; see onSettingsPush. */
  private onAcReport(mode: number, fan: number, target: number | null, tMs: number): SlaveNotice[] {
    void tMs;
    const c = this.current;
    if (!c || c.kind !== 'settings' || settingsUploadOf(c)) return [];
    if (c.phase !== 'awaiting-ack' && c.phase !== 'acked') return [];
    if (acReportMatches(c.command.values, { mode, fanSpeed: fan, targetTemp: target })) {
      this.current = undefined;
      return [
        this.setPhase(c, 'confirmed', 'the air conditioner now reports the values that were sent'),
      ];
    }
    c.sawPushAfterSend = true;
    return [];
  }

  private setPhase(
    c: InFlightCommand,
    phase: CommandPhase,
    detail: string,
    replacedBy?: string,
  ): CommandNotice {
    c.phase = phase;
    return {
      kind: 'command',
      id: c.id,
      phase,
      detail,
      counters: [...c.counters],
      ...(replacedBy !== undefined ? { replacedBy } : {}),
    };
  }
}

/**
 * The settings buffer a command uploaded, if it uploaded one. Any command that
 * did - heating, water or energy - is confirmed by the CP Plus's next settings
 * push carrying those bytes; one that did not is an AC-only command, confirmed
 * by frame 0x17 instead.
 */
function settingsUploadOf(c: InFlightCommand): Uint8Array | undefined {
  return c.uploads.find((u) => u.cid === COMMAND_STATUS.cidWrite)?.payload;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
