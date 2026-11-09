import { describe, expect, it } from 'vitest';
import { LinFramer, type LinFrame } from '../src/lin/framer.js';
import { LIN_ID } from '../src/lin/pid.js';
import { SID, TrumaDecoder } from '../src/truma/decoder.js';
import { COMMAND_STATUS } from '../src/truma/fields.js';
import { tempToCode } from '../src/truma/conversions.js';
import { TrumaSlave, type SlaveNotice } from '../src/truma/slave.js';
import {
  DATA_PENDING_IDLE,
  DATA_PENDING_READY,
  DOWNLOAD_ACK,
  HEARTBEAT_ANSWER,
  IDENTIFIER_PAGE_ANSWERS,
  UPLOAD_FIRST_FRAME,
} from '../src/truma/slave-duties.js';
import { statusBuffer, statusPayload, transferFrames, wireFrame } from './session.js';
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
  return { slave, feed, poll3d, poll18, seed, ack, queue, uploadRequest, drain, notices, phases };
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

describe('TrumaSlave command lifecycle', () => {
  const WANT = { targetTempRoom: 19, heatingMode: 'eco' as const, targetTempWater: 40 };

  it('refuses a command before any settings push', () => {
    const h = harness();
    const r = h.queue('a', WANT, 0);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toContain('no settings buffer');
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

  it('replaces a planned command with a newer one, but not one being uploaded', () => {
    const h = harness();
    h.seed(0);
    h.queue('a', WANT, 1);
    const b = h.queue('b', { heatingMode: 'off' }, 2);
    expect(b.ok).toBe(true);
    expect(h.phases()).toEqual(['planned', 'cancelled', 'planned']);
    h.uploadRequest(100);
    const c = h.queue('c', { heatingMode: 'high' }, 200);
    expect(c.ok).toBe(false);
    if (!c.ok) expect(c.errors[0]).toContain('being uploaded');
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
