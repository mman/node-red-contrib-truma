import { describe, expect, it } from 'vitest';
import {
  BYTES_PER_LINE,
  CAPTURE_MAGIC,
  CaptureFormatError,
  type CaptureEvent,
  formatCapture,
  formatChunk,
  parseCapture,
} from '../src/capture/format.js';
import { hex, toHex } from './helpers.js';

const SAMPLE = `${CAPTURE_MAGIC} 1
# port: /dev/serial0
# baud: 9600
# note: real iNet box on bus, panel shows 19.0 room

0.000 < 00 55 20 1a 0b 0b 00 00 01 04 20 5f
50.317 < 00
50.319 < 55 61 2e 0b 0b 00 00 22 ff ff 8a
100.412 > 03 06 f2 17 46 00 1f 00 2e   ; the real iNet box answering
1000.004 ! loop mean=0.4 p99=1.8 max=12.3
`;

describe('parseCapture', () => {
  it('reads the header fields', () => {
    const { header } = parseCapture(SAMPLE);
    expect(header.version).toBe(1);
    expect(header.fields).toMatchObject({
      port: '/dev/serial0',
      baud: '9600',
      note: 'real iNet box on bus, panel shows 19.0 room',
    });
  });

  it('reads chunks, directions and timestamps', () => {
    const { events } = parseCapture(SAMPLE);
    expect(events).toHaveLength(5);
    expect(events[0]).toMatchObject({ kind: 'rx', tMs: 0 });
    expect(events[1]).toMatchObject({ kind: 'rx', tMs: 50.317 });
    expect(events[3]).toMatchObject({ kind: 'tx', tMs: 100.412 });
  });

  it('preserves chunk boundaries exactly', () => {
    const { events } = parseCapture(SAMPLE);
    const chunk = events[1]!;
    if (chunk.kind === 'event') throw new Error('unreachable');
    // The lone break byte arrived on its own: that is the detail a per-frame
    // format would destroy.
    expect(toHex(chunk.bytes)).toBe('00');
  });

  it('keeps an inline annotation', () => {
    const { events } = parseCapture(SAMPLE);
    const chunk = events[3]!;
    if (chunk.kind === 'event') throw new Error('unreachable');
    expect(chunk.note).toBe('the real iNet box answering');
    expect(toHex(chunk.bytes)).toBe('03 06 f2 17 46 00 1f 00 2e');
  });

  it('reads a diagnostic note', () => {
    const { events } = parseCapture(SAMPLE);
    expect(events[4]).toEqual({
      kind: 'event',
      tMs: 1000.004,
      text: 'loop mean=0.4 p99=1.8 max=12.3',
    });
  });

  it('ignores blank lines and comments without a colon', () => {
    const { events } = parseCapture(`${CAPTURE_MAGIC} 1\n\n# just a remark\n1.0 < aa\n`);
    expect(events).toHaveLength(1);
  });

  it('accepts an empty capture', () => {
    expect(parseCapture(`${CAPTURE_MAGIC} 1\n`).events).toEqual([]);
  });

  it('accepts an empty or whitespace-only file, as an interrupted capture leaves', () => {
    expect(parseCapture('').events).toEqual([]);
    expect(parseCapture('\n  \n').events).toEqual([]);
  });
});

describe('continuation lines', () => {
  it('merges a wrapped chunk back into one chunk', () => {
    const bytes = Uint8Array.from({ length: 40 }, (_, i) => i);
    const lines = formatChunk('rx', 1.5, bytes);
    expect(lines).toHaveLength(Math.ceil(40 / BYTES_PER_LINE));
    expect(lines[1]!).toContain(' . ');

    const { events } = parseCapture([`${CAPTURE_MAGIC} 1`, ...lines, ''].join('\n'));
    expect(events).toHaveLength(1);
    const chunk = events[0]!;
    if (chunk.kind === 'event') throw new Error('unreachable');
    expect(chunk.tMs).toBe(1.5);
    expect(toHex(chunk.bytes)).toBe(toHex(bytes));
  });

  it('rejects a continuation with nothing to continue', () => {
    expect(() => parseCapture(`${CAPTURE_MAGIC} 1\n1.0 . aa bb\n`)).toThrow(/no chunk to continue/);
  });
});

