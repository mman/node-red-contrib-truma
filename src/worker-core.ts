/**
 * Everything the iNet box worker does, with its I/O injected so that the whole
 * of it runs in-process against fake ports and fake timers.
 *
 * This is the one place that writes to the bus. The hot path is deliberately
 * short: the framer recognises a header → the slave returns a prebuilt answer
 * → the port writes it. Nothing else runs in between. Everything slower -
 * decoding, state, acknowledgements, commands, statistics - happens after.
 *
 * Three modes, and a guard between them and the bus:
 *
 *  - passive: the receive-only port type; the slave runs in shadow and its
 *    answers are discarded. This is today's node.
 *  - dry-run: a writable port, never written; every answer is reported as
 *    `would-tx` with how long the decision took.
 *  - active: answers as the iNet box - but only after the collision guard has
 *    listened for long enough to be sure nothing else is answering as one,
 *    and only until anything suggests otherwise: an answer we did not send,
 *    an echo that differs from what we sent, or echoes that stop coming.
 */

import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { LinBus, SILENCE_WARN_MS } from './bus.js';
import { LIN_ID } from './lin/pid.js';
import type { LinEvent, LinHeader } from './lin/framer.js';
import { createPort, type PortOptions, type SerialLike } from './serial.js';
import { createWritablePort, type WritableSerialLike } from './serial-tx.js';
import { CaptureStats } from './stats.js';
import { TRUMA_NAD, type TrumaEvent } from './truma/decoder.js';
import { applyEvents, diffState, emptyState, type TrumaState } from './truma/state.js';
import { TrumaSlave, type PreparedResponse, type SlaveNotice } from './truma/slave.js';
import {
  PROTOCOL_VERSION,
  summariseLatency,
  type FromWorker,
  type ToWorker,
  type TxDisableReason,
  type WorkerMode,
  type WorkerOpenOptions,
} from './worker-protocol.js';

/** Listen this long for another iNet box before transmitting: longer than the idle cycle. */
export const GUARD_LISTEN_MS = 20_000;
/** Unanswered 0x18 polls that must be seen before the bus is believed empty of boxes. */
export const GUARD_MIN_UNANSWERED_POLLS = 3;
/** Consecutive missing echoes that disable transmission. */
export const MAX_MISSING_ECHOES = 3;
export const TICK_MS = 250;
export const STATS_INTERVAL_MS = 5_000;
export const STATE_INTERVAL_MS = 1_000;
/** Latency samples kept per series. */
const MAX_SAMPLES = 2_000;

export interface WorkerCoreDeps {
  post: (message: FromWorker) => void;
  /** Monotonic milliseconds. */
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  openReadOnly?: (options: PortOptions) => SerialLike;
  openWritable?: (options: PortOptions) => WritableSerialLike;
  /** Event-loop delay p99 in ms; defaults to perf_hooks. */
  loopDelayP99?: () => number;
}

interface Guard {
  phase: 'off' | 'listening' | 'passed' | 'failed' | 'waiting';
  startedTMs: number;
  unansweredPolls: number;
  answeredPolls: number;
  nad3Answers: number;
}

function monotonicMs(): number {
  return Number(process.hrtime.bigint() / 1000n) / 1000;
}

export class WorkerCore {
  readonly slave: TrumaSlave;
  readonly stats = new CaptureStats();
  private readonly deps: Required<Omit<WorkerCoreDeps, 'loopDelayP99'>> &
    Pick<WorkerCoreDeps, 'loopDelayP99'>;
  private bus?: LinBus;
  private port?: SerialLike;
  private writable?: WritableSerialLike;
  private options?: WorkerOpenOptions;
  private mode: WorkerMode = 'passive';
  private txEnabled = false;
  private guard: Guard = {
    phase: 'off',
    startedTMs: 0,
    unansweredPolls: 0,
    answeredPolls: 0,
    nad3Answers: 0,
  };
  private state: TrumaState = emptyState();
  private stateSeq = 0;
  private lastStatePostAt = 0;
  private statePending = false;
  private stateTimer?: unknown;
  private tickTimer?: unknown;
  private statsTimer?: unknown;
  private histogram?: IntervalHistogram;
  private headerToWrite: number[] = [];
  private writeToEcho: number[] = [];
  private headerToEcho: number[] = [];
  /** The answer last prepared per frame id, for comparing with a real box's. */
  private lastPrepared = new Map<number, PreparedResponse>();
  private shadow = { compared: 0, mismatched: 0 };
  private closed = false;

