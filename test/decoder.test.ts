import { describe, expect, it } from 'vitest';
import { LinFramer } from '../src/lin/framer.js';
import { LIN_ID } from '../src/lin/pid.js';
import {
  SID,
  TrumaDecoder,
  type TrumaEvent,
  type TrumaStatusBufferEvent,
} from '../src/truma/decoder.js';
import { COMMAND_STATUS, COMMAND_TIME, decodeFieldsToObject } from '../src/truma/fields.js';
import { tempFromCode } from '../src/truma/conversions.js';
import { randomChunks } from './helpers.js';
import {
  displayFrames,
  sessionBytes,
  statusBuffer,
  statusPayload,
  transferFrames,
  wireFrame,
} from './session.js';

/** Run a byte stream through the framer and the decoder. */
function decode(bytes: number[], chunkSize?: number): TrumaEvent[] {
  const framer = new LinFramer();
  const decoder = new TrumaDecoder();
  const all = Uint8Array.from(bytes);
  const out: TrumaEvent[] = [];
  if (chunkSize === undefined) {
    out.push(...decoder.push(framer.push(all, 0)));
  } else {
    for (let i = 0; i < all.length; i += chunkSize) {
      out.push(...decoder.push(framer.push(all.slice(i, i + chunkSize), i)));
    }
  }
  return out;
}

function statusBuffers(events: TrumaEvent[]): TrumaStatusBufferEvent[] {
  return events.filter((e): e is TrumaStatusBufferEvent => e.kind === 'status-buffer');
}

describe('TrumaDecoder over a full session', () => {
  const events = decode(sessionBytes());

  it('reports no problems at all', () => {
    expect(events.filter((e) => e.kind === 'problem')).toEqual([]);
  });

  it('sees the initialisation handshake from both ends', () => {
    const services = events.filter((e) => e.kind === 'service');
    expect(services.map((s) => (s.kind === 'service' ? [s.sid, s.direction] : null))).toEqual([
      [SID.READ_BY_IDENTIFIER, 'from-cp-plus'],
      [0xf2, 'from-inetbox'],
      [SID.ASSIGN_NAD, 'from-cp-plus'],
      [0xf0, 'from-inetbox'],
      [SID.HEARTBEAT, 'from-cp-plus'],
      [0xf9, 'from-inetbox'],
      [0xfb, 'from-inetbox'],
      [SID.REQUEST_UPLOAD, 'from-cp-plus'],
    ]);
  });

  it('names the services it recognises', () => {
    const names = events
      .filter((e) => e.kind === 'service')
      .map((e) => (e.kind === 'service' ? e.name : ''));
    expect(names).toContain('Read by Identifier');
    expect(names).toContain('Response to Read by Identifier');
    expect(names).toContain('Heartbeat (Truma)');
  });

  it('decodes all three display frames', () => {
    const display = events.filter((e) => e.kind === 'display');
    expect(display.map((d) => (d.kind === 'display' ? d.id : 0))).toEqual([
      LIN_ID.DISPLAY_0,
      LIN_ID.DISPLAY_1,
      LIN_ID.DISPLAY_2,
    ]);
  });

  it('reads the panel values out of the display frames', () => {
    const display = events.filter((e) => e.kind === 'display');
    const d0 = display[0]!;
    const d1 = display[1]!;
    const d2 = display[2]!;
    if (d0.kind !== 'display' || d1.kind !== 'display' || d2.kind !== 'display') {
      throw new Error('unreachable');
    }
    expect(d0.fields.targetTempRoom).toBe(21.5);
    expect(d0.fields.targetTempWater).toBe(60);
    expect(d1.fields.currentTempRoom).toBe(21);
    expect(d1.fields.currentTempWater).toBe(19);
    expect(d2.fields.voltage).toBe(13.3);
    expect(d2.fields.cpPlusDisplayStatus?.label).toBe('heating on');
  });

  it('reads the data-pending flag', () => {
    const pending = events.find((e) => e.kind === 'data-pending');
    expect(pending).toMatchObject({ flag: 0xfe, updateReady: false });
  });

  it('notices the poll that nobody answered', () => {
    expect(events.filter((e) => e.kind === 'unanswered')).toEqual([
      { kind: 'unanswered', id: LIN_ID.TP_SLAVE_TO_MASTER, tMs: expect.any(Number) },
    ]);
  });

  it('reassembles the status buffer the CP Plus pushes down', () => {
    const buffers = statusBuffers(events);
    const down = buffers.find((b) => b.direction === 'from-cp-plus' && b.buffer.cid === 0x33)!;
    expect(down.sid).toBe(SID.DOWNLOAD);
    expect(down.buffer.checksumOk).toBe(true);
    expect(down.buffer.commandCounter).toBe(0x11);

    const fields = decodeFieldsToObject(COMMAND_STATUS, down.buffer.payload);
    expect(tempFromCode(fields.target_temp_room as number)).toBe(21.5);
    expect(tempFromCode(fields.target_temp_water as number)).toBe(60);
    expect(tempFromCode(fields.current_temp_water as number)).toBe(19);
    expect(tempFromCode(fields.current_temp_room as number)).toBe(21);
    expect(fields.heating_mode).toBe(1);
    expect(fields.el_power_level).toBe(900);
    expect(fields.energy_mix).toBe(0b01);
    expect(fields.operating_status).toBe(5);
  });

  it('reassembles the buffer the iNet box uploads back - the direction inetbox.py never read', () => {
    const up = statusBuffers(events).find((b) => b.direction === 'from-inetbox')!;
    expect(up.sid).toBe(SID.REQUEST_UPLOAD + 0x40);
    expect(up.buffer.cid).toBe(COMMAND_STATUS.cidWrite);
    expect(up.buffer.checksumOk).toBe(true);
    expect(up.buffer.commandCounter).toBe(0x12);
  });

  it('reassembles the clock buffer under its own command id', () => {
    const clock = statusBuffers(events).find((b) => b.buffer.cid === COMMAND_TIME.cid)!;
    const fields = decodeFieldsToObject(COMMAND_TIME, clock.buffer.payload);
    expect(fields).toMatchObject({
      wall_time_hours: 14,
      wall_time_minutes: 5,
      wall_time_seconds: 30,
      clock_source: 2,
    });
  });

  it('counts what it saw', () => {
    const decoder = new TrumaDecoder();
    const framer = new LinFramer();
    decoder.push(framer.push(Uint8Array.from(sessionBytes()), 0));
    expect(decoder.stats).toMatchObject({
      displayFrames: 3,
      statusBuffers: 3,
      statusBufferChecksumBad: 0,
      dataPending: 1,
      problems: 0,
    });
  });
});

