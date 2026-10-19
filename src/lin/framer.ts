/**
 * Turns a raw byte stream from the UART into LIN frames.
 *
 * Ported from the `new-sync-logic` branch of inetbox.py (`inetbox/lin.py`),
 * which is a rewrite of that project's original framer; the reasoning in the
 * comments below is largely its hard-won knowledge, with one deliberate
 * extension described under probeUnanswered().
 *
 * The central constraint: we never see the break condition. A LIN frame starts
 * with a break (at least 13 dominant bits), but neither node-serialport nor
 * pyserial reports a received break or a framing error, so the break reaches us
 * only as the side effect of a UART that could not decode it - one or more 0x00
 * bytes, how many depending on the driver and the master's exact break length.
 * Sync is therefore declared on a 0x55 byte followed by a parity-valid PID, and
 * a preceding 0x00 is treated as confirmation rather than a requirement.
 *
 * Nothing here consults inter-byte timing, which is what makes the framer
 * independent of how the operating system happens to chunk the stream. The
 * timestamps carried through exist only so callers can measure and report;
 * re-chunking a capture must not change the events produced, and a test asserts
 * exactly that.
 */

import {
  checksumFor,
  checksumKindFor,
  pythonCompatChecksum,
  type ChecksumKind,
} from './checksum.js';
import { LIN_ID, validatePid } from './pid.js';

/** Data bytes in a Truma frame. Every frame on this bus carries eight. */
export const FRAME_DATA_BYTES = 8;

/** Bytes a complete frame occupies from its sync byte onward. */
const FRAME_SPAN = 2 + FRAME_DATA_BYTES + 1;

/**
 * How many 0x00 bytes a break may collapse into. Used both to recognise the
 * next frame's header and to keep the break out of the discarded-byte
 * statistics, where it would otherwise look like a steady trickle of garbage.
 */
export const MAX_BREAK_BYTES = 4;

/**
 * Frame IDs whose first data byte provably cannot be 0x00.
 *
 * For 0x3C and 0x3D it is a node address, and 0x00 is not a legal LIN address;
 * for 0x18 it is a flag byte that is either 0xFE or 0xFF. That guarantee lets
 * probeUnanswered() resolve a header on a long run of zeros alone, without
 * waiting to see the next sync byte. Every other id has to wait for the
 * confirmation, because an all-zero data field is perfectly possible - a
 * display frame from a heater that is switched off looks exactly like that.
 */
export const ZERO_RUN_RESOLVABLE_IDS: readonly number[] = [
  LIN_ID.DATA_PENDING,
  LIN_ID.TP_MASTER_TO_SLAVE,
  LIN_ID.TP_SLAVE_TO_MASTER,
];

/**
 * Frame IDs whose data field is published by a *slave*, and which may therefore
 * legitimately carry no data at all: if no slave has anything to say, the master
 * sends the header and proceeds straight to the next frame's break.
 *
 * This is every id we know about, including the display frames. That is not an
 * assumption but a reading of a real capture: the LIN-logger sample in
 * inetbox.py's README contains the lone bytes 61, E2, 7D and D8, which are
 * precisely the protected identifiers of frames 0x21, 0x22, 0x3D and 0x18. Four
 * valid identifiers for four of the six ids on this bus is not a coincidence,
 * so the display frames are published by a slave too - presumably the Combi
 * itself rather than the CP Plus - and go unanswered when it has nothing to say.
 *
 * Getting this wrong is not a small matter. A header treated as if it must have
 * a data field swallows the next frame's bytes as its own, so the error
 * cascades; treating an answered header as unanswered costs a single frame and
 * then resynchronises. The failure is asymmetric, so probe broadly.
 */
export const PROBE_UNANSWERED_IDS: readonly number[] = Object.values(LIN_ID);

