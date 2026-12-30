import { describe, expect, it } from 'vitest';
import { LinFramer, type LinFrame } from '../src/lin/framer.js';
import { LIN_ID } from '../src/lin/pid.js';
import { SID, TrumaDecoder } from '../src/truma/decoder.js';
import { COMMAND_STATUS, COMMAND_TIME, decodeFieldsToObject } from '../src/truma/fields.js';
import { tempToCode } from '../src/truma/conversions.js';
import { TrumaSlave, type CommandNotice, type SlaveNotice } from '../src/truma/slave.js';
import {
  DATA_PENDING_IDLE,
  DATA_PENDING_READY,
  DOWNLOAD_ACK,
  HEARTBEAT_ANSWER,
  IDENTIFIER_PAGE_ANSWERS,
  UPLOAD_FIRST_FRAME,
} from '../src/truma/slave-duties.js';
import { packTempPair } from '../src/truma/display.js';
import {
  displayFrames,
  statusBuffer,
  statusPayload,
  timePayload,
  transferFrames,
  wireFrame,
} from './session.js';
import { toHex } from './helpers.js';

/** A slave fed through the real framer and decoder, so events have the real shape. */
function harness(options: ConstructorParameters<typeof TrumaSlave>[0] = {}) {
  const slave = new TrumaSlave(options);
  const framer = new LinFramer();
  const decoder = new TrumaDecoder();
  const notices: SlaveNotice[] = [];
  /** Feed bytes the CP Plus (or anyone) put on the bus; returns the frames framed. */
  const feed = (bytes: number[], tMs: number): LinFrame[] => {
    const events = framer.push(Uint8Array.from(bytes), tMs);
    notices.push(...slave.onEvents(decoder.push(events), tMs));
    return events.filter((e): e is LinFrame => e.kind === 'frame');
  };
  const poll3d = (tMs: number) => slave.onHeader(LIN_ID.TP_SLAVE_TO_MASTER, tMs);
  const poll18 = (tMs: number) => slave.onHeader(LIN_ID.DATA_PENDING, tMs);
  /** A download from the CP Plus, followed by the 0x3D poll it always makes for the acknowledgement. */
  const download = (cid: number, counter: number, payload: Uint8Array, tMs: number) => {
    feed(
      transferFrames(LIN_ID.TP_MASTER_TO_SLAVE, SID.DOWNLOAD, statusBuffer(cid, counter, payload)),
      tMs,
    );
    const answer = poll3d(tMs + 52);
    expect(answer && toHex(answer.data)).toBe(toHex(Uint8Array.from(DOWNLOAD_ACK)));
  };
  const seed = (tMs: number, overrides: Record<string, number> = {}) =>
    download(COMMAND_STATUS.cid, 0, statusPayload(overrides), tMs);
  const ack = (counter: number, tMs: number) => download(0x0d, counter, new Uint8Array(0), tMs);
  const queue = (id: string, input: Parameters<TrumaSlave['queueCommand']>[1], tMs: number) => {
    const r = slave.queueCommand(id, input, tMs);
    if (r.ok) notices.push(...r.notices);
    return r;
  };
  const queueClock = (id: string, time: Parameters<TrumaSlave['queueClock']>[1], tMs: number) => {
    const r = slave.queueClock(id, time, tMs);
    if (r.ok) notices.push(...r.notices);
    return r;
  };
  const uploadRequest = (tMs: number) => {
    feed(
      wireFrame(LIN_ID.TP_MASTER_TO_SLAVE, [0x03, 0x10, 0x0b, 0xba, 0x00, 0x1f, 0x00, 0x1e]),
      tMs,
    );
    feed(
      wireFrame(LIN_ID.TP_MASTER_TO_SLAVE, [0x03, 0x21, 0x00, 0x00, 0x22, 0xff, 0xff, 0xff]),
      tMs,
    );
  };
  /** Pop every queued 0x3D answer, one poll per 52 ms. */
  const drain = (tMs: number) => {
    const out: string[] = [];
    for (let i = 0; i < 20; i++) {
      const r = poll3d(tMs + i * 52);
      if (!r) break;
      out.push(toHex(r.data));
    }
    return out;
  };
  const phases = () =>
    notices.filter((n) => n.kind === 'command').map((n) => (n.kind === 'command' ? n.phase : ''));
  return {
    slave,
    feed,
    poll3d,
    poll18,
    download,
    seed,
    ack,
    queue,
    queueClock,
    uploadRequest,
    drain,
    notices,
    phases,
  };
}

const RBI = wireFrame(LIN_ID.TP_MASTER_TO_SLAVE, [0x7f, 0x06, 0xb2, 0x00, 0x17, 0x46, 0x00, 0x1f]);
const RBI_PAGE_20 = wireFrame(
  LIN_ID.TP_MASTER_TO_SLAVE,
  [0x03, 0x06, 0xb2, 0x20, 0x17, 0x46, 0x00, 0x1f],
);
const RBI_OTHER = wireFrame(
  LIN_ID.TP_MASTER_TO_SLAVE,
  [0x7f, 0x06, 0xb2, 0x00, 0x17, 0x46, 0x40, 0x03],
);
const HEARTBEAT = wireFrame(
  LIN_ID.TP_MASTER_TO_SLAVE,
  [0x03, 0x05, 0xb9, 0x00, 0x1f, 0x00, 0x00, 0xff],
);

