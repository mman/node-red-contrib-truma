/**
 * The messages between the Node-RED node and the worker process that owns the
 * serial port and answers as the iNet box.
 *
 * Pure types and two tiny helpers. The worker is the only place that can
 * transmit, so everything the node wants done on the bus is a message here,
 * and everything the node learns comes back as one. A version number guards
 * against a node and a worker from different builds talking past each other,
 * which can happen when a package is updated under a running Node-RED.
 */

import type { ClockTime, TrumaCommandInput } from './truma/command.js';
import type { CommandPhase } from './truma/slave.js';
import type { TrumaEvent } from './truma/decoder.js';
import type { TrumaState } from './truma/state.js';

export const PROTOCOL_VERSION = 4;

/**
 * What the worker is allowed to do on the bus.
 *
 *  - `passive`  listens only, through the receive-only port type.
 *  - `dry-run`  computes every answer it would send and reports it; never writes.
 *  - `active`   answers as the iNet box, once the collision guard has passed.
 */
export type WorkerMode = 'passive' | 'dry-run' | 'active';

export interface WorkerOpenOptions {
  port: string;
  baud: number;
  mode: WorkerMode;
  /** How long to listen for another iNet box before enabling transmission. */
  listenMs?: number;
  /** Command counter to continue from, e.g. one persisted from an earlier run. */
  counterStart?: number | null;
  /** Upload the box's full sequence or inetbox.py's single buffer. */
  sequence?: 'full' | 'minimal';
  /** Report every decoded event, not just state changes. */
  events?: boolean;
  /** Report raw chunks, for a capture file. */
  chunks?: boolean;
  /** Report state no more often than this. */
  stateIntervalMs?: number;
  /** Report state after every decoded batch, not only when something changed. */
  stateEvery?: boolean;
  /** Report statistics this often. */
  statsIntervalMs?: number;
  /** Artificial delay before each response, for the latency experiment only. */
  responseDelayMs?: number;
  /** Answer only these frame ids, e.g. [0x18] for the first hardware step. */
  answerIds?: number[];
  silenceWarnMs?: number;
  defaultTargetTempRoom?: number;
  defaultTargetTempAc?: number;
  /** Give up on a command the CP Plus has not asked for after this long. */
  commandTimeoutMs?: number;
  /** Refuse to write on top of a settings push older than this. */
  seedMaxAgeMs?: number;
  /** Keep heating and air conditioning mutually exclusive (the default). */
  exclusivity?: boolean;
}

/** Node → worker. */
export type ToWorker =
  | { type: 'open'; options: WorkerOpenOptions }
  | { type: 'close' }
  | { type: 'set-mode'; mode: WorkerMode }
  | { type: 'command'; id: string; input: TrumaCommandInput }
  /** Set the CP Plus clock; reported back as command updates under the id. */
  | { type: 'clock'; id: string; time: ClockTime }
  | { type: 'cancel'; id: string }
  | { type: 'get-state' }
  | { type: 'enable-tx' };

export type TxDisableReason =
  'foreign-answer' | 'echo-mismatch' | 'echo-missing' | 'mode' | 'guard';

export interface WorkerStats {
  framer: {
    bytesIn: number;
    frames: number;
    checksumBad: number;
    bytesDiscarded: number;
    unansweredHeaders: number;
    /** Whether a 0x3C frame has been seen: the master is polling for a box. */
    sawMasterPoll: boolean;
  };
  slave: {
    headers: number;
    sent: number;
    echoOk: number;
    echoMismatch: number;
    echoMissing: number;
    foreignAnswers: number;
    staleDropped: number;
    uploads: number;
  };
  /**
   * From the PID byte's arrival to the write call; from the write call to the
   * echo's arrival (transmission time plus receive latency); and from the PID
   * byte's arrival to the echo's arrival, which is the response's end as this
   * side sees it. All in ms.
   */
  latency: {
    headerToWrite: { n: number; p50: number; p99: number; max: number };
    writeToEcho: { n: number; p50: number; p99: number; max: number };
    headerToEcho: { n: number; p50: number; p99: number; max: number };
  };
  /** Event-loop delay inside the worker, p99 in ms. */
  loopDelayP99: number;
  /**
   * In passive and dry-run modes, how often the answer we prepared matched
   * what the real iNet box then put on the wire. The live shadow test.
   */
  shadow: { compared: number; mismatched: number };
}

/** Worker → node. */
export type FromWorker =
  | { type: 'ready'; protocolVersion: number }
  | { type: 'opened'; mode: WorkerMode }
  | { type: 'closed'; reason: string }
  | { type: 'error'; message: string; fatal: boolean }
  | { type: 'state'; state: TrumaState; seq: number }
  | { type: 'events'; events: TrumaEvent[] }
  | { type: 'chunk'; kind: 'rx' | 'tx'; tMs: number; bytes: Uint8Array }
  | {
      type: 'would-tx';
      tMs: number;
      id: number;
      tag: string;
      bytes: Uint8Array;
      decidedAfterMs: number;
    }
  | { type: 'stats'; stats: WorkerStats }
  | {
      type: 'tx-state';
      mode: WorkerMode;
      txEnabled: boolean;
      reason?: TxDisableReason;
      detail?: string;
    }
  | {
      type: 'guard';
      phase: 'listening' | 'passed' | 'failed' | 'waiting';
      detail: string;
      listenedMs: number;
    }
  | {
      type: 'command-update';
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
  | { type: 'presence'; busActive: boolean; lastPollTMs: number | null; foreignInetbox: boolean }
  | { type: 'silence'; forMs: number; recovered: boolean }
  | { type: 'log'; level: 'log' | 'warn' | 'error'; text: string };

/** Refuse a message from a different build rather than guessing at it. */
export function assertProtocolVersion(version: number): void {
  if (version !== PROTOCOL_VERSION) {
    throw new Error(
      `worker protocol version ${version} does not match this node's ${PROTOCOL_VERSION}; restart Node-RED after updating the package`,
    );
  }
}

/** Summarise a latency sample set, for stats messages. */
export function summariseLatency(samples: number[]): {
  n: number;
  p50: number;
  p99: number;
  max: number;
} {
  if (samples.length === 0) return { n: 0, p50: 0, p99: 0, max: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) =>
    sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))]!;
  return { n: sorted.length, p50: at(0.5), p99: at(0.99), max: sorted[sorted.length - 1]! };
}
