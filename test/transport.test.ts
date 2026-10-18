import { describe, expect, it } from 'vitest';
import {
  NAD_BROADCAST,
  RSID_NEGATIVE,
  TpReassembler,
  parseTpFrame,
  segment,
  serviceName,
} from '../src/lin/transport.js';
import { hex, toHex } from './helpers.js';

describe('parseTpFrame', () => {
  it('reads a logged "Read by Identifier" request as a single frame', () => {
    // 7f 06 b2 00 17 46 00 1f, verbatim from the inetbox.py README log:
    // broadcast, single frame of 6 bytes, SID 0xB2, then the slave identifier.
    const got = parseTpFrame(hex('7f 06 b2 00 17 46 00 1f'));
    expect(got).toMatchObject({
      nad: NAD_BROADCAST,
      type: 'single',
      sid: 0xb2,
      length: 6,
    });
    expect(toHex(got.payload)).toBe('00 17 46 00 1f');
  });

  it('reads a logged diagnostic frame addressed to a single slave', () => {
    const got = parseTpFrame(hex('01 06 b8 40 03 00 00 ff'));
    expect(got).toMatchObject({ nad: 0x01, type: 'single', sid: 0xb8, length: 6 });
    expect(toHex(got.payload)).toBe('40 03 00 00 ff');
  });

  it('reads the first frame of a Truma status upload', () => {
    // The first frame inetbox.py sends for a data upload. PCI 0x10 plus the
    // length byte 0x29 means 41 bytes in total, SID 0xFA is the positive
    // response to 0xBA, and four payload bytes follow.
    const got = parseTpFrame(hex('03 10 29 fa 00 1f 00 1e'));
    expect(got).toMatchObject({ nad: 0x03, type: 'first', sid: 0xfa, length: 0x29 });
    expect(toHex(got.payload)).toBe('00 1f 00 1e');
  });

  it('reads a consecutive frame and its sequence number', () => {
    const got = parseTpFrame(hex('03 23 01 02 03 04 05 06'));
    expect(got).toMatchObject({ nad: 0x03, type: 'consecutive', sequenceNumber: 3 });
    expect(toHex(got.payload)).toBe('01 02 03 04 05 06');
    expect(got.sid).toBeUndefined();
  });

  it('takes the twelve-bit length from both the PCI and the length byte', () => {
    expect(parseTpFrame(hex('03 12 34 fa 00 00 00 00')).length).toBe(0x234);
  });

  it('flags a reserved PCI rather than guessing', () => {
    expect(parseTpFrame(hex('03 30 00 00 00 00 00 00')).type).toBe('reserved');
  });

  it('rejects a frame too short to hold a header', () => {
    expect(() => parseTpFrame(hex('03'))).toThrow(/too short/);
  });
});

describe('serviceName', () => {
  it('names the LIN services', () => {
    expect(serviceName(0xb2)).toBe('Read by Identifier');
    expect(serviceName(0xb0)).toBe('Assign NAD');
  });

  it('names Truma services and the responses to them', () => {
    expect(serviceName(0xba)).toBe('Request Data Upload (Truma)');
    expect(serviceName(0xfa)).toBe('Response to Request Data Upload (Truma)');
    expect(serviceName(0xf2)).toBe('Response to Read by Identifier');
  });

  it('names a negative response and falls back for the unknown', () => {
    expect(serviceName(RSID_NEGATIVE)).toBe('Negative response');
    expect(serviceName(0x12)).toBe('unknown (0x12)');
  });
});

