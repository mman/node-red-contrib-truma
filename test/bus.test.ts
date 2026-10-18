import { afterEach, describe, expect, it } from 'vitest';
import { LinBus } from '../src/bus.js';
import { setPortFactory } from '../src/serial.js';
import { LIN_ID } from '../src/lin/pid.js';
import type { LinEvent } from '../src/lin/framer.js';
import type { TrumaEvent } from '../src/truma/decoder.js';
import { fakePortFactory, type FakePortOptions } from './fake-port.js';
import { displayFrames, sessionBytes } from './session.js';

afterEach(() => setPortFactory(undefined));

/** A bus wired to a fake port, with a clock and timers the test controls. */
function makeBus(fake: FakePortOptions = {}) {
  const { factory, ports } = fakePortFactory(fake);
  setPortFactory(factory);

  let now = 0;
  const timers: { fn: () => void; at: number; id: number }[] = [];
  let nextId = 1;

  const bus = new LinBus({
    path: '/dev/fake',
    lowLatency: true,
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.push({ fn, at: now + ms, id });
      return { id, unref: () => undefined } as unknown as { unref?: () => void };
    },
    clearTimer: (handle) => {
      const id = (handle as { id: number }).id;
      const index = timers.findIndex((t) => t.id === id);
      if (index !== -1) timers.splice(index, 1);
    },
  });

  const lin: LinEvent[] = [];
  const truma: TrumaEvent[] = [];
  const silences: { forMs: number; recovered: boolean }[] = [];
  const discards: { bytes: number; runs: number; windowMs: number }[] = [];
  bus.on('lin', (events) => lin.push(...events));
  bus.on('truma', (events) => truma.push(...events));
  bus.on('silence', (s) => silences.push(s));
  bus.on('discarded', (d) => discards.push(d));

  /** Advance the fake clock and fire anything due. */
  const advance = (ms: number) => {
    now += ms;
    for (const timer of [...timers]) {
      if (timer.at <= now) {
        const index = timers.indexOf(timer);
        if (index !== -1) timers.splice(index, 1);
        timer.fn();
      }
    }
  };

  return { bus, ports, lin, truma, silences, discards, advance, setNow: (v: number) => (now = v) };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('LinBus', () => {
  it('opens the port with LIN settings', async () => {
    const h = makeBus();
    await h.bus.open();
    expect(h.ports).toHaveLength(1);
    expect(h.ports[0]!.openOptions).toMatchObject({ path: '/dev/fake', lowLatency: true });
    expect(h.bus.isOpen).toBe(true);
    await h.bus.close();
  });

  it('refuses to open twice', async () => {
    const h = makeBus();
    await h.bus.open();
    await expect(h.bus.open()).rejects.toThrow(/already open/);
    await h.bus.close();
  });

  it('propagates an open failure', async () => {
    const h = makeBus({ openError: new Error('no such device') });
    await expect(h.bus.open()).rejects.toThrow(/no such device/);
  });

  it('decodes a session delivered through the port', async () => {
    const h = makeBus({ bytes: sessionBytes(), chunking: 4 });
    await h.bus.open();
    await settle();
    expect(h.lin.filter((e) => e.kind === 'frame').length).toBeGreaterThan(20);
    expect(h.truma.filter((e) => e.kind === 'status-buffer')).toHaveLength(3);
    expect(h.truma.filter((e) => e.kind === 'problem')).toEqual([]);
    await h.bus.close();
  });

  it('decodes the same session however the port chunks it', async () => {
    const shapes: (number | { random: number })[] = [1, 3, 8, 64, { random: 7 }, { random: 99 }];
    const results: string[] = [];
    for (const chunking of shapes) {
      setPortFactory(undefined);
      const h = makeBus({ bytes: sessionBytes(), chunking });
      await h.bus.open();
      await settle();
      results.push(
        JSON.stringify(
          h.truma.map((e) => ({ ...e, tMs: undefined })),
          (_k, v) => (v instanceof Uint8Array ? Array.from(v) : v),
        ),
      );
      await h.bus.close();
    }
    for (const result of results.slice(1)) expect(result).toBe(results[0]);
  });

  it('emits raw chunks for the capture writer, unaltered', async () => {
    const bytes = displayFrames();
    const h = makeBus({ bytes, chunking: 5 });
    const chunks: Uint8Array[] = [];
    h.bus.on('chunk', (chunk) => chunks.push(chunk));
    await h.bus.open();
    await settle();
    const joined = chunks.flatMap((c) => Array.from(c));
    expect(joined).toEqual(bytes);
    await h.bus.close();
  });

  describe('silence watchdog', () => {
    it('says nothing while the bus is merely idle', async () => {
      const h = makeBus({ bytes: displayFrames() });
      await h.bus.open();
      await settle();
      h.advance(10_000);
      expect(h.silences).toEqual([]);
      await h.bus.close();
    });

    it('reports a long silence once, then repeats only after a while', async () => {
      const h = makeBus({ bytes: displayFrames() });
      await h.bus.open();
      await settle();
      h.advance(31_000);
      expect(h.silences).toHaveLength(1);
      expect(h.silences[0]).toMatchObject({ recovered: false });
      h.advance(10_000);
      expect(h.silences).toHaveLength(1); // not repeated yet
      h.advance(60_000);
      expect(h.silences).toHaveLength(2);
      await h.bus.close();
    });

    it('reports a silence before any byte has ever arrived', async () => {
      // The most important case to report: wrong wiring looks exactly like this.
      const h = makeBus();
      await h.bus.open();
      h.advance(31_000);
      expect(h.silences).toMatchObject([{ recovered: false }]);
      await h.bus.close();
    });

    it('reports recovery, with the length of the gap', async () => {
      const h = makeBus({ bytes: displayFrames(), chunking: 12, intervalMs: 0 });
      await h.bus.open();
      await settle();
      h.advance(31_000);
      expect(h.silences).toHaveLength(1);
      h.ports[0]!.inject(displayFrames());
      expect(h.silences).toHaveLength(2);
      expect(h.silences[1]).toMatchObject({ recovered: true });
      expect(h.silences[1]!.forMs).toBeGreaterThanOrEqual(31_000);
      await h.bus.close();
    });
  });

  describe('discarded bytes', () => {
    it('stays quiet about a handful of stray bytes', async () => {
      const h = makeBus({ bytes: displayFrames() });
      await h.bus.open();
      await settle();
      h.ports[0]!.inject([0x11, 0x22, 0x33]);
      h.advance(11_000);
      expect(h.discards).toEqual([]);
      await h.bus.close();
    });

    it('reports a flood of unframeable bytes, which is what a wrong baud rate looks like', async () => {
      const h = makeBus({ bytes: displayFrames() });
      await h.bus.open();
      await settle();
      for (let i = 0; i < 20; i += 1) h.ports[0]!.inject(new Array(8).fill(0x11));
      h.advance(11_000);
      expect(h.discards).toHaveLength(1);
      expect(h.discards[0]!.bytes).toBeGreaterThanOrEqual(64);
      await h.bus.close();
    });
  });

  describe('idle flush', () => {
    it('settles a trailing unanswered header once the bus goes quiet', async () => {
      // The last poll of a burst has no following break to prove it went
      // unanswered, so without this it would wait for the next one.
      const h = makeBus({ bytes: [0x00, 0x55, 0x7d] });
      await h.bus.open();
      await settle();
      expect(h.lin).toEqual([]);
      h.advance(150);
      expect(h.lin).toMatchObject([{ kind: 'unanswered-header', id: LIN_ID.TP_SLAVE_TO_MASTER }]);
      await h.bus.close();
    });
  });

  it('reports a port that closes underneath it', async () => {
    const h = makeBus({ bytes: displayFrames() });
    const closes: number[] = [];
    h.bus.on('close', () => closes.push(1));
    await h.bus.open();
    await settle();
    h.ports[0]!.disconnect();
    await settle();
    expect(closes).toHaveLength(1);
  });

  it('does not report a close that it asked for', async () => {
    const h = makeBus({ bytes: displayFrames() });
    const closes: number[] = [];
    h.bus.on('close', () => closes.push(1));
    await h.bus.open();
    await settle();
    await h.bus.close();
    await settle();
    expect(closes).toEqual([]);
  });

  it('forwards a port error', async () => {
    const h = makeBus({ errorAfterOpen: new Error('device detached') });
    const errors: Error[] = [];
    h.bus.on('error', (err) => errors.push(err));
    await h.bus.open();
    await settle();
    expect(errors.map((e) => e.message)).toEqual(['device detached']);
    await h.bus.close();
  });

  it('closing twice is harmless', async () => {
    const h = makeBus();
    await h.bus.open();
    await h.bus.close();
    await expect(h.bus.close()).resolves.toBeUndefined();
  });

  it('tracks elapsed time and silence duration', async () => {
    const h = makeBus({ bytes: displayFrames() });
    await h.bus.open();
    await settle();
    h.advance(500);
    expect(h.bus.silenceMs()).toBeGreaterThanOrEqual(500);
    expect(h.bus.elapsedMs()).toBeGreaterThanOrEqual(500);
    await h.bus.close();
  });
});