describe('TrumaDecoder chunk independence', () => {
  const bytes = sessionBytes();

  /** Compare the decoded stream ignoring timestamps. */
  const shape = (events: TrumaEvent[]) =>
    events.map((e) => {
      const { tMs: _tMs, ...rest } = e as TrumaEvent & { tMs: number };
      return rest;
    });

  it('decodes identically byte-at-a-time', () => {
    expect(shape(decode(bytes, 1))).toEqual(shape(decode(bytes)));
  });

  it('decodes identically for every fixed chunk size', () => {
    const reference = shape(decode(bytes));
    for (const size of [1, 2, 3, 5, 7, 8, 11, 16, 32, 64, 256]) {
      expect(shape(decode(bytes, size)), `chunk size ${size}`).toEqual(reference);
    }
  });

  it('decodes identically for randomly sized chunks', () => {
    const reference = shape(decode(bytes));
    const all = Uint8Array.from(bytes);
    for (let seed = 1; seed <= 100; seed += 1) {
      const framer = new LinFramer();
      const decoder = new TrumaDecoder();
      const out: TrumaEvent[] = [];
      randomChunks(all, seed).forEach((part, i) => out.push(...decoder.push(framer.push(part, i))));
      expect(shape(out), `seed ${seed}`).toEqual(reference);
    }
  });

  it('works with a longer break, as a different UART would produce', () => {
    const reference = shape(decode(sessionBytes({ breakBytes: 1 })));
    for (const breakBytes of [2, 3, 4]) {
      expect(shape(decode(sessionBytes({ breakBytes }))), `break ${breakBytes}`).toEqual(reference);
    }
  });
});

describe('TrumaDecoder error handling', () => {
  it('keeps a corrupt frame out of the transport layer', () => {
    // Damage the checksum of the first frame of a transfer. The reassembler
    // must not see it, so the consecutive frames that follow should report a
    // missing first frame rather than silently assembling a wrong buffer.
    const frames = transferFrames(
      LIN_ID.TP_MASTER_TO_SLAVE,
      SID.DOWNLOAD,
      statusBuffer(COMMAND_STATUS.cid, 1, statusPayload()),
    );
    const damaged = [...frames];
    // Break, sync, PID, eight data bytes, checksum: index 11 is the checksum
    // of the transfer's first frame.
    damaged[11] = (damaged[11]! + 1) & 0xff;
    const events = decode(damaged);
    expect(events.some((e) => e.kind === 'problem' && e.reason === 'checksum')).toBe(true);
    expect(events.some((e) => e.kind === 'problem' && e.reason === 'transport')).toBe(true);
    expect(statusBuffers(events)).toEqual([]);
  });

  it('reports a status buffer whose own checksum is wrong', () => {
    const buffer = statusBuffer(COMMAND_STATUS.cid, 1, statusPayload());
    buffer[13] = (buffer[13]! + 1) & 0xff;
    const events = decode(transferFrames(LIN_ID.TP_MASTER_TO_SLAVE, SID.DOWNLOAD, buffer));
    const got = statusBuffers(events);
    expect(got).toHaveLength(1);
    // Still decoded - the data is probably usable - but flagged, which
    // inetbox.py never did.
    expect(got[0]!.buffer.checksumOk).toBe(false);
  });

  it('reports unframeable noise', () => {
    const events = decode([0x12, 0x34, 0x56, ...displayFrames()]);
    expect(events.some((e) => e.kind === 'problem' && e.reason === 'noise')).toBe(true);
    expect(events.filter((e) => e.kind === 'display')).toHaveLength(3);
  });

  it('marks a message addressed to another slave as not for us', () => {
    const frame = [0x05, 0x06, SID.READ_BY_IDENTIFIER, 0x00, 0x17, 0x46, 0x00, 0x1f];
    const framer = new LinFramer();
    const decoder = new TrumaDecoder();
    const events = decoder.push(
      framer.push(Uint8Array.from(wireFrame(LIN_ID.TP_MASTER_TO_SLAVE, frame)), 0),
    );
    expect(events[0]).toMatchObject({ kind: 'service', nad: 0x05, forUs: false });
    expect(decoder.stats.foreignNad).toBe(1);
  });

  it('recovers and keeps decoding after a damaged frame', () => {
    const good = displayFrames();
    const damaged = [...good];
    damaged[11] = (damaged[11]! + 1) & 0xff;
    const events = decode([...damaged, ...good]);
    // Two of the first three frames survive, plus all three of the repeat.
    expect(events.filter((e) => e.kind === 'display')).toHaveLength(5);
    expect(events.filter((e) => e.kind === 'problem')).toHaveLength(1);
  });
});