describe('TpReassembler', () => {
  it('passes a single frame straight through', () => {
    const got = new TpReassembler().push(hex('7f 06 b2 00 17 46 00 1f'));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ kind: 'message', nad: 0x7f, sid: 0xb2, segmented: false });
  });

  it('reassembles a 38-byte Truma status buffer from a first frame plus six more', () => {
    // Exactly the segmentation inetbox.py produces for a data upload: two
    // identifier bytes then the 38-byte status buffer, carried as 4 bytes in
    // the first frame and 6 in each of six consecutive frames.
    const identifier = [0x00, 0x1f];
    const buffer = Array.from({ length: 38 }, (_, i) => i + 1);
    const message = [...identifier, ...buffer];

    const r = new TpReassembler();
    const results = [...r.push(Uint8Array.from([0x03, 0x10, 0x29, 0xfa, ...message.slice(0, 4)]))];
    expect(results).toEqual([]);
    expect(r.inProgress).toBe(true);

    for (let i = 0; i < 6; i += 1) {
      const slice = message.slice(4 + i * 6, 10 + i * 6);
      results.push(...r.push(Uint8Array.from([0x03, 0x21 + i, ...slice])));
    }

    expect(results).toHaveLength(1);
    const msg = results[0]!;
    expect(msg).toMatchObject({ kind: 'message', nad: 0x03, sid: 0xfa, segmented: true });
    if (msg.kind !== 'message') throw new Error('unreachable');
    expect(msg.payload).toHaveLength(40);
    expect(Array.from(msg.payload)).toEqual(message);
    expect(r.inProgress).toBe(false);
  });

  it('trims padding beyond the advertised length', () => {
    const r = new TpReassembler();
    // Advertise 9 bytes total: SID plus 8 payload bytes.
    r.push(hex('03 10 09 fa 01 02 03 04'));
    const got = r.push(hex('03 21 05 06 07 08 ff ff'));
    expect(got).toHaveLength(1);
    const msg = got[0]!;
    if (msg.kind !== 'message') throw new Error('unreachable');
    expect(toHex(msg.payload)).toBe('01 02 03 04 05 06 07 08');
  });

  it('reports a consecutive frame with no first frame in progress', () => {
    const got = new TpReassembler().push(hex('03 21 01 02 03 04 05 06'));
    expect(got).toEqual([
      {
        kind: 'problem',
        reason: 'consecutive-without-first',
        detail: expect.stringContaining('no first frame'),
      },
    ]);
  });

  it('reports a sequence gap and abandons the message', () => {
    const r = new TpReassembler();
    r.push(hex('03 10 29 fa 00 1f 00 1e'));
    const got = r.push(hex('03 23 01 02 03 04 05 06'));
    expect(got).toEqual([
      { kind: 'problem', reason: 'sequence-gap', detail: expect.stringContaining('expected') },
    ]);
    expect(r.inProgress).toBe(false);
  });

  it('reports a first frame interrupted by another one', () => {
    const r = new TpReassembler();
    r.push(hex('03 10 29 fa 00 1f 00 1e'));
    const got = r.push(hex('03 10 29 fa 00 1f 00 1e'));
    expect(got).toEqual([
      {
        kind: 'problem',
        reason: 'first-frame-interrupted',
        detail: expect.stringContaining('outstanding'),
      },
    ]);
    expect(r.inProgress).toBe(true);
  });

  it('reports a first frame interrupted by a single frame, then delivers the single frame', () => {
    const r = new TpReassembler();
    r.push(hex('03 10 29 fa 00 1f 00 1e'));
    const got = r.push(hex('7f 06 b2 00 17 46 00 1f'));
    expect(got.map((g) => g.kind)).toEqual(['problem', 'message']);
    expect(r.inProgress).toBe(false);
  });

  it('wraps the sequence number after 15', () => {
    const r = new TpReassembler();
    // 1 + 15*6 = 91 payload bytes needs sequence numbers 1..15 then 1 again.
    const total = 1 + 4 + 16 * 6;
    r.push(Uint8Array.from([0x03, 0x10 | ((total >> 8) & 0x0f), total & 0xff, 0xfa, 0, 0, 0, 0]));
    const results = [];
    for (let i = 0; i < 16; i += 1) {
      const sn = (i % 15) + 1;
      results.push(...r.push(Uint8Array.from([0x03, 0x20 | sn, 0, 0, 0, 0, 0, 0])));
    }
    expect(results.filter((x) => x.kind === 'problem')).toEqual([]);
    expect(results.filter((x) => x.kind === 'message')).toHaveLength(1);
  });
});

describe('segment', () => {
  it('round-trips through the reassembler', () => {
    const payload = Uint8Array.from({ length: 40 }, (_, i) => i + 1);
    const r = new TpReassembler();
    const results = segment(0x03, 0xfa, payload).flatMap((f) => r.push(f));
    expect(results).toHaveLength(1);
    const msg = results[0]!;
    if (msg.kind !== 'message') throw new Error('unreachable');
    expect(msg.sid).toBe(0xfa);
    expect(Array.from(msg.payload)).toEqual(Array.from(payload));
  });

  it('reproduces the first frame inetbox.py sends for a 40-byte upload', () => {
    const payload = Uint8Array.from([0x00, 0x1f, 0x00, 0x1e, ...new Array(36).fill(0)]);
    const out = segment(0x03, 0xfa, payload);
    expect(toHex(out[0]!)).toBe('03 10 29 fa 00 1f 00 1e');
    expect(out).toHaveLength(7);
    expect(out.slice(1).map((f) => f[1])).toEqual([0x21, 0x22, 0x23, 0x24, 0x25, 0x26]);
  });

  it('uses a single frame for a short message', () => {
    const out = segment(0x03, 0xf0, Uint8Array.from([]));
    expect(out).toHaveLength(1);
    expect(toHex(out[0]!)).toBe('03 01 f0 ff ff ff ff ff');
  });

  it('matches the heartbeat response inetbox.py sends', () => {
    const out = segment(0x03, 0xf9, Uint8Array.from([0x00]));
    expect(toHex(out[0]!)).toBe('03 02 f9 00 ff ff ff ff');
  });

  it('matches the read-by-identifier response inetbox.py sends', () => {
    const out = segment(0x03, 0xf2, hex('17 46 00 1f 00'));
    expect(toHex(out[0]!)).toBe('03 06 f2 17 46 00 1f 00');
  });

  it('refuses a message longer than the length field can describe', () => {
    expect(() => segment(0x03, 0xfa, new Uint8Array(0x1000))).toThrow(/too long/);
  });
});

describe('TpReassembler across node addresses', () => {
  it('refuses a consecutive frame from a different node address', () => {
    // Three slaves share 0x3D on the real bus. A continuation addressed to
    // another node cannot belong to the message in progress, and splicing it
    // in would hand one slave's bytes to another's message without complaint.
    const r = new TpReassembler();
    expect(r.push(hex('03 10 0a bb 01 02 03 04'))).toEqual([]);
    const out = r.push(hex('01 21 aa bb cc dd ee ff'));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'problem', reason: 'nad-mismatch' });
    expect(r.inProgress).toBe(false);
    // The right continuation, had it come, would have completed the message.
    const again = new TpReassembler();
    again.push(hex('03 10 0a bb 01 02 03 04'));
    const done = again.push(hex('03 21 05 06 07 08 09 ff'));
    expect(done[0]).toMatchObject({ kind: 'message', nad: 0x03, sid: 0xbb });
  });
});