describe('TrumaSlave duties', () => {
  it('answers 0x18 idle and leaves an unprompted 0x3D poll alone', () => {
    const h = harness();
    expect(toHex(h.poll18(0)!.data)).toBe(toHex(Uint8Array.from(DATA_PENDING_IDLE)));
    expect(h.poll3d(52)).toBeNull();
  });

  it('builds the full nine bytes with the right checksum', () => {
    const h = harness();
    const r = h.poll18(0)!;
    expect(r.bytes).toHaveLength(9);
    // Enhanced checksum of fe ff ff ff ff ff ff ff under PID 0xD8, as on the real bus.
    expect(toHex(r.bytes)).toBe('fe ff ff ff ff ff ff ff 28');
  });

  it('answers Read by Identifier on the next poll, for our pages only', () => {
    const h = harness();
    h.feed(RBI, 0);
    expect(toHex(h.poll3d(52)!.data)).toBe(toHex(Uint8Array.from(IDENTIFIER_PAGE_ANSWERS[0x00]!)));
    expect(h.poll3d(104)).toBeNull();
    h.feed(RBI_PAGE_20, 200);
    expect(toHex(h.poll3d(252)!.data)).toBe(toHex(Uint8Array.from(IDENTIFIER_PAGE_ANSWERS[0x20]!)));
    h.feed(RBI_OTHER, 400);
    expect(h.poll3d(452)).toBeNull();
  });

  it('answers the heartbeat and acknowledges a download', () => {
    const h = harness();
    h.feed(HEARTBEAT, 0);
    expect(toHex(h.poll3d(52)!.data)).toBe(toHex(Uint8Array.from(HEARTBEAT_ANSWER)));
    h.seed(1000);
    expect(h.slave.currentSeed?.statusTMs).toBe(1000);
  });

  it('drops a queued answer the poll came too late for', () => {
    const h = harness({ responseMaxAgeMs: 1000 });
    h.feed(RBI, 0);
    expect(h.poll3d(1500)).toBeNull();
    expect(h.slave.stats.staleDropped).toBe(1);
  });
});

describe('TrumaSlave echo verification', () => {
  function echoOf(bytes: Uint8Array, id: number): LinFrame {
    const framer = new LinFramer();
    const pid = id === LIN_ID.DATA_PENDING ? 0xd8 : 0x7d;
    const frames = framer.push(Uint8Array.from([0x00, 0x55, pid, ...bytes]), 10);
    const frame = frames.find((e): e is LinFrame => e.kind === 'frame');
    if (!frame) throw new Error('did not frame');
    return frame;
  }

  it('verifies the echo of what it sent, and measures its latency', () => {
    const h = harness();
    const r = h.poll18(0)!;
    h.slave.markSent(r, 1);
    const notices = h.slave.onFrame(echoOf(r.bytes, LIN_ID.DATA_PENDING), 9);
    expect(notices).toEqual([
      { kind: 'echo-ok', tag: 'data-pending idle', latencyMs: 8, fromHeaderMs: null },
    ]);
    expect(h.slave.stats.echoOk).toBe(1);
  });

  it('reports an echo that differs from what was sent', () => {
    const h = harness();
    const r = h.poll18(0)!;
    h.slave.markSent(r, 1);
    const corrupted = Uint8Array.from(r.bytes);
    corrupted[3] = 0x00;
    const notices = h.slave.onFrame(echoOf(corrupted, LIN_ID.DATA_PENDING), 9);
    expect(notices[0]).toMatchObject({ kind: 'echo-mismatch', tag: 'data-pending idle' });
  });

  it('reports an answer it never sent as foreign', () => {
    const h = harness();
    const notices = h.slave.onFrame(
      echoOf(Uint8Array.from([...DATA_PENDING_IDLE, 0x28]), LIN_ID.DATA_PENDING),
      9,
    );
    expect(notices[0]).toMatchObject({ kind: 'foreign-answer', id: LIN_ID.DATA_PENDING });
    expect(h.slave.stats.foreignAnswers).toBe(1);
  });

  it('reports an echo that never arrives', () => {
    const h = harness({ echoMaxAgeMs: 40 });
    h.slave.markSent(h.poll18(0)!, 1);
    expect(h.slave.tick(30)).toEqual([]);
    expect(h.slave.tick(50)).toEqual([{ kind: 'echo-missing', tag: 'data-pending idle' }]);
    expect(h.slave.missingEchoes).toBe(1);
  });
});

