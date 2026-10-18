/**
 * The Node-RED node.
 *
 * Passive only, by design and by construction. It opens the serial port,
 * decodes what the CP Plus and the iNet box say to each other, and emits the
 * state as it changes. It cannot transmit: the transport it uses has no write
 * method (see serial.ts), which matters because a real iNet box may be on the
 * bus and two devices answering one node address would corrupt frames.
 *
 * Control is a later phase, and the measurements this node records are what
 * will decide where it can live. A slave has to answer within roughly 5 ms of a
 * frame header at 9600 baud, and Node-RED's event loop is shared with every
 * other flow in the instance - so the answer is probably a worker thread rather
 * than this file. The `loopDelayP99` figure reported here is the evidence.
 */

import type { Node, NodeAPI, NodeDef, NodeMessage } from 'node-red';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { LinBus, SILENCE_WARN_MS } from './bus.js';
import { LIN_BAUD_RATE } from './serial.js';
import { CaptureStats } from './stats.js';
import { CaptureWriter } from './capture/writer.js';
import { renderLinEvent, renderTrumaEvent } from './render.js';
import type { TrumaEvent } from './truma/decoder.js';
import { applyEvents, diffState, emptyState, summarise, type TrumaState } from './truma/state.js';

/** Backoff between reopen attempts, as in the sibling pylontech node. */
export const RECONNECT_MIN_MS = 5_000;
export const RECONNECT_MAX_MS = 60_000;

/** Report the heater unavailable after this long with no status data. */
export const CP_PLUS_TIMEOUT_MS = 120_000;

/** How often the node checks for conditions defined by the absence of traffic. */
export const WATCHDOG_INTERVAL_MS = 5_000;

/** Above this event-loop delay, warn that active control would be unsafe here. */
export const LOOP_DELAY_WARN_MS = 3;

export interface TrumaNodeDef extends NodeDef {
  port?: string;
  baud?: string | number;
  emitFrames?: boolean;
  emitOnChange?: boolean;
  minIntervalMs?: string | number;
  captureFile?: string;
  logFrames?: boolean;
  /**
   * Timing knobs. Not in the editor: the defaults are right for a vehicle, and
   * these exist so that the reconnect, backoff, watchdog and silence paths can
   * be exercised in seconds by a test rather than left to be found in a van.
   */
  reconnectMinMs?: string | number;
  reconnectMaxMs?: string | number;
  watchdogIntervalMs?: string | number;
  silenceWarnMs?: string | number;
}

export interface TrumaSettings {
  port: string;
  baud: number;
  emitFrames: boolean;
  emitOnChange: boolean;
  /** Never emit more often than this, however chatty the bus is. */
  minIntervalMs: number;
  captureFile?: string;
  logFrames: boolean;
  reconnectMinMs: number;
  reconnectMaxMs: number;
  watchdogIntervalMs: number;
  silenceWarnMs: number;
}

function num(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return fallback;
}

/**
 * Coerce the editor's values into settings.
 *
 * Exported and pure so it can be tested directly: the Node-RED editor hands
 * back strings for numeric fields, and silently treating "" as 0 for the baud
 * rate would be a confusing way to fail.
 */
export function readSettings(def: TrumaNodeDef): TrumaSettings {
  return {
    port: (def.port ?? '').trim() || '/dev/serial0',
    baud: Math.max(300, num(def.baud, LIN_BAUD_RATE)),
    emitFrames: bool(def.emitFrames, false),
    emitOnChange: bool(def.emitOnChange, true),
    minIntervalMs: Math.max(0, num(def.minIntervalMs, 1000)),
    captureFile: (def.captureFile ?? '').trim() || undefined,
    logFrames: bool(def.logFrames, false),
    reconnectMinMs: Math.max(1, num(def.reconnectMinMs, RECONNECT_MIN_MS)),
    reconnectMaxMs: Math.max(1, num(def.reconnectMaxMs, RECONNECT_MAX_MS)),
    watchdogIntervalMs: Math.max(1, num(def.watchdogIntervalMs, WATCHDOG_INTERVAL_MS)),
    silenceWarnMs: Math.max(1, num(def.silenceWarnMs, SILENCE_WARN_MS)),
  };
}

type Fill = 'red' | 'green' | 'yellow' | 'blue' | 'grey';
type Shape = 'ring' | 'dot';