describe('LinBus close while the port is still opening', () => {
  it('releases a port whose open had not completed when close() was called', async () => {
    // A redeploy can land while a USB adapter is still opening. serialport
    // reports isOpen false until the open completes, so a close() that only
    // consulted isOpen would skip port.close() and the device would stay held
    // by this process for good - every later open failing EBUSY.
    const h = makeBus({ openDelayMs: 20, bytes: displayFrames() });
    const opening = h.bus.open();
    await h.bus.close();
    await expect(opening).rejects.toThrow(/closed while the port was opening/);
    expect(h.ports).toHaveLength(1);
    expect(h.ports[0]!.isOpen).toBe(false);
    expect(h.bus.isOpen).toBe(false);
    // And nothing is delivered into a bus that was torn down.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(h.lin).toEqual([]);
    // A second close is harmless.
    await h.bus.close();
  });

  it('can be opened again afterwards', async () => {
    const h = makeBus({ openDelayMs: 10, bytes: displayFrames(), intervalMs: 1 });
    const first = h.bus.open();
    await h.bus.close();
    await expect(first).rejects.toThrow();
    await h.bus.open();
    expect(h.bus.isOpen).toBe(true);
    expect(h.ports).toHaveLength(2);
    await h.bus.close();
    expect(h.ports[1]!.isOpen).toBe(false);
  });
});