export interface LinFrame {
  kind: 'frame';
  /** Six-bit frame ID. */
  id: number;
  /** The protected identifier byte as it appeared on the wire. */
  pidByte: number;
  data: Uint8Array;
  checksum: number;
  checksumOk: boolean;
  checksumKind: ChecksumKind;
  /**
   * True when the checksum validates only under inetbox.py's variant. Expected
   * to be unreachable in practice; see pythonCompatChecksum.
   */
  checksumPythonOnly: boolean;
  /** Arrival time of the chunk carrying the PID byte. */
  headerTMs: number;
  /** Arrival time of the chunk carrying the first data byte. */
  dataStartTMs: number;
  /** Arrival time of the chunk carrying the checksum byte. */
  tMs: number;
}

export interface LinUnansweredHeader {
  kind: 'unanswered-header';
  id: number;
  pidByte: number;
  headerTMs: number;
  tMs: number;
}

export interface LinDiscarded {
  kind: 'discarded';
  bytes: Uint8Array;
  /**
   * Why the bytes could not be made sense of: `parity` is a 0x55 that turned
   * out not to head a frame, `unsynced` is everything else. These are not
   * subdivided further because exactly how unusable bytes group into events
   * depends on where the chunk boundaries fell, and inventing finer reasons
   * would imply a precision the stream does not have.
   */
  reason: 'unsynced' | 'parity';
  tMs: number;
}

export type LinEvent = LinFrame | LinUnansweredHeader | LinDiscarded;

export interface FramerStats {
  bytesIn: number;
  bytesDiscarded: number;
  frames: number;
  checksumOk: number;
  checksumBad: number;
  checksumPythonOnly: number;
  parityRejects: number;
  unansweredHeaders: number;
}

function emptyStats(): FramerStats {
  return {
    bytesIn: 0,
    bytesDiscarded: 0,
    frames: 0,
    checksumOk: 0,
    checksumBad: 0,
    checksumPythonOnly: 0,
    parityRejects: 0,
    unansweredHeaders: 0,
  };
}

/**
 * A header the moment it is recognised: sync byte plus a parity-valid PID,
 * before anything is known about the data field. This is the instant a slave
 * has to act on, so it is delivered synchronously rather than as an event.
 */
export interface LinHeader {
  id: number;
  pidByte: number;
  /** Arrival time of the PID byte. */
  tMs: number;
}

export class LinFramer {
  /** Bytes not yet resolved into an event, oldest first. */
  private buf: number[] = [];
  /** Arrival time of each byte in `buf`, same indices. */
  private times: number[] = [];
  readonly stats: FramerStats = emptyStats();

  /**
   * Called synchronously from push() the moment a header is recognised, once
   * per header, before the framer waits for the data field. A LIN slave must
   * start its response within a few milliseconds of the PID, long before the
   * framer can know whether anyone else answered - probeUnanswered() decides
   * that only retrospectively, from the next frame's break. Receive-only users
   * leave this unset. The events push() returns are unaffected.
   */
  onHeader?: (header: LinHeader) => void;

  /**
   * An eager sink for events. When set, push() hands events over as they are
   * produced instead of returning them - in particular everything framed
   * *before* a header is delivered before onHeader fires for it. A slave needs
   * that ordering: the request the CP Plus just finished sending must reach
   * it before the poll that expects the answer. Receive-only users leave this
   * unset and get the events back from push() as before.
   */
  onEvents?: (events: LinEvent[]) => void;

  /** Bytes consumed since construction; with a buffer index this names a byte uniquely. */
  private consumedTotal = 0;
  /** Absolute position of the sync byte of the last header reported, so a header that is re-scanned while its data field is still arriving is reported once. */
  private lastHeaderSeq = -1;

  /** Bytes held back waiting for more data. Useful for diagnostics. */
  get pending(): number {
    return this.buf.length;
  }

  reset(): void {
    // Dropped bytes still count as consumed, so the next header's absolute
    // position cannot collide with the last one reported.
    this.consumedTotal += this.buf.length;
    this.buf = [];
    this.times = [];
  }

