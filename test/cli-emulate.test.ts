import { afterEach, describe, expect, it } from 'vitest';
import { runCli, type CliIO } from '../src/cli.js';
import { setPortFactory } from '../src/serial.js';
import { setWritablePortFactory } from '../src/serial-tx.js';
import { LIN_ID } from '../src/lin/pid.js';
import { fakePortFactory, fakeWritablePortFactory } from './fake-port.js';
import { displayFrames, wireHeader } from './session.js';

afterEach(() => {
  setPortFactory(undefined);
  setWritablePortFactory(undefined);
});

function capture(): CliIO & { stdout: string; stderr: string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    get stdout() {
      return out.join('\n');
    },
    get stderr() {
      return err.join('\n');
    },
  };
}

/** An idle bus with one data-pending poll in it. */
const BUS = [...displayFrames(), ...wireHeader(LIN_ID.DATA_PENDING), ...displayFrames()];

describe('truma-lin emulate', () => {
  it('refuses active mode without the confirmation flag, before touching the port', async () => {
    const io = capture();
    const ports = fakeWritablePortFactory({ bytes: BUS });
    setWritablePortFactory(ports.factory);
    expect(await runCli(['emulate', '--mode', 'active', '-s', '0.1'], io)).toBe(2);
    expect(io.stderr).toContain('--i-removed-the-inetbox');
    expect(ports.ports).toHaveLength(0);
  });

  it('refuses a write outside active mode', async () => {
    const io = capture();
    expect(
      await runCli(
        ['emulate', '--mode', 'dry-run', '--write', '{"heating":{"mode":"eco"}}', '-s', '0.1'],
        io,
      ),
    ).toBe(2);
    expect(io.stderr).toContain('need --mode active');
    expect(
      await runCli(['emulate', '--mode', 'dry-run', '--write', 'not json', '-s', '0.1'], io),
    ).toBe(2);
  });

  it('refuses a write it does not understand, naming the field', async () => {
    const io = capture();
    expect(
      await runCli(
        ['emulate', '--mode', 'dry-run', '--write', '{"heatingMode":"eco"}', '-s', '0.1'],
        io,
      ),
    ).toBe(2);
    expect(io.stderr).toContain('--write: unknown field(s) heatingMode');
  });

  it('rejects an unknown mode or duties value', async () => {
    const io = capture();
    expect(await runCli(['emulate', '--mode', 'loud'], io)).toBe(2);
    expect(io.stderr).toContain('--mode wants');
    expect(await runCli(['emulate', '--duties', '3c'], io)).toBe(2);
    expect(io.stderr).toContain('--duties wants');
  });

  it('in dry-run, reports what it would send and writes nothing', async () => {
    const io = capture();
    const ports = fakeWritablePortFactory({ bytes: BUS, chunking: 8, intervalMs: 1 });
    setWritablePortFactory(ports.factory);
    expect(await runCli(['emulate', '--mode', 'dry-run', '-s', '0.3'], io)).toBe(0);
    expect(io.stderr).toContain('opened in dry-run mode');
    expect(io.stderr).toContain('would answer 0x18 with fe ff ff ff ff ff ff ff 28');
    expect(io.stderr).toContain('guard listening');
    expect(ports.ports[0]!.written).toEqual([]);
    expect(ports.ports[0]!.isOpen).toBe(false);
  });

  it('in passive mode, opens the read-only port and never consults the writable one', async () => {
    const io = capture();
    const ro = fakePortFactory({ bytes: BUS, chunking: 8, intervalMs: 1 });
    const rw = fakeWritablePortFactory({ bytes: BUS });
    setPortFactory(ro.factory);
    setWritablePortFactory(rw.factory);
    expect(await runCli(['emulate', '-s', '0.3'], io)).toBe(0);
    expect(ro.ports).toHaveLength(1);
    expect(rw.ports).toHaveLength(0);
    expect(io.stderr).not.toContain('would answer');
  });
});
