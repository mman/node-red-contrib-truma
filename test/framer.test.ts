import { describe, expect, it } from 'vitest';
import { checksumFor } from '../src/lin/checksum.js';
import { LinFramer, MAX_BREAK_BYTES, type LinEvent, type LinFrame } from '../src/lin/framer.js';
import { LIN_ID, rawPid } from '../src/lin/pid.js';
import { chunks, hex, randomChunks, toHex } from './helpers.js';

/** Build the bytes a complete frame occupies on the wire, break included. */
function frame(
  id: number,
  data: Uint8Array | number[],
  opts: { breakBytes?: number; checksum?: number } = {},
): number[] {
  const pid = rawPid(id);
  const bytes = Array.from(data);
  const cs = opts.checksum ?? checksumFor(id, pid, bytes);
  const brk = new Array(opts.breakBytes ?? 1).fill(0x00);
  return [...brk, 0x55, pid, ...bytes, cs];
}

/** Just the header, as the master sends it when nobody answers. */
function header(id: number, opts: { breakBytes?: number } = {}): number[] {
  return [...new Array(opts.breakBytes ?? 1).fill(0x00), 0x55, rawPid(id)];
}

const DISPLAY_DATA = hex('1a 0b 0b 00 00 01 04 20');
/** A transport-layer frame: first data byte is a node address, never 0x00. */
const TP_DATA = hex('7f 06 b2 00 17 46 00 1f');

function feed(bytes: number[] | Uint8Array, chunkSize?: number): LinEvent[] {
  const framer = new LinFramer();
  const all = Uint8Array.from(bytes);
  const parts = chunkSize ? chunks(all, chunkSize) : [all];
  const events: LinEvent[] = [];
  parts.forEach((part, i) => events.push(...framer.push(part, i)));
  return events;
}

function frames(events: LinEvent[]): LinFrame[] {
  return events.filter((e): e is LinFrame => e.kind === 'frame');
}

/**
 * Frames and headers with the timing stripped. Discarded-byte events are left
 * out deliberately: how unusable bytes group into events depends on where the
 * chunk boundaries fell, so the invariant worth asserting is that the *frames*
 * are identical and the total number of discarded bytes agrees - which the
 * tests below check separately.
 */
function significant(events: LinEvent[]): unknown[] {
  return withoutTiming(events.filter((e) => e.kind !== 'discarded'));
}

/** Events with the timing stripped, so differently chunked feeds compare equal. */
function withoutTiming(events: LinEvent[]): unknown[] {
  return events.map((e) => {
    switch (e.kind) {
      case 'frame':
        return {
          kind: e.kind,
          id: e.id,
          data: toHex(e.data),
          checksum: e.checksum,
          checksumOk: e.checksumOk,
          checksumKind: e.checksumKind,
        };
      case 'unanswered-header':
        return { kind: e.kind, id: e.id };
      case 'discarded':
        return { kind: e.kind, bytes: toHex(e.bytes), reason: e.reason };
    }
  });
}

