/**
 * Imports a LIN-logger text capture, the format the WomoLIN project's
 * `Trumalogs/` recordings use and that inetbox.py's `bin/read-logfile.py` reads.
 *
 *   00000,025   61                                                        9634    Checksum
 *   00000,126   3C  01  06  B8  40  03  00  00  FF      FC     classic    9615
 *   00000,177   7D                                                        9615    Checksum
 *
 * Columns are: timestamp, the frame's bytes, the checksum, which checksum form
 * the logger decided it was, the measured baud rate, and then notes. A line
 * carrying a single byte is a header the logger saw go unanswered - and indeed
 * the single bytes in the sample above are the protected identifiers of frames
 * 0x21, 0x3D and 0x18, which are exactly the ones a slave publishes.
 *
 * Like the inetbox.py log, this is post-framing: break bytes are gone and the
 * logger has already decided where frames begin. What makes it valuable anyway
 * is that it carries a complete session recorded against a *real* iNet box, and
 * that it states its own opinion of each frame's checksum form - which gives us
 * a free conformance check against our own rules. `verify` collects those
 * disagreements.
 */

import { checksumFor, checksumKindFor } from '../lin/checksum.js';
import { rawPid, validatePid } from '../lin/pid.js';
import type { CaptureEvent } from './format.js';
import type { ImportResult } from './import-pylog.js';

export interface ImportWomolinOptions {
  /**
   * Slice bounds of the data columns among the whitespace-separated tokens,
   * matching `bin/read-logfile.py`'s `--first` and `--last`. The defaults suit
   * the format above.
   */
  first?: number;
  last?: number;
  /** Prepend a synthetic break byte, since the log does not record one. */
  synthesiseBreak?: boolean;
}

export interface WomolinDisagreement {
  line: number;
  /** What the logger said, when it said anything. */
  loggedKind?: string;
  ourKind: string;
  id: number;
  /** Checksum as logged, and as we compute it. */
  loggedChecksum: number;
  ourChecksum: number;
}

export interface ImportWomolinResult extends ImportResult {
  /** Lines where our checksum rules disagree with the logger's. */
  disagreements: WomolinDisagreement[];
  /** Full frames read. */
  frames: number;
  /** Single-byte lines read as unanswered headers. */
  headers: number;
}

function parseTimestampMs(token: string): number | undefined {
  // "00000,126" is seconds and milliseconds, with a comma for the decimal.
  const value = Number.parseFloat(token.replace(',', '.'));
  return Number.isFinite(value) ? value * 1000 : undefined;
}

/**
 * Turn whatever the logger put in the identifier column into the byte that
 * belongs on the wire.
 *
 * The sample log is ambiguous about this: its full-frame lines start with `3C`,
 * and for frame 0x3C the protected identifier happens to equal the six-bit id,
 * so either reading fits. Its single-byte lines, though, clearly carry
 * protected identifiers - `61` for frame 0x21, `E2` for 0x22. So accept either
 * and normalise: if the byte already carries valid parity use it, otherwise
 * treat it as a bare id and add the parity.
 */
function normalisePid(token: number): number | undefined {
  if (validatePid(token) !== undefined) return token;
  if ((token & 0xc0) === 0) return rawPid(token & 0x3f);
  return undefined;
}

export function importWomolin(
  text: string,
  options: ImportWomolinOptions = {},
): ImportWomolinResult {
  const { first = 1, last = -2, synthesiseBreak = true } = options;
  const events: CaptureEvent[] = [];
  const skipped: ImportResult['skipped'] = [];
  const disagreements: WomolinDisagreement[] = [];
  let ignored = 0;
  let frames = 0;
  let headers = 0;

  text.split('\n').forEach((raw, i) => {
    const lineNo = i + 1;
    const line = raw.trim();
    if (line === '') return;

    const tokens = line.split(/\s+/);
    const tMs = parseTimestampMs(tokens[0] ?? '');
    if (tMs === undefined) {
      ignored += 1;
      return;
    }

    const data = tokens.slice(first, last);
    if (data.length === 0 || !data.every((t) => /^[0-9a-fA-F]{2}$/.test(t))) {
      skipped.push({ line: lineNo, text: line, reason: 'data columns are not hex bytes' });
      return;
    }

    const bytes = data.map((t) => Number.parseInt(t, 16));
    const pid = normalisePid(bytes[0]!);
    if (pid === undefined) {
      skipped.push({
        line: lineNo,
        text: line,
        reason: `0x${bytes[0]!.toString(16)} is not a frame identifier`,
      });
      return;
    }
    const id = pid & 0x3f;

    const emit = (wire: number[]) => {
      events.push({
        kind: 'rx',
        tMs: Math.round(tMs * 1000) / 1000,
        bytes: Uint8Array.from(synthesiseBreak ? [0x00, ...wire] : wire),
      });
    };

    if (bytes.length === 1) {
      // A header with no data field: emit just break, sync and identifier.
      headers += 1;
      emit([0x55, pid]);
      return;
    }

    if (bytes.length !== 10) {
      skipped.push({
        line: lineNo,
        text: line,
        reason: `expected 1 or 10 data columns, found ${bytes.length}`,
      });
      return;
    }

    const payload = bytes.slice(1, 9);
    const loggedChecksum = bytes[9]!;
    const ourChecksum = checksumFor(id, pid, payload);
    const ourKind = checksumKindFor(id);
    // The token right after the data columns is the logger's own verdict.
    // `at` rather than indexing, because `last` is normally negative.
    const loggedKind = tokens.at(last)?.toLowerCase();

    if (
      loggedChecksum !== ourChecksum ||
      (loggedKind &&
        (loggedKind === 'classic' || loggedKind === 'enhanced') &&
        loggedKind !== ourKind)
    ) {
      disagreements.push({ line: lineNo, loggedKind, ourKind, id, loggedChecksum, ourChecksum });
    }

    frames += 1;
    emit([0x55, pid, ...payload, loggedChecksum]);
  });

  return { events, skipped, ignored, disagreements, frames, headers };
}