describe('TrumaSlave clock write', () => {
  const TIME = { hours: 9, minutes: 7, seconds: 5 };
  const WANT = { targetTempRoom: 19, heatingMode: 'eco' as const, targetTempWater: 40 };
  /** The cid and payload of the one buffer seven upload frames carried. */
  const uploaded = (frames: string[]) => {
    // The frames after the first carry the 38-byte buffer from its byte 2;
    // the cid is the buffer's byte 11 and the payload starts at 14.
    const body = frames.slice(1).flatMap((f) =>
      f
        .split(' ')
        .slice(2)
        .map((b) => parseInt(b, 16)),
    );
    return { cid: body[9]!, payload: Uint8Array.from(body.slice(12, 22)) };
  };
  const pushClock = (h: ReturnType<typeof harness>, tMs: number, payload = timePayload()) =>
    h.download(COMMAND_TIME.cid, 0, payload, tMs);

  it('refuses before the CP Plus has pushed its clock, and when that push is stale', () => {
    const h = harness();
    h.seed(0);
    const r = h.queueClock('t', TIME, 100);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toContain('not pushed its clock');
    pushClock(h, 1000);
    const stale = h.queueClock('t', TIME, 1000 + 180_001);
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.errors[0]).toContain('old');
    expect(h.queueClock('t', TIME, 1000 + 180_000).ok).toBe(true);
  });

  it('refuses while a command is in flight, and gives way to one that comes after it', () => {
    const h = harness();
    h.seed(0);
    pushClock(h, 100);
    h.queue('a', WANT, 200);
    const r = h.queueClock('t', TIME, 300);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toContain('in flight');
    // The other way round, a setpoint is not kept waiting on a clock sync.
    const h2 = harness();
    h2.seed(0);
    pushClock(h2, 100);
    expect(h2.queueClock('t', TIME, 200).ok).toBe(true);
    expect(h2.queue('a', WANT, 300).ok).toBe(true);
    expect(h2.phases()).toEqual(['planned', 'cancelled', 'planned']);
    expect(h2.slave.activeCommand?.id).toBe('a');
  });

  it('uploads the last clock push with the time replaced, and is confirmed by the next push', () => {
    const h = harness();
    pushClock(h, 0, timePayload(14, 5, 30));
    const r = h.queueClock('t', TIME, 1000);
    expect(r.ok).toBe(true);
    expect(h.phases()).toEqual(['planned']);
    expect(toHex(h.poll18(1100)!.data)).toBe(toHex(Uint8Array.from(DATA_PENDING_READY)));
    h.uploadRequest(2000);
    const frames = h.drain(2052);
    expect(frames).toHaveLength(7);
    expect(frames[0]).toBe(toHex(Uint8Array.from(UPLOAD_FIRST_FRAME)));
    const { cid, payload } = uploaded(frames);
    expect(cid).toBe(COMMAND_TIME.cidWrite);
    expect(toHex(payload.subarray(0, 3))).toBe('09 07 05');
    expect(toHex(payload.subarray(3))).toBe(toHex(timePayload(14, 5, 30).subarray(3)));
    // One buffer only, so the flag drops and the wait begins.
    expect(toHex(h.poll18(3000)!.data)).toBe(toHex(Uint8Array.from(DATA_PENDING_IDLE)));
    expect(h.slave.activeCommand).toMatchObject({ phase: 'awaiting-ack', counters: [1] });
    h.ack(1, 4000);
    expect(h.phases().at(-1)).toBe('acked');
    // A settings push is no verdict on the clock, and neither is the push
    // from before the write still in the seed; the clock push after it,
    // reading the time sent plus the few seconds since the last frame went
    // out, is.
    h.seed(4500);
    expect(h.phases().at(-1)).toBe('acked');
    pushClock(h, 5000, timePayload(9, 7, 8));
    expect(h.phases().at(-1)).toBe('confirmed');
    expect(h.slave.activeCommand).toBeUndefined();
  });

  it('is not confirmed by a push that reads near the time sent but not what the write would leave', () => {
    const h = harness();
    pushClock(h, 0, timePayload(14, 5, 30));
    h.queueClock('t', TIME, 1000);
    h.uploadRequest(2000);
    h.drain(2052);
    h.ack(1, 4000);
    // Thirty seconds on, a panel that took the write reads 09:07:35; one
    // that kept its own clock, thirty seconds fast, reads 09:08:05.
    pushClock(h, 32_364, timePayload(9, 8, 5));
    expect(h.phases().at(-1)).toBe('acked');
    pushClock(h, 32_364, timePayload(9, 7, 35));
    expect(h.phases().at(-1)).toBe('confirmed');
  });

  it('is rejected by the panel when its next clock push reads something else', () => {
    const h = harness({ ackTimeoutMs: 90_000 });
    pushClock(h, 0, timePayload(14, 5, 30));
    h.queueClock('t', TIME, 1000);
    h.uploadRequest(2000);
    h.drain(2052);
    h.ack(1, 4000);
    pushClock(h, 5000, timePayload(14, 6, 30));
    expect(h.phases().at(-1)).toBe('acked');
    // The window runs from the last frame out, a little after the drain began.
    expect(h.slave.tick(80_000).filter((n) => n.kind === 'command')).toEqual([]);
    const verdict = h.slave.tick(100_000).find((n) => n.kind === 'command') as CommandNotice;
    expect(verdict).toMatchObject({ id: 't', phase: 'rejected-by-panel' });
    expect(verdict.detail).toContain('different time');
    expect(h.slave.activeCommand).toBeUndefined();
  });
});