describe('LinFramer', () => {
  it('decodes a single display frame', () => {
    const got = frames(feed(frame(LIN_ID.DISPLAY_0, DISPLAY_DATA)));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({
      id: LIN_ID.DISPLAY_0,
      pidByte: 0x20,
      checksumOk: true,
      checksumKind: 'enhanced',
    });
    expect(toHex(got[0]!.data)).toBe('1a 0b 0b 00 00 01 04 20');
  });

  it('uses the classic checksum for diagnostic frames and the enhanced one otherwise', () => {
    const got = frames(
      feed([
        ...frame(LIN_ID.TP_MASTER_TO_SLAVE, TP_DATA),
        ...frame(LIN_ID.DISPLAY_1, DISPLAY_DATA),
      ]),
    );
    expect(got.map((f) => [f.id, f.checksumKind, f.checksumOk])).toEqual([
      [LIN_ID.TP_MASTER_TO_SLAVE, 'classic', true],
      [LIN_ID.DISPLAY_1, 'enhanced', true],
    ]);
    // The real logged checksum for this frame, to pin the classic path down.
    expect(got[0]!.checksum).toBe(0x4b);
  });

  describe('chunk independence', () => {
    const stream = [
      ...frame(LIN_ID.DISPLAY_0, DISPLAY_DATA),
      ...frame(LIN_ID.DISPLAY_1, DISPLAY_DATA),
      ...header(LIN_ID.TP_SLAVE_TO_MASTER),
      ...frame(LIN_ID.TP_MASTER_TO_SLAVE, TP_DATA),
      ...frame(LIN_ID.DATA_PENDING, hex('fe 00 00 00 00 00 00 00')),
      ...frame(LIN_ID.DISPLAY_2, DISPLAY_DATA),
    ];

    it('produces the same events byte-at-a-time as in one chunk', () => {
      expect(significant(feed(stream, 1))).toEqual(significant(feed(stream)));
    });

    it('produces the same events for every fixed chunk size', () => {
      const reference = significant(feed(stream));
      for (let size = 1; size <= stream.length + 2; size += 1) {
        expect(significant(feed(stream, size)), `chunk size ${size}`).toEqual(reference);
      }
    });

    it('produces the same events for randomly sized chunks', () => {
      const reference = significant(feed(stream));
      const all = Uint8Array.from(stream);
      for (let seed = 1; seed <= 200; seed += 1) {
        const framer = new LinFramer();
        const events: LinEvent[] = [];
        randomChunks(all, seed).forEach((part, i) => events.push(...framer.push(part, i)));
        expect(significant(events), `seed ${seed}`).toEqual(reference);
      }
    });

    it('discards nothing at any chunk size, since the stream is well formed', () => {
      const all = Uint8Array.from(stream);
      for (let size = 1; size <= stream.length + 2; size += 1) {
        const framer = new LinFramer();
        chunks(all, size).forEach((part, i) => framer.push(part, i));
        expect(framer.stats.bytesDiscarded, `chunk size ${size}`).toBe(0);
      }
      for (let seed = 1; seed <= 200; seed += 1) {
        const framer = new LinFramer();
        randomChunks(all, seed).forEach((part, i) => framer.push(part, i));
        expect(framer.stats.bytesDiscarded, `seed ${seed}`).toBe(0);
      }
    });

    it('discards the same bytes from a noisy stream at any chunk size', () => {
      // Three kinds of junk, each of which once made the accounting depend on
      // where the chunk boundary fell: plain noise; a run of zeros longer than
      // any break, which must count as junk rather than be excused as one; and
      // zeros right before a coincidental 0x55 that then fails parity - the
      // zeros look like a break if the PID has not arrived yet, and like junk
      // if it has, and the two paths have to agree.
      const noisy = [
        0xaa,
        0xbb,
        ...new Array(MAX_BREAK_BYTES + 2).fill(0x00),
        ...stream,
        0xcc,
        0x00,
        0x00,
        0x55,
        0x01,
        0xdd,
        ...stream,
      ];
      const all = Uint8Array.from(noisy);
      // Which bytes were discarded, and why. One discard event per push is
      // inherent when bytes trickle in, so the events are not compared as a
      // list; the bytes they cover, per reason, must be identical.
      const discards = (events: LinEvent[]) => {
        const byReason: Record<string, number[]> = {};
        for (const e of events) {
          if (e.kind !== 'discarded') continue;
          (byReason[e.reason] ??= []).push(...e.bytes);
        }
        return Object.fromEntries(
          Object.entries(byReason).map(([reason, bytes]) => [
            reason,
            toHex(Uint8Array.from(bytes)),
          ]),
        );
      };
      const framer0 = new LinFramer();
      const reference = discards(framer0.push(all, 0));
      expect(Object.keys(reference).sort()).toEqual(['parity', 'unsynced']);
      expect(framer0.stats.bytesDiscarded).toBeGreaterThan(0);
      // The long zero run is junk and must be in the count.
      expect(framer0.stats.bytesDiscarded).toBeGreaterThanOrEqual(MAX_BREAK_BYTES + 2);
      for (let size = 1; size <= noisy.length + 2; size += 1) {
        const framer = new LinFramer();
        const events: LinEvent[] = [];
        chunks(all, size).forEach((part, i) => events.push(...framer.push(part, i)));
        expect(framer.stats.bytesDiscarded, `chunk size ${size}`).toBe(
          framer0.stats.bytesDiscarded,
        );
        expect(discards(events), `chunk size ${size}`).toEqual(reference);
        expect(significant(feed(noisy, size)), `chunk size ${size}`).toEqual(
          significant(feed(noisy)),
        );
      }
    });
  });

  describe('resync', () => {
    it('skips a coincidental 0x55 whose parity does not check out', () => {
      // 0x55 followed by 0x00 is not a valid protected identifier, so the
      // framer must drop just that byte and find the frame behind it.
      const events = feed([0x55, 0x00, ...frame(LIN_ID.DISPLAY_0, DISPLAY_DATA)]);
      expect(frames(events)).toHaveLength(1);
      expect(frames(events)[0]!.id).toBe(LIN_ID.DISPLAY_0);
    });

    it('recovers the frame after a burst of leading noise', () => {
      const noise = [0x12, 0x34, 0x55, 0x01, 0xab];
      const events = feed([...noise, ...frame(LIN_ID.DISPLAY_0, DISPLAY_DATA)]);
      expect(frames(events)).toHaveLength(1);
      const discarded = events.filter((e) => e.kind === 'discarded');
      expect(discarded.length).toBeGreaterThan(0);
    });

    it('discards a buffer with no sync byte at all and counts the bytes', () => {
      const framer = new LinFramer();
      const junk = Uint8Array.from([0x12, 0x34, 0x56, 0x78]);
      const events = framer.push(junk, 0);
      expect(events).toEqual([{ kind: 'discarded', bytes: junk, reason: 'unsynced', tMs: 0 }]);
      expect(framer.stats.bytesDiscarded).toBe(4);
      expect(framer.pending).toBe(0);
    });

    it('keeps a trailing sync byte while waiting for its PID', () => {
      const framer = new LinFramer();
      expect(framer.push(Uint8Array.from([0x00, 0x55]), 0)).toEqual([]);
      expect(framer.pending).toBe(1); // the break byte is dropped, the sync kept
      const rest = Uint8Array.from(frame(LIN_ID.DISPLAY_0, DISPLAY_DATA).slice(2));
      expect(frames(framer.push(rest, 1))).toHaveLength(1);
    });

    it('syncs on parity alone when the break left no byte behind', () => {
      // The break does not always collapse into a 0x00; a frame must still be
      // recognised from sync plus a parity-valid identifier.
      const framer = new LinFramer();
      const events = framer.push(
        Uint8Array.from([0xab, ...frame(LIN_ID.DISPLAY_0, DISPLAY_DATA).slice(1)]),
        0,
      );
      expect(frames(events)).toHaveLength(1);
    });

    it('recognises an unanswered header even with no break byte after it', () => {
      // Regression: requiring a 0x00 here meant a zero-length break swallowed
      // the whole next frame as this header's data field.
      const events = feed([
        ...header(LIN_ID.DISPLAY_0, { breakBytes: 0 }),
        ...frame(LIN_ID.DISPLAY_1, DISPLAY_DATA, { breakBytes: 0 }),
      ]);
      expect(withoutTiming(events)).toEqual([
        { kind: 'unanswered-header', id: LIN_ID.DISPLAY_0 },
        {
          kind: 'frame',
          id: LIN_ID.DISPLAY_1,
          data: toHex(DISPLAY_DATA),
          checksum: expect.any(Number),
          checksumOk: true,
          checksumKind: 'enhanced',
        },
      ]);
    });
  });

  describe('break length', () => {
    for (const breakBytes of [0, 1, 2, MAX_BREAK_BYTES]) {
      it(`decodes a frame preceded by ${breakBytes} break byte(s)`, () => {
        const events = feed(frame(LIN_ID.DISPLAY_0, DISPLAY_DATA, { breakBytes }));
        expect(frames(events)).toHaveLength(1);
      });
    }

    it('does not count the break against the discarded-byte statistics', () => {
      const framer = new LinFramer();
      const stream = [
        ...frame(LIN_ID.DISPLAY_0, DISPLAY_DATA, { breakBytes: 2 }),
        ...frame(LIN_ID.DISPLAY_1, DISPLAY_DATA, { breakBytes: MAX_BREAK_BYTES }),
      ];
      framer.push(Uint8Array.from(stream), 0);
      expect(framer.stats.frames).toBe(2);
      expect(framer.stats.bytesDiscarded).toBe(0);
    });

    it('does count a zero run longer than any plausible break', () => {
      const framer = new LinFramer();
      const stream = [
        ...new Array(MAX_BREAK_BYTES + 3).fill(0x00),
        ...frame(LIN_ID.DISPLAY_0, DISPLAY_DATA, { breakBytes: 0 }),
      ];
      framer.push(Uint8Array.from(stream), 0);
      expect(framer.stats.frames).toBe(1);
      expect(framer.stats.bytesDiscarded).toBeGreaterThan(0);
    });
  });

  describe('unanswered headers', () => {
    it('drops an unanswered 0x3D header and still decodes the next frame', () => {
      const events = feed([
        ...header(LIN_ID.TP_SLAVE_TO_MASTER),
        ...frame(LIN_ID.DISPLAY_0, DISPLAY_DATA),
      ]);
      expect(withoutTiming(events)).toEqual([
        { kind: 'unanswered-header', id: LIN_ID.TP_SLAVE_TO_MASTER },
        {
          kind: 'frame',
          id: LIN_ID.DISPLAY_0,
          data: toHex(DISPLAY_DATA),
          checksum: expect.any(Number),
          checksumOk: true,
          checksumKind: 'enhanced',
        },
      ]);
    });

    it('does the same for 0x18 and 0x3C', () => {
      for (const id of [LIN_ID.DATA_PENDING, LIN_ID.TP_MASTER_TO_SLAVE]) {
        const events = feed([...header(id), ...frame(LIN_ID.DISPLAY_1, DISPLAY_DATA)]);
        expect(events[0]).toMatchObject({ kind: 'unanswered-header', id });
        expect(frames(events)).toHaveLength(1);
      }
    });

    it('drops an unanswered DISPLAY header and still decodes the next frame', () => {
      // The case that matters most: the LIN-logger sample in inetbox.py's
      // README records bare headers for 0x21 and 0x22, so these go unanswered
      // in practice. Treating them as if they must carry data would make the
      // next frame's bytes look like this one's payload, and the error would
      // then cascade through everything that followed.
      const events = feed([...header(LIN_ID.DISPLAY_1), ...frame(LIN_ID.DISPLAY_0, DISPLAY_DATA)]);
      expect(withoutTiming(events)).toEqual([
        { kind: 'unanswered-header', id: LIN_ID.DISPLAY_1 },
        {
          kind: 'frame',
          id: LIN_ID.DISPLAY_0,
          data: toHex(DISPLAY_DATA),
          checksum: expect.any(Number),
          checksumOk: true,
          checksumKind: 'enhanced',
        },
      ]);
    });

    it('does not mistake an all-zero display payload for an unanswered header', () => {
      // A heater that is switched off reports zeros. Only a following sync byte
      // may resolve a display header, never a long zero run on its own, or this
      // frame would be thrown away.
      const zeros = new Uint8Array(8);
      const got = frames(feed(frame(LIN_ID.DISPLAY_0, zeros)));
      expect(got).toHaveLength(1);
      expect(toHex(got[0]!.data)).toBe('00 00 00 00 00 00 00 00');
      expect(got[0]!.checksumOk).toBe(true);
    });

    it('still resolves a diagnostic header on a long zero run alone', () => {
      // 0x3D's data field starts with a node address, and 0x00 is not a legal
      // one, so a run of zeros cannot be data and needs no confirmation.
      const framer = new LinFramer();
      const events = framer.push(
        Uint8Array.from([
          ...header(LIN_ID.TP_SLAVE_TO_MASTER),
          ...new Array(MAX_BREAK_BYTES).fill(0),
        ]),
        0,
      );
      expect(events).toMatchObject([{ kind: 'unanswered-header', id: LIN_ID.TP_SLAVE_TO_MASTER }]);
    });

    it('waits rather than guessing while the probe bytes are still in flight', () => {
      const framer = new LinFramer();
      // Header plus a single break byte: this could still be a data field that
      // happens to start with 0x00, so nothing may be emitted yet.
      expect(framer.push(Uint8Array.from([...header(LIN_ID.TP_SLAVE_TO_MASTER), 0x00]), 0)).toEqual(
        [],
      );
      expect(framer.pending).toBe(3);
      // The next sync byte resolves it.
      const events = framer.push(Uint8Array.from([0x55]), 1);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: 'unanswered-header' });
    });

    it('resolves on a long zero run even without seeing the next sync byte', () => {
      const framer = new LinFramer();
      const events = framer.push(
        Uint8Array.from([
          ...header(LIN_ID.TP_SLAVE_TO_MASTER),
          ...new Array(MAX_BREAK_BYTES).fill(0),
        ]),
        0,
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: 'unanswered-header' });
    });

    it('fully decodes an ANSWERED 0x3D - the case inetbox.py cannot observe', () => {
      // inetbox.py consumes only sync+PID for 0x18 and 0x3D and returns, so it
      // never decodes a reply. Sniffing a real iNet box depends on this.
      const reply = hex('03 06 f2 17 46 00 1f 00');
      const got = frames(feed(frame(LIN_ID.TP_SLAVE_TO_MASTER, reply)));
      expect(got).toHaveLength(1);
      expect(got[0]).toMatchObject({ id: LIN_ID.TP_SLAVE_TO_MASTER, checksumOk: true });
      expect(toHex(got[0]!.data)).toBe('03 06 f2 17 46 00 1f 00');
    });

    it('fully decodes an answered 0x18 flag frame', () => {
      const got = frames(feed(frame(LIN_ID.DATA_PENDING, hex('ff 00 00 00 00 00 00 00'))));
      expect(got).toHaveLength(1);
      expect(got[0]!.data[0]).toBe(0xff);
    });
  });

  describe('flushIdle', () => {
    it('settles a trailing unanswered header once the bus goes quiet', () => {
      const framer = new LinFramer();
      expect(framer.push(Uint8Array.from(header(LIN_ID.TP_SLAVE_TO_MASTER)), 0)).toEqual([]);
      const events = framer.flushIdle(5000);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        kind: 'unanswered-header',
        id: LIN_ID.TP_SLAVE_TO_MASTER,
        tMs: 5000,
      });
      expect(framer.pending).toBe(0);
    });

    it('leaves a partial data field alone', () => {
      const framer = new LinFramer();
      const partial = frame(LIN_ID.TP_SLAVE_TO_MASTER, TP_DATA).slice(0, 5);
      framer.push(Uint8Array.from(partial), 0);
      expect(framer.flushIdle(5000)).toEqual([]);
      expect(framer.pending).toBeGreaterThan(0);
    });

    it('settles a display header too, since those can also go unanswered', () => {
      const framer = new LinFramer();
      framer.push(Uint8Array.from(header(LIN_ID.DISPLAY_0)), 0);
      expect(framer.flushIdle(5000)).toMatchObject([
        { kind: 'unanswered-header', id: LIN_ID.DISPLAY_0 },
      ]);
    });

    it('does nothing on an empty buffer', () => {
      expect(new LinFramer().flushIdle(1)).toEqual([]);
    });
  });

  describe('checksum errors', () => {
    it('reports a bad checksum but keeps its place in the stream', () => {
      const framer = new LinFramer();
      const stream = [
        ...frame(LIN_ID.DISPLAY_0, DISPLAY_DATA, { checksum: 0x00 }),
        ...frame(LIN_ID.DISPLAY_1, DISPLAY_DATA),
      ];
      const got = frames(framer.push(Uint8Array.from(stream), 0));
      expect(got.map((f) => [f.id, f.checksumOk])).toEqual([
        [LIN_ID.DISPLAY_0, false],
        [LIN_ID.DISPLAY_1, true],
      ]);
      expect(framer.stats.checksumBad).toBe(1);
      expect(framer.stats.checksumOk).toBe(1);
    });

    it('does not flag a normal frame as a Python-checksum divergence', () => {
      const framer = new LinFramer();
      framer.push(Uint8Array.from(frame(LIN_ID.DISPLAY_0, DISPLAY_DATA)), 0);
      expect(framer.stats.checksumPythonOnly).toBe(0);
    });
  });

  describe('timing', () => {
    it('carries the header, first-data and last-byte arrival times', () => {
      const framer = new LinFramer();
      const bytes = frame(LIN_ID.TP_SLAVE_TO_MASTER, TP_DATA);
      // Deliver the header, then the data field 3 ms later: that gap is the
      // slave's response latency, which is the measurement we need.
      framer.push(Uint8Array.from(bytes.slice(0, 3)), 100);
      const got = frames(framer.push(Uint8Array.from(bytes.slice(3)), 103));
      expect(got[0]).toMatchObject({ headerTMs: 100, dataStartTMs: 103, tMs: 103 });
    });
  });

  describe('reset', () => {
    it('drops buffered bytes without counting them as discarded', () => {
      const framer = new LinFramer();
      framer.push(Uint8Array.from([0x00, 0x55]), 0);
      framer.reset();
      expect(framer.pending).toBe(0);
      expect(
        frames(framer.push(Uint8Array.from(frame(LIN_ID.DISPLAY_0, DISPLAY_DATA)), 1)),
      ).toHaveLength(1);
    });
  });

  it('tracks bytes in', () => {
    const framer = new LinFramer();
    const stream = frame(LIN_ID.DISPLAY_0, DISPLAY_DATA);
    framer.push(Uint8Array.from(stream), 0);
    expect(framer.stats.bytesIn).toBe(stream.length);
  });
});

