import { describe, expect, it } from 'vitest';
import { importPylog } from '../src/capture/import-pylog.js';
import { importWomolin } from '../src/capture/import-womolin.js';
import { replay } from '../src/replay.js';
import { LIN_ID } from '../src/lin/pid.js';
import { COMMAND_STATUS } from '../src/truma/fields.js';
import { SID } from '../src/truma/decoder.js';
import { toHex } from './helpers.js';
import { sessionBytes } from './session.js';

/**
 * The LIN-logger sample printed verbatim in inetbox.py's README. Real frames
 * from a real bus, complete with the logger's own checksum and checksum-form
 * columns - which is what makes it a conformance test rather than a fixture.
 */
const WOMOLIN_SAMPLE = [
  '00000,025   61                                                        9634    Checksum ',
  '00000,076   E2                                                        9615    Checksum ',
  '00000,126   3C  01  06  B8  40  03  00  00  FF      FC     classic    9615     ',
  '00000,177   7D                                                        9615    Checksum ',
  '00000,228   D8                                                        9615    Checksum ',
  '00000,279   3C  7F  06  B2  00  17  46  00  1F      4B     classic    9615     ',
  '00000,329   7D                                                        9615    Checksum ',
  '',
].join('\n');

describe('importWomolin', () => {
  const result = importWomolin(WOMOLIN_SAMPLE);

  it('reads both full frames and all five bare headers', () => {
    expect(result.frames).toBe(2);
    expect(result.headers).toBe(5);
    expect(result.skipped).toEqual([]);
  });

  it('agrees with the logger on every checksum and checksum form', () => {
    // This is the whole point of --verify: the logger independently computed
    // these, so agreement means our rules match a real decoder's.
    expect(result.disagreements).toEqual([]);
  });

  it('recognises the bare bytes as the protected identifiers they are', () => {
    // 61, E2, 7D and D8 are the PIDs of frames 0x21, 0x22, 0x3D and 0x18. Four
    // valid identifiers out of the six ids this bus uses is not chance, so
    // these lines are headers that went unanswered - including two display
    // frames, which is the evidence that those are published by a slave too.
    const replayed = replay(result.events);
    const unanswered = replayed.linEvents.filter((e) => e.kind === 'unanswered-header');
    expect(unanswered.map((e) => (e.kind === 'unanswered-header' ? e.id : 0))).toEqual([
      LIN_ID.DISPLAY_1,
      LIN_ID.DISPLAY_2,
      LIN_ID.TP_SLAVE_TO_MASTER,
      LIN_ID.DATA_PENDING,
      LIN_ID.TP_SLAVE_TO_MASTER,
    ]);
  });

  it('decodes the read-by-identifier request from the sample', () => {
    const replayed = replay(result.events);
    const service = replayed.trumaEvents.find(
      (e) => e.kind === 'service' && e.sid === SID.READ_BY_IDENTIFIER,
    );
    expect(service).toMatchObject({
      kind: 'service',
      nad: 0x7f,
      name: 'Read by Identifier',
      forUs: true,
    });
  });

  it('turns both full frames into frames with valid checksums', () => {
    const replayed = replay(result.events);
    const frames = replayed.linEvents.filter((e) => e.kind === 'frame');
    expect(frames).toHaveLength(2);
    expect(frames.every((f) => f.kind === 'frame' && f.checksumOk)).toBe(true);
  });

  it('keeps the logger’s timestamps, read as seconds and milliseconds', () => {
    expect(result.events[0]).toMatchObject({ tMs: 25 });
    expect(result.events[2]).toMatchObject({ tMs: 126 });
  });

  it('prepends a break byte, since the log does not record one', () => {
    const first = result.events[0]!;
    if (first.kind === 'event') throw new Error('unreachable');
    expect(toHex(first.bytes)).toBe('00 55 61');
  });

  it('can be told not to synthesise a break', () => {
    const plain = importWomolin(WOMOLIN_SAMPLE, { synthesiseBreak: false });
    const first = plain.events[0]!;
    if (first.kind === 'event') throw new Error('unreachable');
    expect(toHex(first.bytes)).toBe('55 61');
  });

  it('reports a disagreement rather than hiding it', () => {
    const damaged = WOMOLIN_SAMPLE.replace(
      '3C  01  06  B8  40  03  00  00  FF      FC     classic',
      '3C  01  06  B8  40  03  00  00  FF      FD     classic',
    );
    const got = importWomolin(damaged);
    expect(got.disagreements).toHaveLength(1);
    expect(got.disagreements[0]).toMatchObject({
      id: LIN_ID.TP_MASTER_TO_SLAVE,
      loggedChecksum: 0xfd,
      ourChecksum: 0xfc,
      ourKind: 'classic',
      loggedKind: 'classic',
    });
  });

  it('reports a line whose columns are not hex', () => {
    const got = importWomolin('00000,025   zz   9634    Checksum \n');
    expect(got.skipped).toHaveLength(1);
    expect(got.skipped[0]!.reason).toMatch(/not hex/);
  });

  it('ignores a line with no timestamp', () => {
    const got = importWomolin('some header text\n');
    expect(got.ignored).toBe(1);
    expect(got.events).toEqual([]);
  });

  it('accepts alternative column positions', () => {
    // Same two frames with an extra leading column, read via first/last.
    const shifted = '0 00000,126 3C 01 06 B8 40 03 00 00 FF FC classic 9615\n';
    const got = importWomolin(shifted, { first: 2, last: -2 });
    expect(got.frames).toBe(1);
    expect(got.disagreements).toEqual([]);
  });
});