describe('errors', () => {
  it('names the offending line', () => {
    try {
      parseCapture(`${CAPTURE_MAGIC} 1\n1.0 < aa\nnonsense\n`);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(CaptureFormatError);
      expect((err as CaptureFormatError).line).toBe(3);
      expect((err as Error).message).toMatch(/line 3/);
    }
  });

  it('rejects a non-hex byte', () => {
    expect(() => parseCapture(`${CAPTURE_MAGIC} 1\n1.0 < zz\n`)).toThrow(/hex byte/);
  });

  it('rejects an unparseable timestamp', () => {
    expect(() => parseCapture(`${CAPTURE_MAGIC} 1\nlater < aa\n`)).toThrow(/not a timestamp/);
  });

  it('refuses a file with no magic line', () => {
    expect(() => parseCapture('1.0 < aa\n')).toThrow(/not a capture file/);
  });

  it('refuses a capture written by a newer format version', () => {
    expect(() => parseCapture(`${CAPTURE_MAGIC} 99\n`)).toThrow(/newer than this build/);
  });
});

describe('round trip', () => {
  const events: CaptureEvent[] = [
    { kind: 'rx', tMs: 0, bytes: hex('00 55 20 1a 0b 0b 00 00 01 04 20 5f') },
    { kind: 'rx', tMs: 0.5, bytes: hex('00') },
    { kind: 'tx', tMs: 1.25, bytes: hex('03 06 f2'), note: 'annotated' },
    { kind: 'event', tMs: 2, text: 'silence 1.1s' },
    { kind: 'rx', tMs: 3, bytes: Uint8Array.from({ length: 33 }, (_, i) => i) },
  ];

  it('survives format then parse unchanged', () => {
    const text = formatCapture({ port: '/dev/serial0', baud: 9600 }, events);
    const parsed = parseCapture(text);
    expect(parsed.events).toEqual(events);
  });

  it('is stable across a second round trip', () => {
    const once = formatCapture({ port: '/dev/serial0' }, events);
    const twice = formatCapture({ port: '/dev/serial0' }, parseCapture(once).events);
    expect(twice).toBe(once);
  });

  it('survives arbitrary random chunkings', () => {
    // A deterministic sweep: the format must not mangle any byte value or
    // chunk length, including chunk lengths that straddle the line wrap.
    let state = 12345;
    const next = (n: number) => {
      state = (state * 1103515245 + 12345) & 0x7fffffff;
      return state % n;
    };
    for (let trial = 0; trial < 100; trial += 1) {
      const generated: CaptureEvent[] = [];
      for (let i = 0; i < 20; i += 1) {
        const len = 1 + next(40);
        generated.push({
          kind: next(2) === 0 ? 'rx' : 'tx',
          tMs: Math.round(next(100000)) / 1000,
          bytes: Uint8Array.from({ length: len }, () => next(256)),
        });
      }
      const text = formatCapture({}, generated);
      expect(parseCapture(text).events, `trial ${trial}`).toEqual(generated);
    }
  });

  it('drops an empty chunk rather than writing a bare line', () => {
    expect(formatChunk('rx', 1, new Uint8Array(0))).toEqual([]);
  });

  it('collapses newlines in header values and notes so they cannot forge lines', () => {
    const text = formatCapture({ note: 'first\n# port: /dev/evil' }, [
      { kind: 'event', tMs: 0, text: 'a\nb' },
    ]);
    const parsed = parseCapture(text);
    expect(parsed.header.fields.port).toBeUndefined();
    expect(parsed.events[0]).toMatchObject({ text: 'a b' });
  });
});

describe('event lines with a semicolon', () => {
  it('keeps the whole text of a note through a round trip', () => {
    // Data lines may carry a `;` annotation; an event line's text is free-form
    // and must not be cut at one. formatCapture never writes a `;` itself, but
    // a note from a tool or a hand edit may.
    const events: CaptureEvent[] = [
      { kind: 'rx', tMs: 1, bytes: hex('00 55 d8') },
      { kind: 'event', tMs: 2, text: 'silence 1.1s; port busy' },
      { kind: 'rx', tMs: 3, bytes: hex('00 55 d8'), note: 'with; annotation' },
    ];
    const text = formatCapture({}, events);
    const back = parseCapture(text).events;
    expect(back[1]).toMatchObject({ kind: 'event', text: 'silence 1.1s; port busy' });
    expect(back[2]).toMatchObject({ kind: 'rx', tMs: 3 });
    expect(toHex((back[2] as { bytes: Uint8Array }).bytes)).toBe('00 55 d8');
  });
});