  constructor(
    deps: WorkerCoreDeps,
    slaveOptions: ConstructorParameters<typeof TrumaSlave>[0] = {},
  ) {
    this.deps = {
      post: deps.post,
      now: deps.now ?? monotonicMs,
      setTimer: deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms)),
      clearTimer: deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)),
      openReadOnly: deps.openReadOnly ?? createPort,
      openWritable: deps.openWritable ?? createWritablePort,
      loopDelayP99: deps.loopDelayP99,
    };
    this.slave = new TrumaSlave(slaveOptions);
    this.deps.post({ type: 'ready', protocolVersion: PROTOCOL_VERSION });
  }

  get currentMode(): WorkerMode {
    return this.mode;
  }

  get transmitting(): boolean {
    return this.txEnabled;
  }

  get currentState(): TrumaState {
    return this.state;
  }

  /** One message from the node. */
  async handle(message: ToWorker): Promise<void> {
    switch (message.type) {
      case 'open':
        await this.open(message.options);
        return;
      case 'close':
        await this.close('closed by the node');
        return;
      case 'set-mode':
        this.setMode(message.mode);
        return;
      case 'command':
        this.command(message.id, message.input);
        return;
      case 'clock':
        this.clock(message.id, message.time);
        return;
      case 'cancel':
        this.emit(this.slave.cancel(message.id, this.elapsed()));
        return;
      case 'get-state':
        this.postState(true);
        return;
      case 'enable-tx':
        this.startGuard();
        return;
    }
  }

  async open(options: WorkerOpenOptions): Promise<void> {
    if (this.bus) throw new Error('already open');
    this.options = options;
    this.mode = options.mode;
    this.txEnabled = false;
    this.closed = false;
    if (options.counterStart !== undefined) this.slave.setCommandCounter(options.counterStart);
    this.slave.configure({
      sequence: options.sequence,
      defaultTargetTempRoom: options.defaultTargetTempRoom,
      defaultTargetTempAc: options.defaultTargetTempAc,
      commandTimeoutMs: options.commandTimeoutMs,
      seedMaxAgeMs: options.seedMaxAgeMs,
      exclusivity: options.exclusivity,
    });

    const openPort = (o: PortOptions): SerialLike => {
      if (this.mode === 'passive') {
        this.port = this.deps.openReadOnly(o);
        return this.port;
      }
      this.writable = this.deps.openWritable(o);
      this.port = this.writable;
      return this.writable;
    };

    const bus = new LinBus({
      path: options.port,
      baudRate: options.baud,
      lowLatency: true,
      silenceWarnMs: options.silenceWarnMs ?? SILENCE_WARN_MS,
      now: this.deps.now,
      openPort,
    });
    this.bus = bus;

    bus.framer.onHeader = (h) => this.onHeader(h);
    bus.on('lin', (events) => this.onLin(events));
    bus.on('truma', (events) => this.onTruma(events));
    bus.on('chunk', (bytes, tMs) => {
      if (this.options?.chunks) this.deps.post({ type: 'chunk', kind: 'rx', tMs, bytes });
    });
    bus.on('error', (err) => this.deps.post({ type: 'error', message: err.message, fatal: false }));
    bus.on('close', () => {
      if (!this.closed) void this.close('the serial port closed');
    });
    bus.on('silence', (s) => this.deps.post({ type: 'silence', ...s }));

    try {
      await bus.open();
    } catch (err) {
      this.bus = undefined;
      this.port = undefined;
      this.writable = undefined;
      throw err;
    }

    if (!this.deps.loopDelayP99) {
      this.histogram = monitorEventLoopDelay({ resolution: 1 });
      this.histogram.enable();
    }
    this.tickTimer = this.deps.setTimer(() => this.tick(), TICK_MS);
    this.statsTimer = this.deps.setTimer(() => this.postStats(), this.statsInterval());
    this.deps.post({ type: 'opened', mode: this.mode });
    if (this.mode !== 'passive') this.startGuard();
    else this.postTxState();
  }

  async close(reason: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.txEnabled = false;
    if (this.tickTimer) this.deps.clearTimer(this.tickTimer);
    if (this.statsTimer) this.deps.clearTimer(this.statsTimer);
    if (this.stateTimer) this.deps.clearTimer(this.stateTimer);
    this.histogram?.disable();
    const bus = this.bus;
    this.bus = undefined;
    this.port = undefined;
    this.writable = undefined;
    await bus?.close();
    this.deps.post({ type: 'closed', reason });
  }

  // ---- the hot path ------------------------------------------------------

  private onHeader(h: LinHeader): void {
    const response = this.slave.onHeader(h.id, h.tMs);
    if (!response) return;
    this.lastPrepared.set(h.id, response);
    const only = this.options?.answerIds;
    if (only && !only.includes(h.id)) return;
    if (this.mode === 'active' && this.txEnabled && this.writable) {
      const delay = this.options?.responseDelayMs ?? 0;
      if (delay > 0) {
        this.deps.setTimer(() => this.transmit(response, h), delay);
      } else {
        this.transmit(response, h);
      }
      return;
    }
    if (this.mode === 'dry-run') {
      this.deps.post({
        type: 'would-tx',
        tMs: h.tMs,
        id: h.id,
        tag: response.tag,
        bytes: response.bytes,
        decidedAfterMs: this.elapsed() - h.tMs,
      });
    }
  }

  private transmit(response: PreparedResponse, h: LinHeader): void {
    const port = this.writable;
    if (!port || !this.txEnabled) return;
    const sentAt = this.elapsed();
    response.headerTMs = h.tMs;
    port.write(response.bytes, (err) => {
      if (err)
        this.deps.post({ type: 'error', message: `write failed: ${err.message}`, fatal: false });
    });
    this.slave.markSent(response, sentAt);
    this.sample(this.headerToWrite, sentAt - h.tMs);
    if (this.options?.chunks)
      this.deps.post({ type: 'chunk', kind: 'tx', tMs: sentAt, bytes: response.bytes });
  }

  // ---- everything after ----------------------------------------------------

  private onLin(events: LinEvent[]): void {
    this.stats.pushLin(events);
    const tMs = this.elapsed();
    for (const e of events) {
      if (e.kind === 'frame') {
        if (this.guard.phase === 'listening' || this.guard.phase === 'waiting') {
          if (e.id === LIN_ID.DATA_PENDING) this.guard.answeredPolls += 1;
          if (e.id === LIN_ID.TP_SLAVE_TO_MASTER && e.data[0] === TRUMA_NAD)
            this.guard.nad3Answers += 1;
        }
        // In passive and dry-run modes every answer on our frames is somebody
        // else's and expected; the slave's verdicts matter only while active.
        const notices = this.slave.onFrame(e, tMs);
        if (this.mode === 'active' && this.txEnabled) this.emit(notices);
        else {
          for (const n of notices) {
            if (n.kind === 'echo-ok') this.sampleEcho(n);
            // Not transmitting, so an answer on our frames is the real box's:
            // compare it with what we would have said. This is the live
            // shadow test, run against the real device before replacing it.
            if (n.kind === 'foreign-answer') this.compareShadow(n.id, n.data);
          }
        }
      } else if (e.kind === 'unanswered-header' && e.id === LIN_ID.DATA_PENDING) {
        if (this.guard.phase === 'listening' || this.guard.phase === 'waiting')
          this.guard.unansweredPolls += 1;
      }
    }
  }

  private onTruma(events: TrumaEvent[]): void {
    this.stats.pushTruma(events);
    const tMs = this.elapsed();
    this.emit(this.slave.onEvents(events, tMs));
    const before = this.state;
    this.state = applyEvents(this.state, events);
    if (this.options?.events) this.deps.post({ type: 'events', events });
    if (this.options?.stateEvery || diffState(before, this.state).length > 0) this.postState(false);
  }

  private emit(notices: SlaveNotice[]): void {
    for (const n of notices) {
      switch (n.kind) {
        case 'command':
          this.deps.post({
            type: 'command-update',
            id: n.id,
            phase: n.phase,
            detail: n.detail,
            counters: n.counters,
            effective: n.effective,
            applied: n.applied,
            replacedBy: n.replacedBy,
          });
          break;
        case 'echo-ok':
          this.sampleEcho(n);
          break;
        case 'echo-mismatch':
          this.disableTx(
            'echo-mismatch',
            `sent ${hex(n.sent)} but the bus carried ${hex(n.received)} (${n.tag})`,
          );
          break;
        case 'foreign-answer':
          this.disableTx(
            'foreign-answer',
            `something else answered frame 0x${n.id.toString(16)} with ${hex(n.data)}`,
          );
          break;
        case 'echo-missing':
          if (this.slave.missingEchoes >= MAX_MISSING_ECHOES) {
            this.disableTx(
              'echo-missing',
              `${this.slave.missingEchoes} responses in a row produced no echo; is TX wired?`,
            );
          }
          break;
        case 'bus-quiet':
          this.deps.post({
            type: 'presence',
            busActive: false,
            lastPollTMs: n.sinceTMs,
            foreignInetbox: false,
          });
          break;
        case 'stale-dropped':
        case 'seed':
          break;
      }
    }
  }

  private tick(): void {
    if (this.closed) return;
    const tMs = this.elapsed();
    this.emit(this.slave.tick(tMs));
    this.checkGuard(tMs);
    this.tickTimer = this.deps.setTimer(() => this.tick(), TICK_MS);
  }

  private command(id: string, input: Parameters<TrumaSlave['queueCommand']>[1]): void {
    this.write(id, () => this.slave.queueCommand(id, input, this.elapsed()));
  }

  private clock(id: string, time: Parameters<TrumaSlave['queueClock']>[1]): void {
    this.write(id, () => this.slave.queueClock(id, time, this.elapsed()));
  }

  /** What every write needs before the slave is asked: active mode, and leave to transmit. */
  private write(id: string, queue: () => ReturnType<TrumaSlave['queueCommand']>): void {
    if (this.mode !== 'active') {
      this.deps.post({
        type: 'command-update',
        id,
        phase: 'failed',
        detail: `the node is in ${this.mode} mode; commands need active mode`,
      });
      return;
    }
    if (!this.txEnabled) {
      this.deps.post({
        type: 'command-update',
        id,
        phase: 'failed',
        detail:
          this.guard.phase === 'listening' || this.guard.phase === 'waiting'
            ? 'still listening for another iNet box before transmitting; try again shortly'
            : 'transmission is disabled; redeploy or send {command:"enable-tx"} once the bus is clear',
      });
      return;
    }
    const result = queue();
    if (!result.ok) {
      this.deps.post({
        type: 'command-update',
        id,
        phase: 'failed',
        detail: result.errors.join('; '),
      });
      return;
    }
    this.emit(result.notices);
  }

  private setMode(mode: WorkerMode): void {
    if (mode === this.mode) return;
    const needsReopen = mode === 'passive' || this.mode === 'passive';
    if (needsReopen) {
      this.deps.post({
        type: 'error',
        message: 'switching between passive and the other modes needs the port reopened',
        fatal: false,
      });
      return;
    }
    this.mode = mode;
    this.txEnabled = false;
    this.emit(this.slave.abort(`mode changed to ${mode}`));
    this.startGuard();
  }

  // ---- the collision guard -------------------------------------------------

  private startGuard(): void {
    if (this.mode === 'passive' || !this.bus) return;
    this.txEnabled = false;
    this.guard = {
      phase: 'listening',
      startedTMs: this.elapsed(),
      unansweredPolls: 0,
      answeredPolls: 0,
      nad3Answers: 0,
    };
    this.deps.post({
      type: 'guard',
      phase: 'listening',
      detail: 'listening for another iNet box before transmitting',
      listenedMs: 0,
    });
    this.postTxState('guard');
  }

  private checkGuard(tMs: number): void {
    const g = this.guard;
    if (g.phase !== 'listening' && g.phase !== 'waiting') return;
    const listened = tMs - g.startedTMs;
    const listenMs = this.options?.listenMs ?? GUARD_LISTEN_MS;
    if (g.answeredPolls > 0 || g.nad3Answers > 0 || this.state.meta.inetboxPresent) {
      g.phase = 'failed';
      this.deps.post({
        type: 'guard',
        phase: 'failed',
        detail: `another iNet box is answering on this bus (${g.answeredPolls} data-pending answers, ${g.nad3Answers} transport answers); not transmitting`,
        listenedMs: listened,
      });
      this.postTxState('guard', 'another iNet box is on the bus');
      return;
    }
    if (listened < listenMs) return;
    if (g.unansweredPolls < GUARD_MIN_UNANSWERED_POLLS) {
      if (g.phase !== 'waiting') {
        g.phase = 'waiting';
        this.deps.post({
          type: 'guard',
          phase: 'waiting',
          detail: `no data-pending polls seen yet (${g.unansweredPolls}); the bus may be idle - still listening`,
          listenedMs: listened,
        });
      }
      return;
    }
    g.phase = 'passed';
    this.deps.post({
      type: 'guard',
      phase: 'passed',
      detail: `${g.unansweredPolls} data-pending polls went unanswered over ${(listened / 1000).toFixed(0)}s; no other iNet box`,
      listenedMs: listened,
    });
    this.txEnabled = this.mode === 'active';
    this.postTxState();
  }

  private disableTx(reason: TxDisableReason, detail: string): void {
    if (!this.txEnabled) return;
    this.txEnabled = false;
    this.guard.phase = 'failed';
    this.emit(this.slave.abort(`transmission disabled: ${detail}`));
    this.postTxState(reason, detail);
  }

  private postTxState(reason?: TxDisableReason, detail?: string): void {
    this.deps.post({
      type: 'tx-state',
      mode: this.mode,
      txEnabled: this.txEnabled,
      reason,
      detail,
    });
  }

  // ---- reporting -----------------------------------------------------------

  private postState(force: boolean): void {
    const interval = this.options?.stateIntervalMs ?? STATE_INTERVAL_MS;
    const since = this.deps.now() - this.lastStatePostAt;
    if (force || since >= interval) {
      if (this.stateTimer) {
        this.deps.clearTimer(this.stateTimer);
        this.stateTimer = undefined;
      }
      this.statePending = false;
      this.lastStatePostAt = this.deps.now();
      this.stateSeq += 1;
      this.deps.post({ type: 'state', state: this.state, seq: this.stateSeq });
      return;
    }
    if (this.statePending) return;
    this.statePending = true;
    this.stateTimer = this.deps.setTimer(() => this.postState(true), interval - since);
  }

  private postStats(): void {
    if (this.closed) return;
    const f = this.bus?.framer.stats;
    const s = this.slave.stats;
    this.deps.post({
      type: 'stats',
      stats: {
        framer: {
          bytesIn: f?.bytesIn ?? 0,
          frames: f?.frames ?? 0,
          checksumBad: f?.checksumBad ?? 0,
          bytesDiscarded: f?.bytesDiscarded ?? 0,
          unansweredHeaders: f?.unansweredHeaders ?? 0,
          sawMasterPoll: this.stats.byId.has(LIN_ID.TP_MASTER_TO_SLAVE),
        },
        slave: {
          headers: s.headers,
          sent: s.sent,
          echoOk: s.echoOk,
          echoMismatch: s.echoMismatch,
          echoMissing: s.echoMissing,
          foreignAnswers: s.foreignAnswers,
          staleDropped: s.staleDropped,
          uploads: s.uploads,
        },
        latency: {
          headerToWrite: summariseLatency(this.headerToWrite),
          writeToEcho: summariseLatency(this.writeToEcho),
          headerToEcho: summariseLatency(this.headerToEcho),
        },
        shadow: { ...this.shadow },
        loopDelayP99: this.deps.loopDelayP99
          ? this.deps.loopDelayP99()
          : this.histogram
            ? this.histogram.percentile(99) / 1e6
            : 0,
      },
    });
    this.histogram?.reset();
    this.deps.post({
      type: 'presence',
      busActive: this.bus ? (this.bus.silenceMs() ?? Number.POSITIVE_INFINITY) < 20_000 : false,
      lastPollTMs: null,
      foreignInetbox: this.state.meta.inetboxPresent,
    });
    this.statsTimer = this.deps.setTimer(() => this.postStats(), this.statsInterval());
  }

  private statsInterval(): number {
    return this.options?.statsIntervalMs ?? STATS_INTERVAL_MS;
  }

  private compareShadow(id: number, real: Uint8Array): void {
    const ours = this.lastPrepared.get(id);
    if (!ours) return;
    this.shadow.compared += 1;
    if (hex(ours.data) !== hex(real)) {
      this.shadow.mismatched += 1;
      this.deps.post({
        type: 'log',
        level: 'warn',
        text: `shadow mismatch on frame 0x${id.toString(16)}: we would send ${hex(ours.data)} (${ours.tag}), the box sent ${hex(real)}`,
      });
    }
    // One real answer consumes one prepared answer; for 0x3D the next poll
    // gets a fresh one or nothing, as it would have on the wire.
    this.lastPrepared.delete(id);
  }

  private sampleEcho(n: { latencyMs: number; fromHeaderMs: number | null }): void {
    this.sample(this.writeToEcho, n.latencyMs);
    if (n.fromHeaderMs !== null) this.sample(this.headerToEcho, n.fromHeaderMs);
  }

  private sample(series: number[], value: number): void {
    if (series.length >= MAX_SAMPLES) series.shift();
    series.push(value);
  }

  private elapsed(): number {
    return this.bus ? this.bus.elapsedMs() : 0;
  }
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
}
