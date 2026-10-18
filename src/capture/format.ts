/**
 * The `.lin` capture format: one line per chunk of bytes as it arrived.
 *
 *   #!truma-capture 1
 *   # port: /dev/serial0
 *   # baud: 9600
 *   # note: real iNet box on bus, panel shows 19.0 room / 18 target
 *   0.000 < 00 55 20 1a 0b 0b 00 00 01 04 20 5f
 *   50.317 < 00
 *   50.319 < 55 61 2e 0b 0b 00 00 22 ff ff 8a
 *   100.511 ! loop mean=0.4 p99=1.8 max=12.3
 *
 * One line per chunk, rather than per frame, is the whole point: it preserves
 * the stream exactly as the operating system delivered it, including break
 * bytes, noise, and frames split across chunk boundaries. Chunk-boundary
 * handling is the framer's hardest bug class, so a fixture that smoothed it
 * away would not be able to test the thing most likely to be wrong.
 *
 * Hex text rather than binary or pcap because these files get committed, read
 * in pull requests, attached to bug reports, and - for the negative cases -
 * written by hand.
 *
 * On timestamps: these are chunk *arrival* times taken when the read handler
 * ran, so they include driver latency and event-loop delay, and bytes within a
 * chunk share one timestamp. Nothing in the framer depends on them; they exist
 * for human reading, for gap statistics, and for measuring how long a slave
 * took to answer.
 */

export const CAPTURE_MAGIC = '#!truma-capture';
export const CAPTURE_VERSION = 1;

/** Bytes per data line before continuing on the next one. */
export const BYTES_PER_LINE = 16;

export type CaptureDirection = 'rx' | 'tx';

export interface CaptureChunk {
  kind: CaptureDirection;
  tMs: number;
  bytes: Uint8Array;
  /** Free-text annotation that followed a `;` on the line. */
  note?: string;
}

export interface CaptureNote {
  kind: 'event';
  tMs: number;
  text: string;
}

export type CaptureEvent = CaptureChunk | CaptureNote;

export interface CaptureHeader {
  version: number;
  fields: Record<string, string>;
}

const DIR_TO_CHAR: Record<CaptureDirection, string> = { rx: '<', tx: '>' };

function formatTime(tMs: number): string {
  return tMs.toFixed(3);
}

export function formatBytes(bytes: Uint8Array | number[]): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
}

/** Render the header block, magic line first. */
export function formatHeader(fields: Record<string, string | number | undefined>): string[] {
  const lines = [`${CAPTURE_MAGIC} ${CAPTURE_VERSION}`];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === '') continue;
    // Newlines would forge extra lines; collapse them.
    lines.push(`# ${key}: ${String(value).replace(/[\r\n]+/g, ' ')}`);
  }
  return lines;
}

/**
 * Render one chunk, wrapping long chunks onto continuation lines so that the
 * exact chunk boundary is still recoverable.
 */
export function formatChunk(
  kind: CaptureDirection,
  tMs: number,
  bytes: Uint8Array,
  note?: string,
): string[] {
  if (bytes.length === 0) return [];
  const lines: string[] = [];
  for (let i = 0; i < bytes.length; i += BYTES_PER_LINE) {
    const slice = bytes.subarray(i, i + BYTES_PER_LINE);
    const marker = i === 0 ? DIR_TO_CHAR[kind] : '.';
    let line = `${formatTime(tMs)} ${marker} ${formatBytes(slice)}`;
    if (i === 0 && note) line += `     ; ${note.replace(/[\r\n]+/g, ' ')}`;
    lines.push(line);
  }
  return lines;
}

export function formatNote(tMs: number, text: string): string {
  return `${formatTime(tMs)} ! ${text.replace(/[\r\n]+/g, ' ')}`;
}

export function formatEvent(event: CaptureEvent): string[] {
  return event.kind === 'event'
    ? [formatNote(event.tMs, event.text)]
    : formatChunk(event.kind, event.tMs, event.bytes, event.note);
}

export class CaptureFormatError extends Error {
  constructor(
    /** The problem on its own, without any location prefix. */
    readonly detail: string,
    readonly line: number,
    readonly file?: string,
  ) {
    super(file ? `${file}:${line}: ${detail}` : `line ${line}: ${detail}`);
    this.name = 'CaptureFormatError';
  }

  /**
   * The same error, attributed to a file. The parser does not know which file
   * it is reading - it is handed lines - so the reader adds that afterwards,
   * which matters when several captures are being compared at once.
   */
  withFile(file: string): CaptureFormatError {
    return new CaptureFormatError(this.detail, this.line, file);
  }
}

function parseHexBytes(text: string, lineNo: number): Uint8Array {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const out = new Uint8Array(tokens.length);
  tokens.forEach((token, i) => {
    if (!/^[0-9a-fA-F]{2}$/.test(token)) {
      throw new CaptureFormatError(`expected a two-digit hex byte, got "${token}"`, lineNo);
    }
    out[i] = Number.parseInt(token, 16);
  });
  return out;
}

