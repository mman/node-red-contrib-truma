/**
 * The real thread, once. Everything behavioural is covered in-process by
 * worker-core.test.ts; this only proves the thread plumbing - spawn, the
 * protocol handshake, a fatal open reported back, and a clean stop - against
 * the compiled worker, so it is skipped until `npm run build` has run.
 */
import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { WorkerClient } from '../src/worker-client.js';
import { PROTOCOL_VERSION, type FromWorker } from '../src/worker-protocol.js';

const WORKER = join(__dirname, '..', 'dist', 'worker.js');

describe.skipIf(!existsSync(WORKER))('the worker thread', () => {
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

  it('matches the protocol version it was built with', () => {
    expect(PROTOCOL_VERSION).toBe(2);
  });
});
