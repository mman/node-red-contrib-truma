/**
 * Imports a debug log written by inetbox.py.
 *
 * Running that service with DEBUG_LIN=1 produces lines like
 *
 *   in < 00 55 20 1a 0b 0b 00 00 01 04 20 5f → processing
 *   in < 55 d8 → checking if answer required
 *   out > fe ff ff ff ff ff ff ff 2a
 *
 * which is the cheapest possible source of real traffic: no hardware, no
 * wiring, and it includes the settings buffers that only appear once something
 * is acting as the iNet box.
 *
 * Two things to know about the result.
 *
 * It is post-framing. The log records frames that inetbox.py had already
 * decided were frames, so the break bytes and the exact chunk boundaries are
 * gone. An import can therefore confirm that we decode the same *values* from
 * the same bytes - which is a genuinely useful oracle - but it cannot exercise
 * resynchronisation. Only a capture taken from the wire can do that.
 *
 * Transmissions are merged into the received stream. An `out >` line is what
 * inetbox.py put on the bus, and a passive listener tapping that same bus would
 * have seen those bytes arrive like any others. Merging them reproduces what a
 * sniffer would have recorded, and it is what makes an imported log show both
 * halves of a conversation.
 */

import { rawPid, validatePid } from '../lin/pid.js';
import type { CaptureEvent } from './format.js';

/** Time one byte takes at 9600 baud, for synthesising timestamps. */
export const MS_PER_BYTE = 10 / 9.6;

export interface ImportResult {
  events: CaptureEvent[];
  /** Lines that looked like traffic but could not be read. */
  skipped: { line: number; text: string; reason: string }[];
  /** Lines carrying no traffic at all, counted but not reported. */
  ignored: number;
}

/**
 * Pull a leading timestamp off a log line, in milliseconds.
 *
 * inetbox.py writes bare messages to the console but prefixes them when
 * LOG_DIR is set, so both shapes have to be accepted.
 */
function leadingTimestampMs(text: string): { tMs?: number; rest: string } {
  // 2026-10-16 19:41:02,317 ...
  const iso = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2}):(\d{2})[,.](\d{1,6})\s+(.*)$/.exec(text);
  if (iso) {
    const [, , hh, mm, ss, frac, rest] = iso as unknown as string[];
    const ms =
      (Number(hh) * 3600 + Number(mm) * 60 + Number(ss)) * 1000 +
      Number(frac!.padEnd(3, '0').slice(0, 3));
    return { tMs: ms, rest: rest! };
  }
  // 19:41:02,317 ...
  const clock = /^(\d{2}):(\d{2}):(\d{2})[,.](\d{1,6})\s+(.*)$/.exec(text);
  if (clock) {
    const [, hh, mm, ss, frac, rest] = clock as unknown as string[];
    const ms =
      (Number(hh) * 3600 + Number(mm) * 60 + Number(ss)) * 1000 +
      Number(frac!.padEnd(3, '0').slice(0, 3));
    return { tMs: ms, rest: rest! };
  }
  return { rest: text };
}

/** Read hex byte tokens from the start of `text`, stopping at anything else. */
function leadingHexBytes(text: string): number[] {
  const out: number[] = [];
  for (const token of text.trim().split(/\s+/)) {
    if (!/^[0-9a-fA-F]{2}$/.test(token)) break;
    out.push(Number.parseInt(token, 16));
  }
  return out;
}

export interface ImportPylogOptions {
  /**
   * Prepend a synthetic break byte to a frame logged without one. inetbox.py's
   * newer framer logs from the sync byte onward, and without this every frame
   * would be counted as a resync that had no break in front of it.
   */
  synthesiseBreak?: boolean;
}

export function importPylog(text: string, options: ImportPylogOptions = {}): ImportResult {
  const { synthesiseBreak = true } = options;
  const events: CaptureEvent[] = [];
  const skipped: ImportResult['skipped'] = [];
  let ignored = 0;

  let clock = 0;
  let baseTMs: number | null = null;
  // A bare clock stamp ("23:59:59,900") wraps at midnight. Without tracking
  // the wrap, every line after it reads as earlier than the base and the
  // whole remainder of the log collapses onto the byte-paced fallback.
  let lastStamped: number | null = null;
  let dayOffset = 0;

  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;

    const { tMs: stamped, rest } = leadingTimestampMs(line);
    const match = /^(in\s*<|out\s*>)\s*(.*)$/.exec(rest);
    if (!match) {
      ignored += 1;
      continue;
    }

    const [, marker, tail] = match as unknown as [string, string, string];
    let bytes = leadingHexBytes(tail);
    if (bytes.length === 0) {
      // "in < 00 55 not a proper sync" and similar carry no usable bytes.
      ignored += 1;
      continue;
    }

    const inbound = marker.startsWith('in');
    if (inbound && synthesiseBreak && bytes[0] === 0x55) bytes = [0x00, ...bytes];

    // A header logged as "55 d8" names the frame by its protected identifier,
    // which is what belongs on the wire, so nothing to fix. But guard against a
    // log that recorded the bare six-bit id instead: feeding that through would
    // fail the parity check and the frame would be thrown away.
    const syncAt = bytes.indexOf(0x55);
    if (inbound && syncAt !== -1 && syncAt + 1 < bytes.length) {
      const candidate = bytes[syncAt + 1]!;
      if (validatePid(candidate) === undefined) {
        const repaired = rawPid(candidate & 0x3f);
        if (validatePid(repaired) !== undefined && (candidate & 0xc0) === 0) {
          bytes[syncAt + 1] = repaired;
        }
      }
    }

    if (stamped !== undefined) {
      if (baseTMs === null) baseTMs = stamped;
      if (lastStamped !== null && stamped < lastStamped) dayOffset += 86_400_000;
      lastStamped = stamped;
      clock = Math.max(clock, stamped + dayOffset - baseTMs);
    } else {
      // No timestamps in the log: pace it as 9600 baud would have.
      clock += bytes.length * MS_PER_BYTE;
    }

    events.push({
      kind: 'rx',
      tMs: Math.round(clock * 1000) / 1000,
      bytes: Uint8Array.from(bytes),
      ...(inbound ? {} : { note: 'transmitted by inetbox.py' }),
    });

    if (stamped !== undefined) clock += bytes.length * MS_PER_BYTE;
  }

  return { events, skipped, ignored };
}