describe('onHeader', () => {
  /** Feed a stream and collect what the hook reported, alongside the events. */
  function hooked(bytes: number[], chunkSize?: number) {
    const framer = new LinFramer();
    const headers: { id: number; pidByte: number; tMs: number }[] = [];
    framer.onHeader = (h) => headers.push(h);
    const all = Uint8Array.from(bytes);
    const parts = chunkSize ? chunks(all, chunkSize) : [all];
    const events: LinEvent[] = [];
    parts.forEach((part, i) => events.push(...framer.push(part, i)));
    return { framer, headers, events };
  }

  const stream = [
    ...frame(LIN_ID.DISPLAY_0, DISPLAY_DATA),
    ...header(LIN_ID.TP_SLAVE_TO_MASTER),
    ...frame(LIN_ID.TP_MASTER_TO_SLAVE, TP_DATA),
    ...header(LIN_ID.DATA_PENDING),
    ...frame(LIN_ID.DISPLAY_2, DISPLAY_DATA),
  ];
  const expectedIds = [
    LIN_ID.DISPLAY_0,
    LIN_ID.TP_SLAVE_TO_MASTER,
    LIN_ID.TP_MASTER_TO_SLAVE,
    LIN_ID.DATA_PENDING,
    LIN_ID.DISPLAY_2,
  ];

  it('reports every header once, answered or not, in order', () => {
    const { headers } = hooked(stream);
    expect(headers.map((h) => h.id)).toEqual(expectedIds);
    expect(headers.map((h) => h.pidByte)).toEqual(expectedIds.map((id) => rawPid(id)));
  });

  it('reports a header the moment its PID arrives, before any data', () => {
    // The whole point: a slave has to answer before the data field exists.
    const framer = new LinFramer();
    const seen: number[] = [];
    framer.onHeader = (h) => seen.push(h.id);
    framer.push(hex('00 55'), 0);
    expect(seen).toEqual([]);
    framer.push(Uint8Array.from([rawPid(LIN_ID.DATA_PENDING)]), 1);
    expect(seen).toEqual([LIN_ID.DATA_PENDING]);
    // The header is still waiting for its data; pushing more of the frame
    // must not report it again.
    framer.push(hex('fe ff ff'), 2);
    framer.push(hex('ff ff ff ff ff'), 3);
    expect(seen).toEqual([LIN_ID.DATA_PENDING]);
  });

  it('stamps the header with the PID byte’s arrival time', () => {
    const framer = new LinFramer();
    const times: number[] = [];
    framer.onHeader = (h) => times.push(h.tMs);
    framer.push(hex('00 55'), 100);
    framer.push(Uint8Array.from([rawPid(LIN_ID.DISPLAY_0)]), 200);
    expect(times).toEqual([200]);
  });

  it('does not report a coincidental 0x55 whose PID fails parity', () => {
    const noisy = [0x55, 0x01, ...frame(LIN_ID.DISPLAY_0, DISPLAY_DATA)];
    const { headers } = hooked(noisy);
    expect(headers.map((h) => h.id)).toEqual([LIN_ID.DISPLAY_0]);
  });

  it('reports the same headers however the bytes are chunked', () => {
    const reference = hooked(stream).headers.map((h) => [h.id, h.pidByte]);
    for (let size = 1; size <= stream.length + 2; size += 1) {
      expect(
        hooked(stream, size).headers.map((h) => [h.id, h.pidByte]),
        `size ${size}`,
      ).toEqual(reference);
    }
    const all = Uint8Array.from(stream);
    for (let seed = 1; seed <= 200; seed += 1) {
      const framer = new LinFramer();
      const ids: number[] = [];
      framer.onHeader = (h) => ids.push(h.id);
      randomChunks(all, seed).forEach((part, i) => framer.push(part, i));
      expect(ids, `seed ${seed}`).toEqual(expectedIds);
    }
  });

  it('does not change what push() returns', () => {
    const plain = feed(stream);
    const { events } = hooked(stream);
    expect(withoutTiming(events)).toEqual(withoutTiming(plain));
  });

  it('reports a header that flushIdle() later settles as unanswered, once', () => {
    const framer = new LinFramer();
    const ids: number[] = [];
    framer.onHeader = (h) => ids.push(h.id);
    framer.push(Uint8Array.from(header(LIN_ID.TP_SLAVE_TO_MASTER)), 0);
    const settled = framer.flushIdle(200);
    expect(settled.map((e) => e.kind)).toEqual(['unanswered-header']);
    expect(ids).toEqual([LIN_ID.TP_SLAVE_TO_MASTER]);
  });

  it('still reports a new header after reset()', () => {
    const framer = new LinFramer();
    const ids: number[] = [];
    framer.onHeader = (h) => ids.push(h.id);
    framer.push(Uint8Array.from(header(LIN_ID.DISPLAY_0)), 0);
    framer.reset();
    framer.push(Uint8Array.from(header(LIN_ID.DISPLAY_1)), 1);
    expect(ids).toEqual([LIN_ID.DISPLAY_0, LIN_ID.DISPLAY_1]);
  });
});
