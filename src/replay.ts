/**
 * Replays a capture through the framer and the decoder.
 *
 * The re-chunking option is the point of this module as much as the replay is.
 * Because a capture preserves the exact chunk boundaries the operating system
 * produced, feeding the same bytes back in *different* chunks proves the framer
 * does not depend on them - which is the single most valuable property to be
 * able to check, since chunk boundaries are where framing bugs live.
 */

import { LinFramer, type LinEvent } from './lin/framer.js';
import { TrumaDecoder, type TrumaEvent } from './truma/decoder.js';
import { CaptureStats } from './stats.js';
import type { CaptureEvent } from './capture/format.js';
import { applyEvents, emptyState, type TrumaState } from './truma/state.js';

export type Rechunk =
  /** Feed chunks exactly as recorded. */
  | { mode: 'as-recorded' }
  /** Split into fixed-size chunks, ignoring the recorded boundaries. */
  | { mode: 'fixed'; size: number }
  /** Deterministic pseudo-random chunk sizes. */
  | { mode: 'random'; seed: number; maxSize?: number };

export interface ReplayStep {
  lin: LinEvent;
  /** What the decoder made of that one event; often empty. */
  truma: TrumaEvent[];
}

export interface ReplayOptions {
  rechunk?: Rechunk;
  /** Settle a trailing unanswered header at the end of the replay. */
  flushAtEnd?: boolean;
  /**
   * Called for each framed event with whatever the decoder made of it, so a
   * caller can render the two interleaved. Feeding the decoder one event at a
   * time is equivalent to feeding batches - it processes them in order either
   * way - and it is what makes an annotated listing possible.
   */
  onStep?: (step: ReplayStep) => void;
  /** Called for each diagnostic line carried in the capture. */
  onNote?: (note: { tMs: number; text: string }) => void;
}

export interface ReplayResult {
  linEvents: LinEvent[];
  trumaEvents: TrumaEvent[];
  state: TrumaState;
  stats: CaptureStats;
  /** Diagnostic `!` lines carried in the capture, passed through. */
  notes: { tMs: number; text: string }[];
  /** Bytes still held by the framer when the replay ended. */
  pendingBytes: number;
  /**
   * How many chunks were fed to the framer, and how many bytes they carried.
   * Under re-chunking the chunk count differs from the capture's own, which
   * is what lets a test prove the re-chunking actually happened rather than
   * merely that the output matched.
   */
  chunksIn: number;
  bytesIn: number;
}

/** Split a byte stream the way `rechunk` asks for, preserving timestamps. */
function* rechunked(
  events: Iterable<CaptureEvent>,
  rechunk: Rechunk,
): Generator<{ bytes: Uint8Array; tMs: number } | { note: string; tMs: number }> {
  if (rechunk.mode === 'as-recorded') {
    for (const event of events) {
      if (event.kind === 'event') yield { note: event.text, tMs: event.tMs };
      else if (event.kind === 'rx') yield { bytes: event.bytes, tMs: event.tMs };
    }
    return;
  }

  let state = rechunk.mode === 'random' ? rechunk.seed >>> 0 || 1 : 0;
  const nextSize = () => {
    if (rechunk.mode === 'fixed') return rechunk.size;
    // xorshift32: deterministic across platforms.
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const max = rechunk.maxSize ?? 13;
    return 1 + Math.floor(((state >>> 0) / 0x1_0000_0000) * max);
  };

  // Re-chunking has to carry each byte's own timestamp across the new
  // boundaries, otherwise the replay would attribute bytes to the wrong moment
  // and any timing report taken from it would be nonsense.
  let pendingBytes: number[] = [];
  let pendingTimes: number[] = [];

  const drain = function* (all: boolean) {
    while (pendingBytes.length > 0) {
      const size = nextSize();
      if (!all && pendingBytes.length < size) return;
      const take = Math.min(size, pendingBytes.length);
      const bytes = Uint8Array.from(pendingBytes.slice(0, take));
      // Attribute the chunk to its last byte, as a real read would.
      const tMs = pendingTimes[take - 1]!;
      pendingBytes = pendingBytes.slice(take);
      pendingTimes = pendingTimes.slice(take);
      yield { bytes, tMs };
    }
  };

  for (const event of events) {
    if (event.kind === 'event') {
      yield* drain(true);
      yield { note: event.text, tMs: event.tMs };
      continue;
    }
    if (event.kind !== 'rx') continue;
    for (const b of event.bytes) {
      pendingBytes.push(b);
      pendingTimes.push(event.tMs);
    }
    yield* drain(false);
  }
  yield* drain(true);
}

/**
 * Replay a capture. Only received bytes are fed to the framer: transmitted
 * bytes in a capture are our own and were never on the bus as input.
 */
export function replay(events: Iterable<CaptureEvent>, options: ReplayOptions = {}): ReplayResult {
  const framer = new LinFramer();
  const decoder = new TrumaDecoder();
  const stats = new CaptureStats();
  const linEvents: LinEvent[] = [];
  const trumaEvents: TrumaEvent[] = [];
  const notes: { tMs: number; text: string }[] = [];
  let lastTMs = 0;
  let chunksIn = 0;
  let bytesIn = 0;

  const consume = (produced: LinEvent[]) => {
    for (const lin of produced) {
      linEvents.push(lin);
      stats.pushLin([lin]);
      const decoded = decoder.push([lin]);
      trumaEvents.push(...decoded);
      stats.pushTruma(decoded);
      options.onStep?.({ lin, truma: decoded });
    }
  };

  for (const item of rechunked(events, options.rechunk ?? { mode: 'as-recorded' })) {
    if ('note' in item) {
      const note = { tMs: item.tMs, text: item.note };
      notes.push(note);
      options.onNote?.(note);
      continue;
    }
    lastTMs = item.tMs;
    chunksIn += 1;
    bytesIn += item.bytes.length;
    consume(framer.push(item.bytes, item.tMs));
  }

  if (options.flushAtEnd ?? true) consume(framer.flushIdle(lastTMs));

  return {
    linEvents,
    trumaEvents,
    state: applyEvents(emptyState(), trumaEvents),
    stats,
    notes,
    pendingBytes: framer.pending,
    chunksIn,
    bytesIn,
  };
}