  /**
   * Feed a chunk of received bytes and collect whatever can now be resolved.
   * Every byte in the chunk is stamped with `tMs`; bytes within a chunk have no
   * individual arrival times, which is a limitation of the serial API rather
   * than a choice.
   */
  push(chunk: Uint8Array, tMs: number): LinEvent[] {
    this.stats.bytesIn += chunk.length;
    for (const b of chunk) {
      this.buf.push(b);
      this.times.push(tMs);
    }
    const events: LinEvent[] = [];
    while (this.step(events)) {
      /* keep going while progress is being made */
    }
    return this.deliver(events);
  }

  /** Hand accumulated events to the eager sink, if there is one. */
  private deliver(events: LinEvent[]): LinEvent[] {
    if (this.onEvents && events.length > 0) this.onEvents(events.splice(0));
    return events;
  }

  /**
   * Resolve a header that has been waiting for a data field that never came.
   *
   * probeUnanswered() needs to see the next frame's break before it can call a
   * header unanswered, so the last header of a burst would otherwise sit in the
   * buffer until the master spoke again - which, on an idle CP Plus, can be ten
   * seconds. Callers that know the bus has gone quiet use this to settle it
   * immediately. Only applies to IDs whose data field is optional.
   */
  flushIdle(tMs: number): LinEvent[] {
    const events: LinEvent[] = [];
    const sync = this.buf.indexOf(0x55);
    if (sync === -1 || this.buf.length < sync + 2) return events;

    const pidByte = this.buf[sync + 1]!;
    const id = validatePid(pidByte);
    if (id === undefined || !PROBE_UNANSWERED_IDS.includes(id)) return events;

    // Any data field would have arrived long before the caller decided the bus
    // had gone quiet, so a header with nothing but break bytes behind it is
    // settled. Anything else is a partial frame and is left alone.
    const trailing = this.buf.slice(sync + 2);
    if (trailing.length > MAX_BREAK_BYTES || trailing.some((b) => b !== 0x00)) return events;

    const headerTMs = this.times[sync + 1]!;
    this.accountPrefix(sync, 'unsynced', events);
    this.consume(this.buf.length);
    this.stats.unansweredHeaders += 1;
    events.push({ kind: 'unanswered-header', id, pidByte, headerTMs, tMs });
    return events;
  }