describe('TrumaSlave command lifecycle', () => {
  const WANT = { targetTempRoom: 19, heatingMode: 'eco' as const, targetTempWater: 40 };

  it('refuses a command before any settings push', () => {
    const h = harness();
    const r = h.queue('a', WANT, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toContain('no settings buffer');
  });

  it('still writes after a long quiet spell, because frame 0x20 confirms the old push', () => {
    // The CP Plus can go ten minutes or more without pushing its settings
    // while nothing changes, so the age limit alone refuses changes on a
    // quiet bus. The display frames never stop: as long as 0x20 reports the
    // setpoints the last push carried, that push is still the truth.
    const h = harness();
    h.seed(0);
    const hour = 3_600_000;
    expect(h.queue('late', WANT, hour).ok).toBe(false);
    h.feed(displayFrames(), hour + 1000);
    expect(h.slave.currentSeed?.display).toEqual({ targetTempRoom: 21.5, targetTempWater: 60 });
    expect(h.queue('confirmed', WANT, hour + 2000).ok).toBe(true);
  });

  it('refuses after a long quiet spell when the display contradicts the last push', () => {
    const h = harness();
    // The panel is holding 23 °C; the push this seed came from said 21.5.
    h.seed(0);
    h.feed(
      wireFrame(LIN_ID.DISPLAY_0, [
        ...packTempPair(tempToCode(23), tempToCode(60)),
        0xfa,
        0x09,
        0xb1,
        0x00,
        0x00,
      ]),
      3_600_000,
    );
    const r = h.queue('contradicted', WANT, 3_600_500);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toContain('frame 0x20 does not confirm');
  });

  it('raises the flag once a command is planned, and lowers it after the last upload', () => {
    const h = harness();
    h.seed(0);
    expect(toHex(h.poll18(100)!.data)).toBe(toHex(Uint8Array.from(DATA_PENDING_IDLE)));
    const r = h.queue('a', WANT, 200);
    expect(r.ok).toBe(true);
    expect(toHex(h.poll18(300)!.data)).toBe(toHex(Uint8Array.from(DATA_PENDING_READY)));
    for (let k = 0; k < 4; k++) {
      h.uploadRequest(1000 + k * 2000);
      const frames = h.drain(1000 + k * 2000 + 52);
      expect(frames, `buffer ${k}`).toHaveLength(7);
      expect(frames[0]).toBe(toHex(Uint8Array.from(UPLOAD_FIRST_FRAME)));
      if (k < 3)
        expect(toHex(h.poll18(1000 + k * 2000 + 500)!.data)).toBe(
          toHex(Uint8Array.from(DATA_PENDING_READY)),
        );
    }
    expect(toHex(h.poll18(9000)!.data)).toBe(toHex(Uint8Array.from(DATA_PENDING_IDLE)));
    expect(h.slave.activeCommand?.phase).toBe('awaiting-ack');
    expect(h.slave.activeCommand?.counters).toEqual([1, 2, 3, 4]);
  });

  it('counts on from the last counter it knows', () => {
    const h = harness();
    h.seed(0);
    h.slave.setCommandCounter(0xfd);
    h.queue('a', WANT, 1);
    h.uploadRequest(100);
    h.drain(152);
    h.uploadRequest(2100);
    h.drain(2152);
    // 0xFE, then wrapping past 0xFF as inetbox.py does: (0xFE + 1) % 0xFF = 0.
    expect(h.slave.activeCommand?.counters).toEqual([0xfe, 0x00]);
  });

  it('is acknowledged by one 0x0D per counter, and confirmed by a matching push', () => {
    const h = harness();
    h.seed(0);
    h.queue('a', WANT, 1);
    for (let k = 0; k < 4; k++) {
      h.uploadRequest(1000 + k * 2000);
      h.drain(1000 + k * 2000 + 52);
    }
    h.ack(1, 9000);
    h.ack(2, 9100);
    expect(h.phases()).not.toContain('acked');
    h.ack(3, 9200);
    h.ack(4, 9300);
    expect(h.phases()).toContain('acked');
    // A push still carrying the old values is not a verdict; a matching one is.
    h.seed(9400);
    expect(h.phases()).not.toContain('confirmed');
    h.seed(9500, {
      target_temp_room: tempToCode(19),
      heating_mode: 1,
      target_temp_water: tempToCode(40),
    });
    expect(h.phases().at(-1)).toBe('confirmed');
    expect(h.slave.activeCommand).toBeUndefined();
  });

  it('is confirmed even before every acknowledgement when the push already matches', () => {
    const h = harness();
    h.seed(0);
    h.queue('a', WANT, 1);
    for (let k = 0; k < 4; k++) {
      h.uploadRequest(1000 + k * 2000);
      h.drain(1000 + k * 2000 + 52);
    }
    h.ack(1, 9000);
    h.seed(9100, {
      target_temp_room: tempToCode(19),
      heating_mode: 1,
      target_temp_water: tempToCode(40),
    });
    expect(h.phases().at(-1)).toBe('confirmed');
  });

  it('is confirmed on the last acknowledgement when nothing had to change', () => {
    // A no-op write, as the first real write on the bus was: the CP Plus
    // acknowledged all four uploads and then pushed nothing new for a minute,
    // because there was nothing new. The seed already matches.
    const h = harness();
    // Whole degrees: a request is rounded to the degree the panel offers.
    h.seed(0, { target_temp_room: tempToCode(21) });
    h.queue('a', { targetTempRoom: 21, heatingMode: 'eco', targetTempWater: 60 }, 1);
    for (let k = 0; k < 4; k++) {
      h.uploadRequest(1000 + k * 2000);
      h.drain(1000 + k * 2000 + 52);
    }
    for (let c = 1; c <= 4; c++) h.ack(c, 9000 + c * 100);
    expect(h.phases().slice(-2)).toEqual(['acked', 'confirmed']);
    expect(h.slave.activeCommand).toBeUndefined();
  });

  it('reports the panel rejecting the values once everything is acknowledged', () => {
    const h = harness({ ackTimeoutMs: 15_000 });
    h.seed(0);
    h.queue('a', WANT, 1);
    for (let k = 0; k < 4; k++) {
      h.uploadRequest(1000 + k * 2000);
      h.drain(1000 + k * 2000 + 52);
    }
    for (let c = 1; c <= 4; c++) h.ack(c, 9000 + c * 100);
    h.seed(9500, {
      target_temp_room: tempToCode(17),
      heating_mode: 1,
      target_temp_water: tempToCode(40),
    });
    // One differing push is not a verdict: the CP Plus pushes between buffers.
    expect(h.phases().at(-1)).toBe('acked');
    // Still nothing matching when the window closes: that is.
    expect(h.slave.tick(7052 + 16_000).find((n) => n.kind === 'command')).toMatchObject({
      phase: 'rejected-by-panel',
    });
  });

  it('gives up when the CP Plus never asks, via stalled', () => {
    const h = harness({ uploadRequestTimeoutMs: 30_000, commandTimeoutMs: 120_000 });
    h.seed(0);
    h.poll18(1);
    h.queue('a', WANT, 1);
    expect(h.slave.tick(20_000).filter((n) => n.kind === 'command')).toEqual([]);
    expect(h.slave.tick(31_000).find((n) => n.kind === 'command')).toMatchObject({
      phase: 'stalled',
    });
    expect(h.slave.tick(121_000).find((n) => n.kind === 'command')).toMatchObject({
      phase: 'failed',
    });
    expect(h.slave.activeCommand).toBeUndefined();
  });

  it('reports a command nobody acknowledged', () => {
    const h = harness({ ackTimeoutMs: 15_000 });
    h.seed(0);
    h.queue('a', WANT, 1);
    for (let k = 0; k < 4; k++) {
      h.uploadRequest(1000 + k * 2000);
      h.drain(1000 + k * 2000 + 52);
    }
    h.ack(1, 8000);
    expect(h.slave.tick(30_000)[0]).toMatchObject({ kind: 'command', phase: 'unconfirmed' });
  });

  it('ends a command awaiting confirmation when a newer one supersedes it', () => {
    // Seen at a real heater: the superseded command kept its place in the
    // node's pending list for ever, and every adapter projected it over
    // the real state - the UIs showed a setpoint the panel had long left.
    const h = harness();
    h.seed(0);
    h.queue('a', WANT, 1);
    for (let k = 0; k < 4; k++) {
      h.uploadRequest(1000 + k * 2000);
      h.drain(1000 + k * 2000 + 52);
    }
    expect(h.slave.activeCommand?.phase).toBe('awaiting-ack');
    const b = h.queue('b', { heatingMode: 'off' }, 9000);
    expect(b.ok).toBe(true);
    const cancelled = h.notices.find((n) => n.kind === 'command' && n.phase === 'cancelled');
    expect(cancelled).toMatchObject({ id: 'a', detail: expect.stringContaining('superseded') });
    expect(h.slave.activeCommand?.id).toBe('b');
  });

  it('replaces a planned command with a newer one, and holds one that arrives mid-buffer', () => {
    const h = harness();
    h.seed(0);
    h.queue('a', WANT, 1);
    const b = h.queue('b', { heatingMode: 'off' }, 2);
    expect(b.ok).toBe(true);
    expect(h.phases()).toEqual(['planned', 'cancelled', 'planned']);
    h.uploadRequest(100);
    const c = h.queue('c', { heatingMode: 'high' }, 200);
    expect(c.ok).toBe(true);
    expect(h.slave.snapshot().next).toBe('c');
    expect(h.slave.activeCommand).toMatchObject({ id: 'b', phase: 'uploading' });
  });

  it('reports awaiting-ack once the last buffer has gone out', () => {
    const h = harness();
    h.seed(0);
    h.queue('a', WANT, 1);
    for (let k = 0; k < 4; k++) {
      h.uploadRequest(1000 + k * 2000);
      h.drain(1000 + k * 2000 + 52);
    }
    // The last frame went out on the header path, which has nobody to hand a
    // notice to; it is delivered with the next tick, or the next events.
    expect(h.phases()).not.toContain('awaiting-ack');
    expect(h.slave.tick(9000).find((n) => n.kind === 'command')).toMatchObject({
      phase: 'awaiting-ack',
      counters: [1, 2, 3, 4],
    });
    // Once delivered it is not delivered again.
    expect(h.slave.tick(9250).filter((n) => n.kind === 'command')).toEqual([]);
  });

  it('reports each retry, and fails the command when the retries run out', () => {
    const h = harness({ responseMaxAgeMs: 1000, maxRetries: 2 });
    h.seed(0);
    h.queue('a', WANT, 1);
    for (let attempt = 1; attempt <= 3; attempt++) {
      const t = 100 + attempt * 10_000;
      h.uploadRequest(t);
      // One frame goes out in time; the other six go stale and spoil the buffer.
      h.poll3d(t + 52);
      expect(h.poll3d(t + 5000)).toBeNull();
      const notice = h.slave.tick(t + 5001).find((n) => n.kind === 'command');
      if (attempt <= 2) {
        expect(notice).toMatchObject({ phase: 'planned' });
        expect(notice && notice.kind === 'command' && notice.detail).toContain(
          `retry ${attempt} of 2`,
        );
      } else {
        // Silence here was the bug: a flow waiting for a verdict never got one.
        expect(notice).toMatchObject({ phase: 'failed' });
        expect(notice && notice.kind === 'command' && notice.detail).toContain('gave up');
      }
    }
    expect(h.slave.activeCommand).toBeUndefined();
  });

  it('retries a buffer whose frames went stale, with a fresh counter', () => {
    const h = harness({ responseMaxAgeMs: 1000, maxRetries: 3 });
    h.seed(0);
    h.queue('a', WANT, 1);
    h.uploadRequest(100);
    // Only three of the seven frames get polled in time.
    h.poll3d(152);
    h.poll3d(204);
    h.poll3d(256);
    expect(h.poll3d(5000)).toBeNull();
    expect(h.slave.activeCommand?.phase).toBe('planned');
    expect(toHex(h.poll18(5100)!.data)).toBe(toHex(Uint8Array.from(DATA_PENDING_READY)));
    h.uploadRequest(6000);
    expect(h.drain(6052)).toHaveLength(7);
    expect(h.slave.activeCommand?.counters).toEqual([2]);
  });

  it('notices the master going quiet', () => {
    const h = harness({ busQuietMs: 20_000 });
    h.poll18(0);
    expect(h.slave.tick(10_000)).toEqual([]);
    expect(h.slave.tick(21_000)).toEqual([{ kind: 'bus-quiet', sinceTMs: 0 }]);
    expect(h.slave.tick(30_000)).toEqual([]);
    h.poll18(31_000);
    expect(h.slave.tick(52_000)).toEqual([{ kind: 'bus-quiet', sinceTMs: 31_000 }]);
  });

  describe('keeps heating and air conditioning exclusive', () => {
    // Frame 0x17 as the air conditioner reports it: sensor 24 °C, set to
    // 22 °C, fan low, mode cool - and the same unit switched off.
    const AC_COOLING = wireFrame(
      LIN_ID.AC_STATUS,
      [0x9a, 0x0b, 0x86, 0x0b, 0x71, 0x05, 0x00, 0xff],
    );
    const AC_OFF = wireFrame(LIN_ID.AC_STATUS, [0x9a, 0x0b, 0x00, 0x00, 0x70, 0x00, 0x00, 0xff]);
    const planned = (h: ReturnType<typeof harness>) =>
      h.notices.find((n) => n.kind === 'command' && n.phase === 'planned');

    it('switches the air conditioner off when the heating is switched on over it', () => {
      const h = harness();
      h.seed(0, { heating_mode: 0, target_temp_room: 0 });
      h.feed(AC_COOLING, 100);
      expect(h.queue('a', { heatingMode: 'eco', targetTempRoom: 19 }, 200).ok).toBe(true);
      const p = planned(h);
      expect(p).toMatchObject({
        effective: { heatingMode: 'eco', targetTempRoom: 19, ac: { mode: 'off' } },
        applied: ['air conditioning off'],
      });
      expect(p && p.kind === 'command' && p.detail).toContain('"acMode":"off"');
      expect(p && p.kind === 'command' && p.detail).toContain('also air conditioning off');
    });

    it('switches the heating off when the air conditioner is switched on over it', () => {
      const h = harness();
      h.seed(0); // eco, 21.5 °C
      h.feed(AC_OFF, 100);
      expect(h.queue('a', { ac: { mode: 'vent', fanSpeed: 'low' } }, 200).ok).toBe(true);
      const p = planned(h);
      expect(p).toMatchObject({
        effective: { ac: { mode: 'vent', fanSpeed: 'low' }, heatingMode: 'off' },
        applied: ['heating off'],
      });
      // Turning the heating off makes it a heating command: four buffers, not two.
      expect(p && p.kind === 'command' && p.detail).toContain('4 buffer(s)');
    });

    it('unless told not to', () => {
      const h = harness({ exclusivity: false });
      h.seed(0);
      h.feed(AC_OFF, 100);
      expect(h.queue('a', { ac: { mode: 'vent', fanSpeed: 'low' } }, 200).ok).toBe(true);
      const p = planned(h);
      expect(p).toMatchObject({
        effective: { ac: { mode: 'vent', fanSpeed: 'low' } },
        applied: [],
      });
      expect(p && p.kind === 'command' && p.detail).toContain('2 buffer(s)');
    });

    it('refuses a request for both at once', () => {
      const h = harness();
      h.seed(0);
      h.feed(AC_OFF, 100);
      const r = h.queue('a', { heatingMode: 'high', ac: { mode: 'cool' } }, 200);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors[0]).toContain('cannot both be on');
    });
  });

  it('can be aborted from outside, failing the command and dropping its frames', () => {
    const h = harness();
    h.seed(0);
    h.queue('a', WANT, 1);
    h.uploadRequest(100);
    expect(h.slave.abort('TX disabled: collision')[0]).toMatchObject({
      kind: 'command',
      phase: 'failed',
    });
    expect(h.poll3d(152)).toBeNull();
    expect(toHex(h.poll18(200)!.data)).toBe(toHex(Uint8Array.from(DATA_PENDING_IDLE)));
  });
});

