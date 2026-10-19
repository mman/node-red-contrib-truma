import { describe, expect, it } from 'vitest';
import { FakeWritablePort } from './fake-port.js';
import { hex, toHex } from './helpers.js';

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

describe('FakeWritablePort', () => {
  it('echoes what is written back on the receive side, as a single-wire bus does', async () => {
    const port = new FakeWritablePort({ path: '/dev/fake' }, {});
    const received: string[] = [];
    port.on('data', (d: Buffer) => received.push(toHex(Uint8Array.from(d))));
    await new Promise<void>((resolve) => port.open(() => resolve()));
    expect(port.write(hex('fe ff ff ff ff ff ff ff 28'))).toBe(true);
    await settle();
    expect(received).toEqual(['fe ff ff ff ff ff ff ff 28']);
    expect(port.written.map(toHex)).toEqual(['fe ff ff ff ff ff ff ff 28']);
  });

  it('can corrupt the echo, as a collision would', async () => {
    const port = new FakeWritablePort({ path: '/dev/fake' }, { corruptEchoByte: 0 });
    const received: string[] = [];
    port.on('data', (d: Buffer) => received.push(toHex(Uint8Array.from(d))));
    await new Promise<void>((resolve) => port.open(() => resolve()));
    port.write(hex('fe ff'));
    await settle();
    expect(received).toEqual(['01 ff']);
  });

  it('can swallow the echo, as an unwired TX pin would', async () => {
    const port = new FakeWritablePort({ path: '/dev/fake' }, { dropEcho: true });
    const received: string[] = [];
    port.on('data', (d: Buffer) => received.push(toHex(Uint8Array.from(d))));
    await new Promise<void>((resolve) => port.open(() => resolve()));
    port.write(hex('fe ff'));
    await settle();
    expect(received).toEqual([]);
    expect(port.written).toHaveLength(1);
  });

  it('delays the echo when asked, and drops it if closed meanwhile', async () => {
    const port = new FakeWritablePort({ path: '/dev/fake' }, { echoDelayMs: 20 });
    const received: string[] = [];
    port.on('data', (d: Buffer) => received.push(toHex(Uint8Array.from(d))));
    await new Promise<void>((resolve) => port.open(() => resolve()));
    port.write(hex('01'));
    await settle();
    expect(received).toEqual([]);
    await new Promise((r) => setTimeout(r, 30));
    expect(received).toEqual(['01']);
    port.write(hex('02'));
    port.close();
    await new Promise((r) => setTimeout(r, 30));
    expect(received).toEqual(['01']);
  });

  it('refuses to write while closed', () => {
    const port = new FakeWritablePort({ path: '/dev/fake' }, {});
    let error: Error | null | undefined;
    expect(port.write(hex('01'), (e) => (error = e))).toBe(false);
    expect(error?.message).toMatch(/not open/);
  });
});