  /**
   * Try to resolve one outcome from the buffer alone.
   *
   * Returns true when something was processed or dropped, meaning it is worth
   * looking again; false when the buffer does not yet contain enough to decide
   * anything and the caller should wait for more bytes. Getting that
   * distinction wrong is how the Python version once ended up in a tight
   * unpaced loop whenever a header's data field never fully arrived.
   */
  private step(events: LinEvent[]): boolean {
    let sync: number;
    let pidByte: number;
    let id: number | undefined;

    // Hunt for a sync byte followed by a parity-valid PID. A 0x55 that fails
    // the parity test is a coincidence inside noise or a data field, so drop
    // just that byte and keep scanning rather than discarding the whole buffer.
    for (;;) {
      sync = this.buf.indexOf(0x55);
      if (sync === -1) {
        if (this.buf.length === 0) return false;
        // A run of zeros at the end of the buffer is most likely a break whose
        // sync byte has not arrived yet, so hold on to it. Without this, a
        // chunk boundary falling between a break and its sync byte would turn
        // the break into discarded junk - which both inflates the statistics
        // and makes the framer's output depend on how the stream was chunked.
        const end = this.buf.length - this.trailingBreakRun();
        if (end <= 0) return false;
        // The break has already been set aside above; excusing it again here
        // is what made this counter disagree between chunkings.
        this.accountPrefix(end, 'unsynced', events, false);
        this.consume(end);
        return false;
      }
      if (this.buf.length < sync + 2) {
        // Sync byte found but the PID has not arrived yet. Drop what is ahead
        // of it and keep the sync byte for the next call.
        if (sync === 0) return false;
        this.accountPrefix(sync, 'unsynced', events);
        this.consume(sync);
        return false;
      }
      pidByte = this.buf[sync + 1]!;
      id = validatePid(pidByte);
      if (id !== undefined) break;
      // Account for the bytes ahead of the false sync exactly as the "PID not
      // yet arrived" branch above would have, had the chunk boundary fallen
      // right after the 0x55 - break exemption included - and only then for
      // the 0x55 itself. Folding both into one 'parity' discard counted the
      // zeros before the 0x55 here but not there, so bytesDiscarded and the
      // discard events depended on how the stream happened to be chunked.
      this.accountPrefix(sync, 'unsynced', events);
      this.consume(sync);
      this.accountPrefix(1, 'parity', events);
      this.consume(1);
      this.stats.parityRejects += 1;
    }

    // Report the header exactly once. step() re-scans the same header on every
    // push until its data field has arrived, so a header is named by the
    // absolute position of its sync byte, which survives consumption.
    const headerSeq = this.consumedTotal + sync;
    if (this.onHeader && headerSeq !== this.lastHeaderSeq) {
      this.lastHeaderSeq = headerSeq;
      // Whatever was framed ahead of this header goes out first.
      this.deliver(events);
      this.onHeader({ id, pidByte, tMs: this.times[sync + 1]! });
    }

    if (PROBE_UNANSWERED_IDS.includes(id) && this.probeUnanswered(sync, id, pidByte, events)) {
      return true;
    }

    if (this.buf.length < sync + FRAME_SPAN) {
      // Header confirmed but the data field is still arriving. Keep the header
      // and wait; dropping it here would lose a frame on every chunk boundary.
      if (sync === 0) return false;
      this.accountPrefix(sync, 'unsynced', events);
      this.consume(sync);
      return false;
    }

    const dataStart = sync + 2;
    const frameEnd = sync + FRAME_SPAN;
    const data = Uint8Array.from(this.buf.slice(dataStart, dataStart + FRAME_DATA_BYTES));
    const checksum = this.buf[frameEnd - 1]!;
    const headerTMs = this.times[sync + 1]!;
    const dataStartTMs = this.times[dataStart]!;
    const tMs = this.times[frameEnd - 1]!;

    const expected = checksumFor(id, pidByte, data);
    const checksumOk = checksum === expected;
    const kind = checksumKindFor(id);
    const checksumPythonOnly =
      !checksumOk &&
      checksum === pythonCompatChecksum(kind === 'classic' ? data : [pidByte, ...data]);

    this.accountPrefix(sync, 'unsynced', events);
    this.consume(frameEnd);

    this.stats.frames += 1;
    if (checksumOk) this.stats.checksumOk += 1;
    else this.stats.checksumBad += 1;
    if (checksumPythonOnly) this.stats.checksumPythonOnly += 1;

    events.push({
      kind: 'frame',
      id,
      pidByte,
      data,
      checksum,
      checksumOk,
      checksumKind: kind,
      checksumPythonOnly,
      headerTMs,
      dataStartTMs,
      tMs,
    });
    return true;
  }