describe('importPylog', () => {
  const LOG = [
    'in < 00 55 20 1a 0b 0b 00 00 01 04 20 5f → processing',
    'in < 55 d8 → checking if answer required',
    'out > fe ff ff ff ff ff ff ff 28',
    'in < 00 55 not a proper sync -wait for sync-',
    'Some other log line entirely',
    '',
  ].join('\n');

  it('reads inbound frames, header-only lines and our own transmissions', () => {
    const got = importPylog(LOG);
    // Four: the display frame, the 0x18 header, our answer to it, and the two
    // bytes from the line where inetbox.py failed to sync - those were on the
    // wire too, so they are kept rather than quietly dropped.
    expect(got.events).toHaveLength(4);
    expect(got.ignored).toBe(1);
  });

  it('merges transmissions into the received stream, as a tap would see them', () => {
    const got = importPylog(LOG);
    // All three events are inbound: the point is to reconstruct what was on
    // the wire, and our own answer was on the wire too.
    expect(got.events.every((e) => e.kind === 'rx')).toBe(true);
    const transmitted = got.events[2]!;
    if (transmitted.kind === 'event') throw new Error('unreachable');
    expect(transmitted.note).toBe('transmitted by inetbox.py');
  });

  it('reconstructs the answered 0x18 frame from the header and the answer', () => {
    // The logged header and the logged answer are separate lines; put back
    // together they form the complete frame that was on the bus. inetbox.py
    // itself could never decode this, because it consumes the header and
    // returns without reading the data field.
    const replayed = replay(importPylog(LOG).events);
    const frames = replayed.linEvents.filter((e) => e.kind === 'frame');
    expect(frames.map((f) => (f.kind === 'frame' ? f.id : 0))).toEqual([
      LIN_ID.DISPLAY_0,
      LIN_ID.DATA_PENDING,
    ]);
    const pending = replayed.trumaEvents.find((e) => e.kind === 'data-pending');
    expect(pending).toMatchObject({ flag: 0xfe, updateReady: false });
  });

  it('prepends a break byte to a frame logged without one', () => {
    const got = importPylog('in < 55 d8\nout > fe ff ff ff ff ff ff ff 28\n');
    const header = got.events[0]!;
    if (header.kind === 'event') throw new Error('unreachable');
    expect(toHex(header.bytes)).toBe('00 55 d8');
    expect(replay(got.events).stats.bytesDiscarded).toBe(0);
  });

  it('reads a timestamped log and keeps the relative timing', () => {
    const got = importPylog(
      [
        '2026-10-16 19:41:02,317 in < 00 55 20 1a 0b 0b 00 00 01 04 20 5f',
        '2026-10-16 19:41:02,417 in < 00 55 61 1a 0b 0b 00 00 01 04 20 c7',
        '',
      ].join('\n'),
    );
    expect(got.events[0]).toMatchObject({ tMs: 0 });
    expect(got.events[1]).toMatchObject({ tMs: 100 });
  });

  it('reads a bare clock timestamp too', () => {
    const got = importPylog('19:41:02,317 in < 00 55 d8\n19:41:03,317 in < 00 55 d8\n');
    expect(got.events[1]).toMatchObject({ tMs: 1000 });
  });

  it('paces an untimestamped log as 9600 baud would', () => {
    const got = importPylog('in < 00 55 d8\nin < 00 55 d8\n');
    // Three bytes at about 1.04 ms each.
    expect(got.events[0]!.tMs).toBeCloseTo(3.125, 2);
    expect(got.events[1]!.tMs).toBeCloseTo(6.25, 2);
  });

  it('round-trips a full session when that session is written as a log', () => {
    // Render a known session as inetbox.py would log it, import it back, and
    // check the settings survive. This is the oracle the plan calls for: same
    // bytes in, same values out.
    const bytes = sessionBytes({ handshake: false });
    const asLog = `in < ${toHex(Uint8Array.from(bytes))}\n`;
    const imported = importPylog(asLog);
    const replayed = replay(imported.events);
    expect(replayed.state.settings.targetTempRoom).toBe(21.5);
    expect(replayed.state.settings.currentTempWater).toBe(19);
    expect(replayed.state.meta.seenCids).toContain(COMMAND_STATUS.cid);
    expect(replayed.state.meta.inetboxPresent).toBe(true);
  });
});

describe('importPylog across midnight', () => {
  it('keeps time running forward when a bare clock stamp wraps', () => {
    // 23:59:59,900 then 00:00:00,100 is 200 ms apart on the wall. Read naively
    // the second stamp is a day earlier than the base, which collapsed every
    // later line onto the byte-paced fallback.
    const got = importPylog(
      [
        '23:59:59,900 in < 00 55 d8',
        '00:00:00,100 in < 00 55 d8',
        '00:00:01,100 in < 00 55 d8',
        '',
      ].join('\n'),
    );
    expect(got.events.map((e) => e.tMs)).toEqual([0, 200, 1200]);
  });
});
