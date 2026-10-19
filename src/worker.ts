/**
 * The worker thread entry point: binds a WorkerCore to the parent port.
 *
 * Kept to a few lines on purpose. Everything that can be tested lives in
 * worker-core.ts and runs in-process under the tests; this file only exists
 * so that the serial port and the slave's response path run on a thread of
 * their own, where no flow in Node-RED can delay the answer to a header.
 */

import { parentPort } from 'node:worker_threads';
import { WorkerCore } from './worker-core.js';
import type { ToWorker } from './worker-protocol.js';

if (!parentPort) throw new Error('worker.js must be run as a worker thread');
const port = parentPort;

const core = new WorkerCore({ post: (message) => port.postMessage(message) });

port.on('message', (message: ToWorker) => {
  core.handle(message).catch((err: unknown) => {
    const text = err instanceof Error ? err.message : String(err);
    // An open that failed is fatal to this worker: the node restarts it with
    // backoff. Anything else is reported and the worker carries on.
    port.postMessage({ type: 'error', message: text, fatal: message.type === 'open' });
  });
});

process.on('uncaughtException', (err) => {
  port.postMessage({ type: 'error', message: `worker crashed: ${err.message}`, fatal: true });
  void core.close('worker crashed').finally(() => process.exit(1));
});
