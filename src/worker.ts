/**
 * The worker process entry point: binds a WorkerCore to the IPC channel of
 * the process that forked it.
 *
 * Kept to a few lines on purpose. Everything that can be tested lives in
 * worker-core.ts and runs in-process under the tests; this file only exists
 * so that the serial port and the slave's response path run in a process of
 * their own, where no flow in Node-RED can delay the answer to a header.
 *
 * A process rather than a worker thread, and that is not a preference: the
 * serial port's native binding polls the device on the process-default libuv
 * loop (`uv_poll_init(uv_default_loop(), …)` in bindings-cpp's poller), so on
 * a worker thread its read callbacks land on the main thread's loop, V8 finds
 * itself entered without a lock, and aborts the whole of Node-RED. Found the
 * hard way, on the first deploy. A process also has its own heap, and a crash
 * in it takes nothing else down.
 */

import { WorkerCore } from './worker-core.js';
import type { FromWorker, ToWorker } from './worker-protocol.js';

if (typeof process.send !== 'function') {
  throw new Error('worker.js must be run as a child process with an IPC channel');
}

const post = (message: FromWorker): void => {
  try {
    process.send!(message);
  } catch {
    // The channel is gone: the parent has exited or disconnected. The
    // 'disconnect' handler below is already shutting us down.
  }
};

const core = new WorkerCore({ post });

process.on('message', (message: ToWorker) => {
  core.handle(message).catch((err: unknown) => {
    const text = err instanceof Error ? err.message : String(err);
    // An open that failed is fatal to this worker: the node restarts it with
    // backoff. Anything else is reported and the worker carries on.
    post({ type: 'error', message: text, fatal: message.type === 'open' });
  });
});

// The parent closed the channel without asking us to close: it is gone, or
// terminating us. Release the port and leave rather than linger as an orphan
// holding the device.
process.on('disconnect', () => {
  void core.close('the node went away').finally(() => process.exit(0));
});

process.on('uncaughtException', (err) => {
  post({ type: 'error', message: `worker crashed: ${err.message}`, fatal: true });
  void core.close('worker crashed').finally(() => process.exit(1));
});
