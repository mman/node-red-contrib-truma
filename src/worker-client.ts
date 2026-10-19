/**
 * The node's side of the worker thread: spawns it, checks it speaks the same
 * protocol, relays messages, and makes sure the serial port is let go of.
 *
 * Two things here are about Node-RED's deploy cycle rather than the bus. A
 * redeploy closes the old node and creates a new one, so a close must not
 * return until the worker has released the device, or the new node's open
 * fails EBUSY. And two nodes configured for the same port in one process
 * would fight over it, so a registry refuses the second up front with a
 * clear message instead of letting the lock contest decide.
 */

import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { WorkerCore } from './worker-core.js';
import {
  assertProtocolVersion,
  type FromWorker,
  type ToWorker,
  type WorkerOpenOptions,
} from './worker-protocol.js';

/** What the node needs from a worker, whether it runs on a thread or in-process. */
export interface WorkerClientLike {
  readonly running: boolean;
  start(): Promise<void>;
  open(options: WorkerOpenOptions): Promise<void>;
  send(message: ToWorker): void;
  close(): Promise<void>;
  terminate(): Promise<void>;
  on(event: 'message', listener: (message: FromWorker) => void): this;
  on(event: 'exit', listener: (code: number) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  off(event: 'message', listener: (message: FromWorker) => void): this;
}

/** How long a worker gets to say 'closed' before it is terminated regardless. */
export const CLOSE_TIMEOUT_MS = 2_000;
/** How long a worker gets to say 'ready' after being spawned. */
export const READY_TIMEOUT_MS = 10_000;

export interface WorkerClientOptions {
  /** Path of the compiled worker script. Defaults to worker.js beside this file. */
  workerPath?: string;
  /**
   * Keep the worker's young generation small so that a garbage collection
   * pause stays short: the slave must answer within a few milliseconds.
   */
  maxYoungGenerationSizeMb?: number;
}

const ownedPorts = new Map<string, WorkerClient>();

export interface WorkerClientEvents {
  message: [FromWorker];
  exit: [number];
  error: [Error];
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class WorkerClient extends EventEmitter {
  private worker?: Worker;
  private portPath?: string;
  private readonly options: WorkerClientOptions;

  constructor(options: WorkerClientOptions = {}) {
    super();
    this.options = options;
  }

  get running(): boolean {
    return this.worker !== undefined;
  }

  /** Spawn the thread and wait for it to introduce itself. */
  async start(): Promise<void> {
    if (this.worker) throw new Error('worker already started');
    const worker = new Worker(this.options.workerPath ?? join(__dirname, 'worker.js'), {
      resourceLimits: { maxYoungGenerationSizeMb: this.options.maxYoungGenerationSizeMb ?? 32 },
    });
    this.worker = worker;

    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('the iNet box worker did not start in time')),
        READY_TIMEOUT_MS,
      );
      timer.unref?.();
      const onMessage = (m: FromWorker) => {
        if (m.type !== 'ready') return;
        clearTimeout(timer);
        worker.off('message', onMessage);
        try {
          assertProtocolVersion(m.protocolVersion);
          resolve();
        } catch (err) {
          reject(err as Error);
        }
      };
      worker.on('message', onMessage);
      worker.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    worker.on('message', (m: FromWorker) => this.emit('message', m));
    worker.on('error', (err) => this.emit('error', err));
    worker.on('exit', (code) => {
      this.worker = undefined;
      this.release();
      this.emit('exit', code);
    });

    try {
      await ready;
    } catch (err) {
      await this.terminate();
      throw err;
    }
  }

  send(message: ToWorker): void {
    if (!this.worker) throw new Error('worker is not running');
    this.worker.postMessage(message);
  }

  /** Open the bus in the worker; resolves on 'opened', rejects on a fatal error. */
  async open(options: WorkerOpenOptions): Promise<void> {
    const owner = ownedPorts.get(options.port);
    if (owner && owner !== this) {
      throw new Error(
        `${options.port} is already in use by another truma-inetbox node in this Node-RED`,
      );
    }
    ownedPorts.set(options.port, this);
    this.portPath = options.port;
    const outcome = new Promise<void>((resolve, reject) => {
      const onMessage = (m: FromWorker) => {
        if (m.type === 'opened') {
          this.off('message', onMessage);
          resolve();
        } else if (m.type === 'error' && m.fatal) {
          this.off('message', onMessage);
          reject(new Error(m.message));
        }
      };
      this.on('message', onMessage);
    });
    this.send({ type: 'open', options });
    try {
      await outcome;
    } catch (err) {
      this.release();
      throw err;
    }
  }

  /** Ask the worker to close the port and stop; terminate it if it does not say so in time. */
  async close(): Promise<void> {
    const worker = this.worker;
    if (!worker) return;
    const closed = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
      timer.unref?.();
      const onMessage = (m: FromWorker) => {
        if (m.type !== 'closed') return;
        clearTimeout(timer);
        this.off('message', onMessage);
        resolve();
      };
      this.on('message', onMessage);
    });
    try {
      worker.postMessage({ type: 'close' } satisfies ToWorker);
    } catch {
      // Already gone.
    }
    await closed;
    await this.terminate();
  }

  /** Stop the thread without ceremony. */
  async terminate(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    this.release();
    if (worker) await worker.terminate().catch(() => undefined);
  }

  private release(): void {
    if (this.portPath && ownedPorts.get(this.portPath) === this) ownedPorts.delete(this.portPath);
    this.portPath = undefined;
  }
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export declare interface WorkerClient {
  on<K extends keyof WorkerClientEvents>(
    event: K,
    listener: (...args: WorkerClientEvents[K]) => void,
  ): this;
  off<K extends keyof WorkerClientEvents>(
    event: K,
    listener: (...args: WorkerClientEvents[K]) => void,
  ): this;
  once<K extends keyof WorkerClientEvents>(
    event: K,
    listener: (...args: WorkerClientEvents[K]) => void,
  ): this;
  emit<K extends keyof WorkerClientEvents>(event: K, ...args: WorkerClientEvents[K]): boolean;
}

/**
 * The same core, run on the calling thread. For tests, which drive it with
 * fake ports and need no second thread, and for the CLI. Not for the node in
 * production: a flow that blocks the event loop would delay the answer to a
 * header, which is the whole reason the thread exists.
 */
export class LocalWorkerClient extends EventEmitter implements WorkerClientLike {
  private core?: WorkerCore;

  get running(): boolean {
    return this.core !== undefined;
  }

  async start(): Promise<void> {
    if (this.core) throw new Error('worker already started');
    this.core = new WorkerCore({ post: (m) => this.emit('message', m) });
  }

  async open(options: WorkerOpenOptions): Promise<void> {
    if (!this.core) throw new Error('worker is not running');
    await this.core.open(options);
  }

  send(message: ToWorker): void {
    const core = this.core;
    if (!core) throw new Error('worker is not running');
    core.handle(message).catch((err: unknown) => {
      this.emit('message', {
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
        fatal: message.type === 'open',
      } satisfies FromWorker);
    });
  }

  async close(): Promise<void> {
    const core = this.core;
    if (!core) return;
    this.core = undefined;
    await core.close('closed by the node');
    this.emit('exit', 0);
  }

  terminate(): Promise<void> {
    return this.close();
  }
}

let clientFactory: (() => WorkerClientLike) | undefined;

/** Test seam: replace how the node obtains its worker. */
export function setWorkerClientFactory(factory: (() => WorkerClientLike) | undefined): void {
  clientFactory = factory;
}

export function createWorkerClient(): WorkerClientLike {
  return clientFactory ? clientFactory() : new WorkerClient();
}