  /**
   * Decide whether a header went unanswered by looking at what follows it.
   *
   * When no slave responds, the master sends no data field and proceeds
   * straight to the next frame's break and sync. Mistaking that break for this
   * frame's data would misread the next frame too, so a run of 0x00 is read as
   * "the next header starts here".
   *
   * The reliable signal is a run of zeros followed by a 0x55: that is a break
   * and the next frame's sync byte. For the few ids listed in
   * ZERO_RUN_RESOLVABLE_IDS a long enough run of zeros settles it on its own,
   * because their data field cannot begin with one. Without either, wait - the
   * data field may still be in flight.
   *
   * A frame whose data genuinely began `00 55` would be misread here. For the
   * display frames that would require a temperature pair encoding to 0x500,
   * which is about -145 °C, so it is not a real reading; and the cost if it
   * ever happened is one lost frame rather than a cascade.
   */
  private probeUnanswered(sync: number, id: number, pidByte: number, events: LinEvent[]): boolean {
    const dataStart = sync + 2;
    let probe = dataStart;
    const limit = Math.min(this.buf.length, dataStart + MAX_BREAK_BYTES);
    while (probe < limit && this.buf[probe] === 0x00) probe += 1;

    const zeros = probe - dataStart;

    // The next frame's sync byte, with or without a break in front of it. A
    // break does not always leave a byte behind - step() treats it as optional
    // when syncing - so requiring one here would mean a header followed by a
    // zero-length break could never be recognised, and the next frame would be
    // swallowed as this one's data field. Requiring a parity-valid identifier
    // after the sync byte keeps the false-positive rate at roughly 1 in 1024.
    const confirmedBySync =
      probe < this.buf.length &&
      this.buf[probe] === 0x55 &&
      (zeros > 0
        ? true
        : probe + 1 < this.buf.length && validatePid(this.buf[probe + 1]!) !== undefined);
    const resolvableByZeroRun = zeros >= MAX_BREAK_BYTES && ZERO_RUN_RESOLVABLE_IDS.includes(id);
    if (!confirmedBySync && !resolvableByZeroRun) return false;

    const headerTMs = this.times[sync + 1]!;
    const tMs = this.times[sync + 1 + zeros]!;
    this.accountPrefix(sync, 'unsynced', events);
    // Consume the header only. The zero bytes belong to the next frame's break
    // and are accounted for when that frame is framed.
    this.consume(dataStart);
    this.stats.unansweredHeaders += 1;
    events.push({ kind: 'unanswered-header', id, pidByte, headerTMs, tMs });
    return true;
  }

  /**
   * Account for the first `end` bytes as unusable, without consuming them.
   * Callers consume separately, because the frame path needs the original
   * indices to stay valid while it reads data and timestamps out of the buffer.
   */
  private accountPrefix(
    end: number,
    reason: LinDiscarded['reason'],
    events: LinEvent[],
    /**
     * Whether to treat a short run of zeros at the end of the prefix as the
     * break of the frame we just synced to, rather than as junk. False when
     * the caller has already set the break aside, because excusing it twice
     * made the byte count depend on where the chunk boundary fell.
     */
    exemptBreak = true,
  ): void {
    if (end <= 0) return;
    let count = end;
    if (exemptBreak && reason === 'unsynced') {
      // A short run of zeros at the end of the prefix is the break of the frame
      // we just synced to, not junk. Counting it would make every healthy bus
      // look like it was leaking a few bytes per frame - and because a chunk
      // boundary can fall anywhere, whether those zeros arrive alongside
      // preceding junk or on their own is an accident of scheduling. Splitting
      // them off here is what keeps the byte accounting independent of that.
      let zeros = 0;
      while (zeros < count && this.buf[count - 1 - zeros] === 0x00) zeros += 1;
      count -= Math.min(zeros, MAX_BREAK_BYTES);
      if (count === 0) return;
    }
    const bytes = Uint8Array.from(this.buf.slice(0, count));
    this.stats.bytesDiscarded += bytes.length;
    events.push({ kind: 'discarded', bytes, reason, tMs: this.times[count - 1]! });
  }

  /**
   * Length of a trailing run of 0x00 short enough to still be a break in
   * progress, capped so that a long stretch of zeros - a stuck line rather than
   * a break - is still reported as unusable.
   */
  private trailingBreakRun(): number {
    let run = 0;
    while (run < this.buf.length && this.buf[this.buf.length - 1 - run] === 0x00) run += 1;
    return Math.min(run, MAX_BREAK_BYTES);
  }

  private consume(n: number): void {
    this.buf.splice(0, n);
    this.times.splice(0, n);
    this.consumedTotal += n;
  }
}