/**
 * Incremental parser. Continuation lines have to be merged into the chunk they
 * belong to, so parsing is stateful: feed lines in order, then call `end()`.
 */
export class CaptureParser {
  private lineNo = 0;
  private header: CaptureHeader = { version: CAPTURE_VERSION, fields: {} };
  private sawMagic = false;
  /** Lines carrying something other than whitespace. */
  private contentLines = 0;
  /** The chunk still collecting continuation lines. */
  private open?: CaptureChunk;

  get headerFields(): Readonly<Record<string, string>> {
    return this.header.fields;
  }

  get version(): number {
    return this.header.version;
  }

  /** Feed one line; returns any events it completed. */
  push(rawLine: string): CaptureEvent[] {
    this.lineNo += 1;
    const lineNo = this.lineNo;

    if (rawLine.startsWith(CAPTURE_MAGIC)) {
      const version = Number.parseInt(rawLine.slice(CAPTURE_MAGIC.length).trim(), 10);
      if (!Number.isFinite(version)) {
        throw new CaptureFormatError('magic line has no version number', lineNo);
      }
      if (version > CAPTURE_VERSION) {
        throw new CaptureFormatError(
          `capture format version ${version} is newer than this build understands (${CAPTURE_VERSION})`,
          lineNo,
        );
      }
      this.header.version = version;
      this.sawMagic = true;
      return [];
    }

    const line = rawLine.trim();
    if (line === '') return [];
    this.contentLines += 1;

    if (line.startsWith('#')) {
      const body = line.slice(1).trim();
      const colon = body.indexOf(':');
      if (colon > 0) {
        this.header.fields[body.slice(0, colon).trim()] = body.slice(colon + 1).trim();
      }
      return [];
    }

    const match = /^(\S+)\s+([<>.!])\s*(.*)$/.exec(line);
    if (!match) throw new CaptureFormatError(`cannot parse "${rawLine}"`, lineNo);
    const [, timeText, marker, tail] = match as unknown as [string, string, string, string];

    const tMs = Number.parseFloat(timeText);
    if (!Number.isFinite(tMs)) {
      throw new CaptureFormatError(`"${timeText}" is not a timestamp`, lineNo);
    }

    // An event line's text is free-form and kept whole: stripping a ';'
    // annotation from it, as the data lines below do, would cut any note that
    // happens to contain one and break the format's own round trip.
    if (marker === '!') {
      const out = this.flush();
      out.push({ kind: 'event', tMs, text: tail.trim() });
      return out;
    }

    // Data lines may carry a trailing annotation after ';', so that fixtures
    // can be hand-commented.
    const semicolon = tail.indexOf(';');
    const note = semicolon === -1 ? undefined : tail.slice(semicolon + 1).trim();
    const rest = semicolon === -1 ? tail : tail.slice(0, semicolon).trimEnd();

    if (marker === '.') {
      if (!this.open) {
        throw new CaptureFormatError('continuation line with no chunk to continue', lineNo);
      }
      const extra = parseHexBytes(rest, lineNo);
      const merged = new Uint8Array(this.open.bytes.length + extra.length);
      merged.set(this.open.bytes);
      merged.set(extra, this.open.bytes.length);
      this.open.bytes = merged;
      return [];
    }

    const out = this.flush();
    this.open = {
      kind: marker === '<' ? 'rx' : 'tx',
      tMs,
      bytes: parseHexBytes(rest, lineNo),
      ...(note ? { note } : {}),
    };
    return out;
  }

  /** Emit any chunk still open. Call once the input is exhausted. */
  end(): CaptureEvent[] {
    const out = this.flush();
    // An empty or all-whitespace file is accepted and yields nothing: that is
    // what an interrupted capture leaves behind, and it is not worth an error.
    // A file with actual content but no magic line is a different matter - most
    // likely the wrong file was passed - and is worth refusing loudly.
    if (!this.sawMagic && this.contentLines > 0) {
      throw new CaptureFormatError(
        `not a capture file: expected a "${CAPTURE_MAGIC}" line`,
        this.lineNo,
      );
    }
    return out;
  }

  private flush(): CaptureEvent[] {
    if (!this.open) return [];
    const chunk = this.open;
    this.open = undefined;
    return [chunk];
  }
}

/** Parse a whole capture from text. */
export function parseCapture(text: string): { header: CaptureHeader; events: CaptureEvent[] } {
  const parser = new CaptureParser();
  const events: CaptureEvent[] = [];
  for (const line of text.split('\n')) events.push(...parser.push(line));
  events.push(...parser.end());
  return { header: { version: parser.version, fields: { ...parser.headerFields } }, events };
}

/** Render a whole capture back to text, header included. */
export function formatCapture(
  fields: Record<string, string | number | undefined>,
  events: Iterable<CaptureEvent>,
): string {
  const lines = formatHeader(fields);
  for (const event of events) lines.push(...formatEvent(event));
  return `${lines.join('\n')}\n`;
}