export function registerTrumaInetbox(RED: NodeAPI): void {
  function TrumaInetboxNode(this: Node, def: TrumaNodeDef): void {
    RED.nodes.createNode(this, def);
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const node = this;
    const settings = readSettings(def);

    const status = (fill: Fill, shape: Shape, text: string) => node.status({ fill, shape, text });

    let bus: LinBus | undefined;
    let writer: CaptureWriter | undefined;
    /**
     * Set once the capture stream has failed. The file is never reopened
     * after that: the writer truncates on open, so a reconnect that created a
     * fresh one would destroy everything recorded before the failure.
     */
    let captureFailed = false;
    let closed = false;
    let reconnectDelay = settings.reconnectMinMs;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let state: TrumaState = emptyState();
    let lastEmitAt = 0;
    let pendingEmit = false;
    let emitTimer: ReturnType<typeof setTimeout> | undefined;
    const stats = new CaptureStats();

    // Warn at most once each, so a persistent condition does not flood the log.
    const warned = { noPoll: false, loopDelay: false, inetbox: false, unavailable: false };

    const loop = monitorEventLoopDelay({ resolution: 1 });
    loop.enable();

    const describe = () => {
      const summary = summarise(state);
      const age = state.meta.lastSettingsTMs;
      return age === null ? `${summary} · no settings yet` : summary;
    };

    const emitState = () => {
      pendingEmit = false;
      lastEmitAt = Date.now();
      const message: NodeMessage & Record<string, unknown> = {
        topic: 'truma/state',
        payload: state,
      };
      node.send([message, null]);
    };

    const scheduleEmit = () => {
      if (pendingEmit) return;
      const since = Date.now() - lastEmitAt;
      if (since >= settings.minIntervalMs) {
        emitState();
        return;
      }
      pendingEmit = true;
      emitTimer = setTimeout(() => emitState(), settings.minIntervalMs - since);
    };

    const onTruma = (events: TrumaEvent[]) => {
      const before = state;
      state = applyEvents(state, events);

      if (state.meta.inetboxPresent && !warned.inetbox) {
        warned.inetbox = true;
        node.warn(
          'another device is answering as the iNet box on this bus. This node only listens, so' +
            ' that is fine - but nothing else must be allowed to transmit while it is there.',
        );
      }

      if (settings.emitFrames) {
        for (const event of events) {
          if (event.kind === 'problem') continue;
          node.send([null, { topic: 'truma/event', payload: event }]);
        }
      }

      if (settings.logFrames) {
        for (const event of events) for (const line of renderTrumaEvent(event)) node.log(line);
      }

      const changed = diffState(before, state);
      if (!settings.emitOnChange || changed.length > 0) scheduleEmit();

      status(
        state.meta.settingsKnown ? 'green' : 'yellow',
        'dot',
        state.meta.settingsKnown ? describe() : `${describe()} · waiting for settings`,
      );
    };

    const checkLoopDelay = () => {
      const p99 = loop.percentile(99) / 1e6;
      if (p99 > LOOP_DELAY_WARN_MS && !warned.loopDelay) {
        warned.loopDelay = true;
        node.warn(
          `event loop delay p99 is ${p99.toFixed(1)} ms. Reading the bus is unaffected, but a` +
            ` LIN slave must answer within about 5 ms, so active control could not run in this` +
            ` Node-RED instance without moving it off the main event loop.`,
        );
      }
    };

    const connect = async () => {
      if (closed) return;
      status('yellow', 'ring', `connecting ${settings.port}`);

      const next = new LinBus({
        path: settings.port,
        baudRate: settings.baud,
        lowLatency: true,
        silenceWarnMs: settings.silenceWarnMs,
      });
      bus = next;

      next.on('lin', (events) => {
        stats.pushLin(events);
        if (settings.logFrames) for (const event of events) node.log(renderLinEvent(event));
      });
      next.on('truma', onTruma);
      next.on('chunk', (bytes, tMs) => writer?.write({ kind: 'rx', tMs, bytes }));
      next.on('error', (err) => node.error(`serial error: ${err.message}`));
      next.on('silence', ({ forMs, recovered }) => {
        if (recovered) {
          node.warn(`LIN bus data resumed after ${(forMs / 1000).toFixed(1)}s of silence`);
          return;
        }
        node.warn(
          `no data from the LIN bus for ${(forMs / 1000).toFixed(1)}s. The CP Plus pauses while` +
            ' idle, so short gaps are normal; a long one means wiring, baud rate, or another' +
            ' process holding the port.',
        );
        status('red', 'ring', `silent for ${(forMs / 1000).toFixed(0)}s`);
      });
      next.on('discarded', ({ bytes, runs, windowMs }) => {
        node.warn(
          `${bytes} byte(s) in ${runs} run(s) could not be framed in the last` +
            ` ${(windowMs / 1000).toFixed(0)}s - a wrong baud rate looks exactly like this`,
        );
      });
      next.on('close', () => {
        if (closed) return;
        scheduleReconnect('the serial port closed');
      });

      try {
        await next.open();
      } catch (err) {
        bus = undefined;
        node.error(`cannot open ${settings.port}: ${err instanceof Error ? err.message : err}`);
        scheduleReconnect('the port could not be opened');
        return;
      }

      // A redeploy or a node close can land inside the await above. If it did,
      // this bus is already orphaned: close it rather than wiring it up, or
      // the port stays open and unreachable and the next deploy cannot have it.
      if (closed || bus !== next) {
        await next.close().catch(() => undefined);
        return;
      }

      reconnectDelay = settings.reconnectMinMs;
      startCapture();
      status('yellow', 'ring', 'waiting for the bus');
    };

    /**
     * Open the capture file once, on the first successful connection.
     *
     * Deliberately not per connection: the writer truncates on open, so
     * recreating it on every reconnect would throw away everything recorded so
     * far and leak the previous file handle and its sampling timer. A flapping
     * port would do that every few seconds.
     */
    const startCapture = () => {
      if (!settings.captureFile || writer || captureFailed) return;
      writer = new CaptureWriter({
        path: settings.captureFile,
        fields: {
          port: settings.port,
          baud: settings.baud,
          mode: 'passive',
          started: new Date().toISOString(),
          clock: 'hrtime-monotonic, ms since started',
          tool: 'node-red-contrib-truma',
          note: 'recorded by a Node-RED flow',
        },
        onError: (err) => {
          node.error(
            `capture to ${settings.captureFile} failed: ${err.message}. Recording has stopped` +
              ' and will not resume until the node is redeployed, so the file is not truncated.',
          );
          captureFailed = true;
          // Release the failed writer's sampling timer and histogram; it will
          // never write again, and leaving them running leaks once per failure.
          const failed = writer;
          writer = undefined;
          void failed?.close().catch(() => undefined);
        },
      });
      node.log(`recording raw traffic to ${settings.captureFile}`);
    };

    const scheduleReconnect = (why: string) => {
      if (closed || reconnectTimer) return;
      void bus?.close().catch(() => undefined);
      bus = undefined;
      status('red', 'ring', `${why} · retry in ${Math.round(reconnectDelay / 1000)}s`);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        reconnectDelay = Math.min(settings.reconnectMaxMs, reconnectDelay * 2);
        void connect();
      }, reconnectDelay);
      reconnectTimer.unref?.();
    };

    // A periodic check for the things that are defined by the *absence* of
    // traffic, which no event can report.
    const watchdog = setInterval(() => {
      checkLoopDelay();
      bus?.checkSilence();

      const silence = bus?.silenceMs();
      if (
        state.meta.settingsKnown &&
        silence !== null &&
        silence !== undefined &&
        silence > CP_PLUS_TIMEOUT_MS &&
        !warned.unavailable
      ) {
        warned.unavailable = true;
        node.warn('no status data from the CP Plus for two minutes; treating it as unavailable');
      }

      if (!warned.noPoll && bus?.isOpen && stats.framesTotal > 50) {
        const sawPoll = [...stats.byId.keys()].includes(0x3c);
        if (!sawPoll) {
          warned.noPoll = true;
          node.warn(
            'frames are arriving but no 0x3C poll has been seen. The CP Plus may be idle, or not' +
              ' configured for an iNet box - try "PR SET" in its settings menu.',
          );
        }
      }
    }, settings.watchdogIntervalMs);
    watchdog.unref?.();

    // Any input is a request for the current state; this node has nothing to
    // send to the bus, so there is nothing else an input could mean.
    node.on('input', (msg, send, done) => {
      send([{ ...msg, topic: 'truma/state', payload: state }, null]);
      done();
    });

    node.on('close', async (done: () => void) => {
      closed = true;
      clearInterval(watchdog);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (emitTimer) clearTimeout(emitTimer);
      loop.disable();
      node.status({});
      try {
        await bus?.close();
        await writer?.close();
      } finally {
        bus = undefined;
        writer = undefined;
        done();
      }
    });

    void connect();
  }

  RED.nodes.registerType(
    'truma-inetbox',
    TrumaInetboxNode as unknown as Parameters<NodeAPI['nodes']['registerType']>[1],
  );
}