/**
 * Who owns the truth. The CP Plus is the master and the only authority on the
 * settings; a command is a request, held here one at a time, merged into what
 * the CP Plus last pushed, and over only when the CP Plus has had its say.
 */
describe('TrumaSlave: the bus is the truth, a command is a request', () => {
  const WANT = { targetTempRoom: 19, heatingMode: 'eco' as const, targetTempWater: 40 };
  const commands = (h: ReturnType<typeof harness>) =>
    h.notices.filter((n): n is CommandNotice => n.kind === 'command');
  const lifeline = (h: ReturnType<typeof harness>) => commands(h).map((n) => `${n.id} ${n.phase}`);
  /** The settings buffer the command in flight will upload, decoded. */
  const settingsUpload = (h: ReturnType<typeof harness>) => {
    const upload = h.slave
      .snapshot()
      .command?.uploads.find((u) => u.cid === COMMAND_STATUS.cidWrite);
    if (!upload) throw new Error('no settings upload planned');
    return decodeFieldsToObject(COMMAND_STATUS, upload.payload, 'write');
  };
  const uploadAll = (h: ReturnType<typeof harness>, fromTMs: number) => {
    for (let k = 0; k < 4; k++) {
      h.uploadRequest(fromTMs + k * 2000);
      expect(h.drain(fromTMs + k * 2000 + 52)).toHaveLength(7);
    }
  };

  it('takes a push that lands between planning and upload, and leaves the command as planned', () => {
    // The CP Plus pushes its settings every minute or so, and asks for the
    // upload a few seconds after the flag goes up; a push can land between.
    const h = harness();
    h.seed(0); // eco at 21.5, water 60, gas at 900 W
    h.queue('a', WANT, 1);
    const before = h.notices.length;
    // Somebody at the panel: 23 °C, and electricity at 1800 W, which the
    // command never mentioned.
    h.seed(500, { target_temp_room: tempToCode(23), energy_mix: 0b10, el_power_level: 1800 });
    // The seed is the push's; the command is neither ended nor re-planned.
    expect(h.slave.currentSeed?.statusTMs).toBe(500);
    expect(h.notices.slice(before).filter((n) => n.kind === 'command')).toEqual([]);
    expect(h.slave.activeCommand?.phase).toBe('planned');
    // Its buffers were merged when it was planned and stay as they were:
    // what was asked, and for everything else the seed of that moment.
    expect(settingsUpload(h)).toMatchObject({
      target_temp_room: tempToCode(19),
      heating_mode: 1,
      target_temp_water: tempToCode(40),
      energy_mix: 0b01,
      el_power_level: 900,
    });
    // Uploaded as planned, that overwrites the panel's change. A push that
    // still carries electricity is not the confirmation; one that carries
    // the uploaded bytes - gas again - is.
    uploadAll(h, 1000);
    for (let c = 1; c <= 4; c++) h.ack(c, 9000 + c * 100);
    h.seed(9500, {
      target_temp_room: tempToCode(19),
      heating_mode: 1,
      target_temp_water: tempToCode(40),
      energy_mix: 0b10,
      el_power_level: 1800,
    });
    expect(h.phases().at(-1)).toBe('acked');
    h.seed(9600, {
      target_temp_room: tempToCode(19),
      heating_mode: 1,
      target_temp_water: tempToCode(40),
    });
    expect(h.phases().at(-1)).toBe('confirmed');
  });

  it('holds one command: three in quick succession end as two cancelled and the last uploaded', () => {
    // "Heating on at 20", "22", "18", faster than the CP Plus asks for an
    // upload. Nothing is queued: each newer request replaces the planned
    // one, and only the last is ever written.
    const h = harness();
    h.seed(0, { heating_mode: 0, target_temp_room: 0 });
    expect(h.queue('a', { heatingMode: 'high', targetTempRoom: 20 }, 1).ok).toBe(true);
    expect(h.queue('b', { targetTempRoom: 22 }, 2).ok).toBe(true);
    expect(h.queue('c', { targetTempRoom: 18 }, 3).ok).toBe(true);
    expect(lifeline(h)).toEqual([
      'a planned',
      'a cancelled',
      'b planned',
      'b cancelled',
      'c planned',
    ]);
    for (const n of commands(h).filter((n) => n.phase === 'cancelled')) {
      expect(n.detail).toBe('replaced by a newer command');
    }
    expect(h.slave.activeCommand).toMatchObject({ id: 'c', phase: 'planned', counters: [] });
    // The last is merged into what the CP Plus pushed, not into the command
    // it replaced: the heating was off on the bus, so a target alone switches
    // it on in eco - the "high" that was asked for first never happened.
    expect(settingsUpload(h)).toMatchObject({ target_temp_room: tempToCode(18), heating_mode: 1 });
    // Only the last goes up, and the replaced ones cost no counters.
    uploadAll(h, 1000);
    expect(h.slave.activeCommand?.counters).toEqual([1, 2, 3, 4]);
    for (let c = 1; c <= 4; c++) h.ack(c, 9000 + c * 100);
    h.seed(9500, { target_temp_room: tempToCode(18), heating_mode: 1 });
    expect(lifeline(h).at(-1)).toBe('c confirmed');
    expect(h.slave.activeCommand).toBeUndefined();
  });

  it('holds a newer command mid-buffer and installs it once the buffer is out', () => {
    const h = harness();
    h.seed(0);
    h.queue('a', WANT, 1);
    h.uploadRequest(100);
    // Mid-buffer: seven frames queued, the CP Plus polling them one by one.
    // The newer command is held, not refused; whoever asked did not choose
    // the moment. A third one in the same window replaces the held one.
    h.poll3d(152);
    expect(h.queue('b', { heatingMode: 'off' }, 160).ok).toBe(true);
    expect(lifeline(h).at(-1)).toBe('b planned');
    expect(h.slave.snapshot().next).toBe('b');
    expect(h.queue('c', { heatingMode: 'off' }, 170).ok).toBe(true);
    expect(lifeline(h).slice(-2)).toEqual(['b cancelled', 'c planned']);
    expect(h.slave.snapshot().next).toBe('c');
    // The buffer in flight goes out whole; then the held command takes over,
    // which the header path reports with the next tick.
    expect(h.drain(204)).toHaveLength(6);
    expect(h.slave.activeCommand).toMatchObject({ id: 'c', phase: 'planned', counters: [] });
    expect(h.slave.snapshot().next).toBeUndefined();
    h.notices.push(...h.slave.tick(300));
    expect(lifeline(h).at(-1)).toBe('a cancelled');
    expect(toHex(h.poll18(400)!.data)).toBe(toHex(Uint8Array.from(DATA_PENDING_READY)));
    // Its four buffers go up with fresh counters; the acknowledgement of the
    // half-sent command's buffer is nobody's now.
    uploadAll(h, 2000);
    expect(h.slave.activeCommand?.counters).toEqual([2, 3, 4, 5]);
    h.ack(1, 10_000);
    expect(h.slave.snapshot().command?.acked.size).toBe(0);
    for (let k = 2; k <= 5; k++) h.ack(k, 10_000 + k * 100);
    h.seed(11_000, { target_temp_room: 0, heating_mode: 0 });
    expect(lifeline(h).at(-1)).toBe('c confirmed');
  });

  it('replaces a half-uploaded command between buffers', () => {
    // The first of four is with the CP Plus, which may well have applied it,
    // and the command is planned again until the next request. A newer
    // command replaces it here, and its four full buffers overwrite whatever
    // the half-sent one did.
    const h = harness();
    h.seed(0);
    h.queue('a', WANT, 1);
    h.uploadRequest(100);
    h.drain(152);
    expect(h.slave.activeCommand).toMatchObject({ id: 'a', phase: 'planned', counters: [1] });
    expect(h.queue('b', { heatingMode: 'off' }, 1000).ok).toBe(true);
    expect(lifeline(h).slice(-2)).toEqual(['a cancelled', 'b planned']);
    uploadAll(h, 2000);
    expect(h.slave.activeCommand?.counters).toEqual([2, 3, 4, 5]);
  });

  it('installs a held command when the buffer in flight has to be retried', () => {
    const h = harness({ responseMaxAgeMs: 1000, maxRetries: 3 });
    h.seed(0);
    h.queue('a', WANT, 1);
    h.uploadRequest(100);
    h.poll3d(152);
    expect(h.queue('b', { heatingMode: 'off' }, 160).ok).toBe(true);
    // The other six frames go stale: the buffer is withdrawn for a retry,
    // and nothing is in flight, so the held command need not wait.
    expect(h.poll3d(5000)).toBeNull();
    h.notices.push(...h.slave.tick(5001));
    expect(lifeline(h).slice(-2)).toEqual(['a planned', 'a cancelled']);
    expect(h.slave.activeCommand).toMatchObject({ id: 'b', phase: 'planned' });
    expect(h.slave.snapshot().next).toBeUndefined();
  });

  it('fails a held command along with the current one when transmission stops', () => {
    const h = harness();
    h.seed(0);
    h.queue('a', WANT, 1);
    h.uploadRequest(100);
    h.poll3d(152);
    expect(h.queue('b', { heatingMode: 'off' }, 160).ok).toBe(true);
    expect(
      h.slave
        .abort('TX disabled: collision')
        .map((n) => n.kind === 'command' && `${n.id} ${n.phase}`),
    ).toEqual(['a failed', 'b failed']);
    expect(h.slave.activeCommand).toBeUndefined();
    expect(h.slave.snapshot().next).toBeUndefined();
  });

  it('withdraws a buffer the CP Plus stopped polling for, and ends the command in its own time', () => {
    const h = harness({ uploadRequestTimeoutMs: 1000, maxRetries: 1, commandTimeoutMs: 10_000 });
    h.seed(0);
    h.queue('a', WANT, 1);
    h.uploadRequest(100);
    // One frame goes out; then the polls stop and never come back.
    h.poll3d(152);
    expect(h.slave.tick(1000).filter((n) => n.kind === 'command')).toEqual([]);
    const retry = h.slave.tick(1200).find((n) => n.kind === 'command');
    expect(retry).toMatchObject({ id: 'a', phase: 'planned' });
    expect(retry && retry.kind === 'command' && retry.detail).toContain('stopped polling');
    expect(h.slave.snapshot().queued.filter((t) => t.startsWith('upload'))).toEqual([]);
    expect(toHex(h.poll18(1300)!.data)).toBe(toHex(Uint8Array.from(DATA_PENDING_READY)));
    // Without the deadline the frames would have sat in the queue until the
    // master was back, hours later, and the half-sent buffer gone out again
    // long after the node had given the command up.
    expect(h.slave.tick(10_002).find((n) => n.kind === 'command')).toMatchObject({
      id: 'a',
      phase: 'failed',
    });
    expect(h.slave.activeCommand).toBeUndefined();
    h.uploadRequest(20_000);
    expect(h.drain(20_052)).toEqual([]);
  });

  it('seats a held command when the buffer in front of it stops being polled', () => {
    const h = harness({ uploadRequestTimeoutMs: 1000, maxRetries: 3 });
    h.seed(0);
    h.queue('a', WANT, 1);
    h.uploadRequest(100);
    h.poll3d(152);
    expect(h.queue('b', { heatingMode: 'off' }, 160).ok).toBe(true);
    h.notices.push(...h.slave.tick(1200));
    expect(lifeline(h).slice(-2)).toEqual(['a planned', 'a cancelled']);
    expect(h.slave.activeCommand).toMatchObject({ id: 'b', phase: 'planned' });
    // When the master is back it is b that goes up, never the rest of a's buffer.
    h.uploadRequest(5000);
    expect(h.drain(5052)).toHaveLength(7);
    expect(h.slave.activeCommand).toMatchObject({ id: 'b', counters: [2] });
  });

  it('ends a held command that has waited out the command timeout', () => {
    const h = harness({ uploadRequestTimeoutMs: 60_000, commandTimeoutMs: 1000 });
    h.seed(0);
    h.queue('a', WANT, 1);
    h.uploadRequest(100);
    h.poll3d(152);
    expect(h.queue('b', { heatingMode: 'off' }, 160).ok).toBe(true);
    expect(h.slave.tick(1200).find((n) => n.kind === 'command')).toMatchObject({
      id: 'b',
      phase: 'cancelled',
    });
    expect(h.slave.snapshot().next).toBeUndefined();
    expect(h.slave.activeCommand).toMatchObject({ id: 'a', phase: 'uploading' });
  });

  it('cancels only the command it is asked to, and only while nothing of it has gone out', () => {
    const h = harness();
    h.seed(0);
    h.queue('a', WANT, 1);
    expect(h.slave.cancel('other', 10)).toEqual([]);
    expect(h.slave.activeCommand?.id).toBe('a');
    expect(h.slave.cancel('a', 20)).toMatchObject([{ id: 'a', phase: 'cancelled' }]);
    expect(h.slave.activeCommand).toBeUndefined();
    h.queue('c', WANT, 100);
    h.uploadRequest(200);
    // Uploading: its bytes are on their way, so it runs to its end.
    expect(h.slave.cancel('c', 210)).toEqual([]);
    expect(h.slave.activeCommand).toMatchObject({ id: 'c', phase: 'uploading' });
    h.poll3d(252);
    expect(h.queue('d', { heatingMode: 'off' }, 260).ok).toBe(true);
    expect(h.slave.cancel('d', 270)).toMatchObject([{ id: 'd', phase: 'cancelled' }]);
    expect(h.slave.snapshot().next).toBeUndefined();
    expect(h.slave.activeCommand).toMatchObject({ id: 'c', phase: 'uploading' });
  });
});
