/**
 * The real worker process, once. Everything behavioural is covered in-process
 * by worker-core.test.ts; this proves the process plumbing - fork, the
 * protocol handshake, a fatal open reported back, a clean stop - against the
 * compiled worker, so it is skipped until `npm run build` has run.
 *
 * And one thing more, which the thread-based worker would have failed and
 * which no fake port can show: bytes actually arriving on a real device in
 * the worker. The serial binding polls on the process-default libuv loop, so
 * only a device it can poll proves that the worker's reads reach its own
 * loop. A pseudo-terminal pair from Python stands in for the UART: the test
 * writes display frames to the master, the worker opens the slave.
 */
import { describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { WorkerClient } from '../src/worker-client.js';
import { PROTOCOL_VERSION, type FromWorker } from '../src/worker-protocol.js';
import { displayFrames } from './session.js';
import { toHex } from './helpers.js';

const WORKER = join(__dirname, '..', 'dist', 'worker.js');
const PYTHON = spawnSync('python3', ['-c', 'import pty'], { encoding: 'utf8' }).status === 0;

/** A pty whose master is fed the given bytes every 100 ms; resolves with the slave's path. */
function ptyFeeder(bytes: Uint8Array): Promise<{ path: string; stop: () => void }> {
  const script = [
    'import os, pty, sys, time',
    'm, s = pty.openpty()',
    'print(os.ttyname(s), flush=True)',
    `data = bytes.fromhex("${toHex(bytes).replace(/ /g, '')}")`,
    'while True:',
    '    os.write(m, data)',
    '    time.sleep(0.1)',
  ].join('\n');
  const child = spawn('python3', ['-u', '-c', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
      const line = out.split('\n')[0];
      if (out.includes('\n') && line) resolve({ path: line.trim(), stop: () => child.kill() });
    });
    child.once('exit', (code) => reject(new Error(`pty feeder exited early (${code})`)));
  });
}

describe.skipIf(!existsSync(WORKER))('the worker process', () => {
  it('starts, speaks the protocol, reports a port it cannot open, and stops', async () => {
    const client = new WorkerClient({ workerPath: WORKER });
    const messages: FromWorker[] = [];
    client.on('message', (m) => messages.push(m));
    await client.start();
    expect(client.running).toBe(true);

    await expect(
      client.open({ port: '/dev/truma-does-not-exist', baud: 9600, mode: 'passive' }),
    ).rejects.toThrow(/truma-does-not-exist|No such file|cannot open|ENOENT/i);

    const exited = new Promise<number>((resolve) => client.on('exit', resolve));
    await client.close();
    expect(client.running).toBe(false);
    await exited;
    expect(messages.some((m) => m.type === 'error' && m.fatal)).toBe(true);
  }, 20_000);

  it('refuses a second client on the same port in this process', async () => {
    const a = new WorkerClient({ workerPath: WORKER });
    const b = new WorkerClient({ workerPath: WORKER });
    await a.start();
    await b.start();
    // a's open fails on the device, but it holds the registry entry while trying.
    const first = a
      .open({ port: '/dev/truma-shared', baud: 9600, mode: 'passive' })
      .catch(() => undefined);
    await expect(
      b.open({ port: '/dev/truma-shared', baud: 9600, mode: 'passive' }),
    ).rejects.toThrow(/already in use/);
    await first;
    await a.close();
    await b.close();
  }, 20_000);

  it.skipIf(!PYTHON)(
    'reads a real device and reports state - the binding polls on the process loop',
    async () => {
      const feeder = await ptyFeeder(Uint8Array.from(displayFrames()));
      const client = new WorkerClient({ workerPath: WORKER });
      const messages: FromWorker[] = [];
      client.on('message', (m) => messages.push(m));
      try {
        await client.start();
        await client.open({ port: feeder.path, baud: 9600, mode: 'passive', stateIntervalMs: 0 });
        const deadline = Date.now() + 8_000;
        let state: Extract<FromWorker, { type: 'state' }> | undefined;
        while (!state && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
          state = messages.find(
            (m): m is Extract<FromWorker, { type: 'state' }> =>
              m.type === 'state' && m.state.display.voltage !== null,
          );
        }
        expect(state, 'a state with the display frames decoded').toBeDefined();
        expect(state!.state.display.voltage).toBe(13.3);
        // Structured clone across the channel: a Uint8Array stays a Uint8Array.
        client.send({ type: 'get-state' });
        await client.close();
      } finally {
        feeder.stop();
        await client.terminate();
      }
    },
    30_000,
  );

  it('matches the protocol version it was built with', () => {
    expect(PROTOCOL_VERSION).toBe(2);
  });
});
