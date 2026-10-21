import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, type CliIO } from '../src/cli.js';
import { setPortFactory } from '../src/serial.js';
import { parseCapture } from '../src/capture/format.js';
import { fakePortFactory, type FakePortOptions } from './fake-port.js';
import { displayFrames, sessionBytes, wireFrame, wireHeader } from './session.js';
import { LIN_ID } from '../src/lin/pid.js';

/**
 * A bus with no iNet box on it, as measured on the real bus: the master polls,
 * the other slaves answer 0x3D under their own addresses (NAD 0x01 and 0x02),
 * and the data-pending poll goes unanswered because only a box answers that.
 */
function noInetboxFrames(): number[] {
  return [
    ...displayFrames(),
    ...wireFrame(LIN_ID.TP_MASTER_TO_SLAVE, [0x7f, 0x06, 0xb2, 0x00, 0x17, 0x46, 0x00, 0x1f]),
    ...wireFrame(LIN_ID.TP_SLAVE_TO_MASTER, [0x01, 0x06, 0xf2, 0x17, 0x46, 0x40, 0x03, 0x2b]),
    ...wireFrame(LIN_ID.TP_MASTER_TO_SLAVE, [0x7f, 0x06, 0xb2, 0x00, 0x17, 0x46, 0x00, 0x1f]),
    ...wireFrame(LIN_ID.TP_SLAVE_TO_MASTER, [0x02, 0x06, 0xf2, 0x01, 0x00, 0x00, 0x00, 0xff]),
    ...wireHeader(LIN_ID.DATA_PENDING),
  ];
}

afterEach(() => setPortFactory(undefined));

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

function usePorts(fake: FakePortOptions) {
  const made = fakePortFactory(fake);
  setPortFactory(made.factory);
  return made.ports;
}

const FIXTURES = join(__dirname, 'fixtures');
const tmp = () => mkdtempSync(join(tmpdir(), 'truma-cli-'));

describe('usage', () => {
  it('prints help and fails when given no command', async () => {
    const io = capture();
    expect(await runCli([], io)).toBe(2);
    expect(io.stdout).toContain('truma-lin <command>');
  });

  it('prints help and succeeds when asked for it', async () => {
    const io = capture();
    expect(await runCli(['--help'], io)).toBe(0);
    expect(io.stdout).toContain('Commands');
  });

  it('says the tool only ever reads', async () => {
    // The safety property deserves to be in the help text, not just the code.
    const io = capture();
    await runCli(['--help'], io);
    expect(io.stdout).toContain('only ever reads');
  });

  it('rejects an unknown command', async () => {
    const io = capture();
    expect(await runCli(['frobnicate'], io)).toBe(2);
    expect(io.stderr).toContain('unknown command');
  });

  it('rejects an unparseable option', async () => {
    const io = capture();
    expect(await runCli(['decode', '--nonsense'], io)).toBe(2);
  });

  it('rejects a bad --rechunk', async () => {
    const io = capture();
    expect(await runCli(['decode', 'x.lin', '--rechunk', 'sideways'], io)).toBe(2);
    expect(io.stderr).toContain('--rechunk');
  });
});

describe('decode', () => {
  it('needs a file', async () => {
    const io = capture();
    expect(await runCli(['decode'], io)).toBe(2);
    expect(io.stderr).toContain('needs a capture file');
  });

  it('produces an annotated listing of a full session', async () => {
    const io = capture();
    expect(await runCli(['decode', join(FIXTURES, 'session-full.lin')], io)).toBe(0);
    expect(io.stdout).toContain('Read by Identifier');
    expect(io.stdout).toContain('status buffer from CP Plus');
    expect(io.stdout).toContain('status buffer from iNet box');
    expect(io.stdout).toContain('target room        21.5°C');
    expect(io.stdout).toContain('iNet box present   yes');
  });

  it('decodes identically however the capture is re-chunked', async () => {
    // The property the whole capture format exists to make checkable. The
    // timestamps necessarily differ, so they are stripped before comparing.
    const strip = (text: string) =>
      text
        .split('\n')
        .map((line) => line.replace(/^ *[\d.]+ +/, '').replace(/ \+[\d.]+ms$/, ''))
        .join('\n');

    const reference = capture();
    await runCli(['decode', join(FIXTURES, 'session-full.lin')], reference);

    for (const rechunk of ['1', '2', '7', '64', 'random:1', 'random:77']) {
      const io = capture();
      await runCli(['decode', join(FIXTURES, 'session-full.lin'), '--rechunk', rechunk], io);
      expect(strip(io.stdout), `rechunk ${rechunk}`).toBe(strip(reference.stdout));
    }
  });

  it('decodes a byte-at-a-time capture the same as a normally chunked one', async () => {
    const strip = (text: string) => text.slice(text.indexOf('Settings (from status buffers)'));
    const normal = capture();
    const bytewise = capture();
    await runCli(['decode', join(FIXTURES, 'session-full.lin')], normal);
    await runCli(['decode', join(FIXTURES, 'session-full-bytewise.lin')], bytewise);
    expect(strip(bytewise.stdout)).toBe(strip(normal.stdout));
  });

  it('reports a checksum error with a non-zero exit code', async () => {
    const io = capture();
    expect(await runCli(['decode', join(FIXTURES, 'checksum-error-enhanced.lin')], io)).toBe(1);
    expect(io.stdout).toContain('CHECKSUM ERROR');
  });

  it('flags a status buffer whose own checksum is wrong', async () => {
    const io = capture();
    await runCli(['decode', join(FIXTURES, 'status-buffer-bad-checksum.lin')], io);
    expect(io.stdout).toMatch(/status buffer .*BAD, expected/);
  });

  it('says plainly when no settings were exchanged', async () => {
    const io = capture();
    await runCli(['decode', join(FIXTURES, 'display-only.lin')], io);
    expect(io.stdout).toContain('none seen - no status buffer was exchanged');
  });

  it('keeps an all-zero display payload rather than reading it as an unanswered header', async () => {
    const io = capture();
    await runCli(['decode', join(FIXTURES, 'display-all-zero.lin')], io);
    expect(io.stdout).not.toContain('(no answer)');
    expect(io.stdout.match(/display0|display1|display2/g)).toHaveLength(3);
  });

  it('reads the unanswered headers in the fixture modelled on the WomoLIN logs', async () => {
    const io = capture();
    await runCli(['decode', join(FIXTURES, 'unanswered-headers.lin')], io);
    expect(io.stdout.match(/\(no answer\)/g)).toHaveLength(5);
  });

  it('reports a message addressed to another slave as informational', async () => {
    const io = capture();
    expect(await runCli(['decode', join(FIXTURES, 'foreign-nad.lin')], io)).toBe(0);
    expect(io.stdout).toContain('not for us');
  });

  it('does not mistake 0x55 inside a payload for a sync byte', async () => {
    const io = capture();
    expect(await runCli(['decode', join(FIXTURES, 'false-sync-in-payload.lin')], io)).toBe(0);
    expect(io.stdout).not.toContain('CHECKSUM ERROR');
  });

  it('mentions bytes left unframed by a truncated capture', async () => {
    const io = capture();
    await runCli(['decode', join(FIXTURES, 'truncated-last-frame.lin')], io);
    expect(io.stderr).toContain('still unframed');
  });

  it('resynchronises past leading noise', async () => {
    const io = capture();
    await runCli(['decode', join(FIXTURES, 'noise-then-traffic.lin')], io);
    expect(io.stdout).toContain('discarded');
    expect(io.stdout.match(/display0|display1|display2/g)?.length).toBe(3);
  });

  it('can restrict the listing to one frame id', async () => {
    const io = capture();
    await runCli(['decode', join(FIXTURES, 'session-full.lin'), '--only', '0x20'], io);
    expect(io.stdout).toContain('display0');
    expect(io.stdout).not.toContain('tp-m→s');
  });

  it('can restrict the listing to a time window', async () => {
    const io = capture();
    await runCli(['decode', join(FIXTURES, 'session-full.lin'), '--from', '0', '--to', '50'], io);
    expect(io.stdout).toContain('Read by Identifier');
    expect(io.stdout).not.toContain('status buffer from');
  });

  it('emits JSON when asked', async () => {
    const io = capture();
    await runCli(['decode', join(FIXTURES, 'session-full.lin'), '--json'], io);
    const parsed = JSON.parse(io.stdout) as {
      state: { settings: { targetTempRoom: number } };
      stats: { frames: number };
    };
    expect(parsed.state.settings.targetTempRoom).toBe(21.5);
    expect(parsed.stats.frames).toBeGreaterThan(20);
  });

  it('names the file and line of a malformed capture', async () => {
    const dir = tmp();
    const path = join(dir, 'bad.lin');
    writeFileSync(path, '#!truma-capture 1\n0.0 < aa\nrubbish\n');
    const io = capture();
    expect(await runCli(['decode', path], io)).toBe(1);
    expect(io.stderr).toContain('bad.lin:3');
  });
});

describe('stats', () => {
  it('needs a file', async () => {
    const io = capture();
    expect(await runCli(['stats'], io)).toBe(2);
  });

  it('reports the bus shape and a summary', async () => {
    const io = capture();
    expect(await runCli(['stats', join(FIXTURES, 'session-full.lin')], io)).toBe(0);
    expect(io.stdout).toContain('Frames by id');
    expect(io.stdout).toContain('transport, slave to master');
    expect(io.stdout).toContain('Slave response latency');
    expect(io.stdout).toContain('summary: 21.0°C');
  });

  it('emits JSON including the latency figures that inform the timing decision', async () => {
    const io = capture();
    await runCli(['stats', join(FIXTURES, 'session-full.lin'), '--json'], io);
    const parsed = JSON.parse(io.stdout) as { latency: { count: number }; frames: number };
    expect(parsed.frames).toBeGreaterThan(20);
    expect(parsed.latency.count).toBeGreaterThan(0);
  });
});

describe('import', () => {
  const WOMOLIN = [
    '00000,025   61                                                        9634    Checksum ',
    '00000,126   3C  01  06  B8  40  03  00  00  FF      FC     classic    9615     ',
    '00000,279   3C  7F  06  B2  00  17  46  00  1F      4B     classic    9615     ',
    '',
  ].join('\n');

  it('needs a kind and a file', async () => {
    const io = capture();
    expect(await runCli(['import'], io)).toBe(2);
    expect(io.stderr).toContain('needs a kind');
  });

  it('rejects an unknown kind', async () => {
    const dir = tmp();
    const input = join(dir, 'in.log');
    writeFileSync(input, WOMOLIN);
    const io = capture();
    expect(await runCli(['import', 'carrierpigeon', input], io)).toBe(2);
    expect(io.stderr).toContain('unknown import kind');
  });

  it('converts a LIN-logger capture and confirms its checksums', async () => {
    const dir = tmp();
    const input = join(dir, 'in.log');
    const output = join(dir, 'out.lin');
    writeFileSync(input, WOMOLIN);
    const io = capture();
    expect(await runCli(['import', 'womolin', input, output, '--verify'], io)).toBe(0);
    expect(io.stderr).toContain('agree with the logger on all 2 frame(s)');

    const { events, header } = parseCapture(readFileSync(output, 'utf8'));
    expect(header.fields.source).toBe('womolin');
    expect(header.fields.note).toContain('post-framing');
    expect(events).toHaveLength(3);
  });

  it('reports a disagreement with the logger instead of hiding it', async () => {
    const dir = tmp();
    const input = join(dir, 'in.log');
    writeFileSync(input, WOMOLIN.replace('FC     classic', 'FD     classic'));
    const io = capture();
    await runCli(['import', 'womolin', input, join(dir, 'out.lin'), '--verify'], io);
    expect(io.stderr).toContain('logger said classic cs=fd, we say classic cs=fc');
  });

  it('converts an inetbox.py debug log and decodes it', async () => {
    const dir = tmp();
    const input = join(dir, 'truma.log');
    const output = join(dir, 'out.lin');
    writeFileSync(
      input,
      [
        'in < 00 55 20 1a 0b 0b 00 00 01 04 20 5f → processing',
        'in < 55 d8 → checking if answer required',
        'out > fe ff ff ff ff ff ff ff 28',
        '',
      ].join('\n'),
    );
    expect(await runCli(['import', 'pylog', input, output], capture())).toBe(0);

    const io = capture();
    await runCli(['decode', output], io);
    expect(io.stdout).toContain('data pending');
  });

  it('writes to stdout when given no output file', async () => {
    const dir = tmp();
    const input = join(dir, 'in.log');
    writeFileSync(input, WOMOLIN);
    const io = capture();
    await runCli(['import', 'womolin', input], io);
    expect(io.stdout).toContain('#!truma-capture 1');
  });
});

describe('trim', () => {
  it('needs both files', async () => {
    const io = capture();
    expect(await runCli(['trim', 'only-one.lin'], io)).toBe(2);
  });

  it('cuts a window and rebases the timestamps to zero', async () => {
    const dir = tmp();
    const output = join(dir, 'trimmed.lin');
    const io = capture();
    expect(
      await runCli(
        ['trim', join(FIXTURES, 'session-full.lin'), output, '--from', '100', '--to', '200'],
        io,
      ),
    ).toBe(0);

    const { events, header } = parseCapture(readFileSync(output, 'utf8'));
    expect(events.length).toBeGreaterThan(0);
    expect(events[0]!.tMs).toBe(0);
    expect(events.at(-1)!.tMs).toBeLessThanOrEqual(100);
    expect(header.fields.note).toContain('trimmed from');
  });
});

describe('probe', () => {
  it('calls a healthy bus healthy and reports the real iNet box answering on it', async () => {
    usePorts({ bytes: sessionBytes(), chunking: 8, intervalMs: 0 });
    const io = capture();
    expect(await runCli(['probe', '-p', '/dev/fake', '--seconds', '0.05'], io)).toBe(0);
    expect(io.stderr).toContain('VERDICT: healthy');
    expect(io.stderr).toContain('A real iNet box is answering on this bus');
  });

  /**
   * The bug this guards against: 0x3D answers from the other slaves were
   * counted as an iNet box, so a probe of a box-less bus warned the user off a
   * write that was safe - while the transmit guard, looking at the right
   * signals, happily went ahead. The two must agree.
   */
  it('reports no iNet box when only the other slaves answer 0x3D', async () => {
    usePorts({ bytes: noInetboxFrames(), chunking: 8, intervalMs: 0 });
    const io = capture();
    expect(await runCli(['probe', '-p', '/dev/fake', '--seconds', '0.05'], io)).toBe(0);
    expect(io.stderr).toContain('No iNet box is answering');
    expect(io.stderr).not.toContain('A real iNet box is answering');
  });

  /**
   * The same thing again, but on the bytes the real bus actually sent on
   * 2026-10-21 with no box fitted - the traffic that exposed the bug. The
   * hand-built case above can only prove the logic; this proves the logic
   * matches the bus.
   */
  it('reports no iNet box on real box-less traffic', async () => {
    usePorts({ fixture: 'bus-nobox-idle', chunking: 'as-recorded', intervalMs: 0 });
    const io = capture();
    expect(await runCli(['probe', '-p', '/dev/fake', '--seconds', '0.2', '--json'], io)).toBe(0);
    const report = JSON.parse(io.stdout) as {
      inetboxPresent: boolean;
      somethingIsAnswering: boolean;
      ids: string[];
    };
    expect(report.inetboxPresent).toBe(false);
    // The point of the fixture: other slaves do answer 0x3D, and the poll is
    // there to go unanswered. Without both, it would prove nothing.
    expect(report.somethingIsAnswering).toBe(true);
    expect(report.ids).toContain('0x18');
    expect(report.ids).toContain('0x3d');
  });

  it('reports no iNet box in --json too, while still seeing the other answers', async () => {
    usePorts({ bytes: noInetboxFrames(), chunking: 8, intervalMs: 0 });
    const io = capture();
    expect(await runCli(['probe', '-p', '/dev/fake', '--seconds', '0.05', '--json'], io)).toBe(0);
    const report = JSON.parse(io.stdout) as {
      inetboxPresent: boolean;
      somethingIsAnswering: boolean;
    };
    expect(report.inetboxPresent).toBe(false);
    expect(report.somethingIsAnswering).toBe(true);
  });

  it('says so when nothing at all arrives, and suggests why', async () => {
    usePorts({ bytes: [] });
    const io = capture();
    expect(await runCli(['probe', '-p', '/dev/fake', '--seconds', '0.05'], io)).toBe(1);
    expect(io.stderr).toContain('VERDICT: nothing arrived');
    expect(io.stderr).toContain('TX and RX');
  });

  it('blames the baud rate when bytes arrive but nothing frames', async () => {
    // What a wrong baud rate actually looks like: a steady stream of bytes
    // that never contains a valid sync-plus-identifier pair.
    usePorts({ bytes: new Array(200).fill(0x11) });
    const io = capture();
    expect(await runCli(['probe', '-p', '/dev/fake', '--seconds', '0.05'], io)).toBe(1);
    expect(io.stderr).toContain('none framed');
    expect(io.stderr).toContain('baud rate');
  });

  it('notes when no master poll was seen', async () => {
    usePorts({ bytes: displayFrames() });
    const io = capture();
    await runCli(['probe', '-p', '/dev/fake', '--seconds', '0.05'], io);
    expect(io.stderr).toContain('No 0x3C poll was seen');
    expect(io.stderr).toContain('No slave answered');
  });

  it('emits JSON when asked', async () => {
    usePorts({ bytes: sessionBytes(), chunking: 8 });
    const io = capture();
    await runCli(['probe', '-p', '/dev/fake', '--seconds', '0.05', '--json'], io);
    const parsed = JSON.parse(io.stdout) as { somethingIsAnswering: boolean; frames: number };
    expect(parsed.somethingIsAnswering).toBe(true);
    expect(parsed.frames).toBeGreaterThan(20);
  });

  it('reports a port that will not open', async () => {
    usePorts({ openError: new Error('ENOENT: no such file') });
    const io = capture();
    expect(await runCli(['probe', '-p', '/dev/nope', '--seconds', '0.05'], io)).toBe(1);
    expect(io.stderr).toContain('no such file');
  });
});

describe('capture', () => {
  it('needs an output file', async () => {
    const io = capture();
    expect(await runCli(['capture'], io)).toBe(2);
    expect(io.stderr).toContain('needs an output file');
  });

  it('records a capture that decodes back to the same values', async () => {
    // The round trip that matters: bytes off the bus, written to a file, read
    // back, and decoded to the settings the bus was carrying.
    usePorts({ bytes: sessionBytes(), chunking: 8, intervalMs: 0 });
    const dir = tmp();
    const path = join(dir, 'rec.lin');
    const io = capture();
    expect(
      await runCli(
        ['capture', path, '-p', '/dev/fake', '--seconds', '0.05', '--note', 'panel shows 21.5'],
        io,
      ),
    ).toBe(0);

    const { header } = parseCapture(readFileSync(path, 'utf8'));
    expect(header.fields.note).toBe('panel shows 21.5');
    expect(header.fields.mode).toBe('passive');
    expect(header.fields.port).toBe('/dev/fake');

    const decoded = capture();
    await runCli(['decode', path], decoded);
    expect(decoded.stdout).toContain('target room        21.5°C');
  });

  it('nudges the user to record what the panel showed', async () => {
    usePorts({ bytes: displayFrames(), intervalMs: 0 });
    const dir = tmp();
    const io = capture();
    await runCli(['capture', join(dir, 'rec.lin'), '-p', '/dev/fake', '--seconds', '0.05'], io);
    expect(io.stderr).toContain('--note');
  });

  it('fails when nothing could be framed', async () => {
    usePorts({ bytes: new Array(100).fill(0x11) });
    const dir = tmp();
    const io = capture();
    expect(
      await runCli(['capture', join(dir, 'rec.lin'), '-p', '/dev/fake', '--seconds', '0.05'], io),
    ).toBe(1);
    expect(io.stderr).toContain('no frames were decoded');
  });

  it('stops at the byte limit and says so in the file', async () => {
    usePorts({ bytes: sessionBytes(), chunking: 8, intervalMs: 0 });
    const dir = tmp();
    const path = join(dir, 'rec.lin');
    await runCli(
      ['capture', path, '-p', '/dev/fake', '--seconds', '0.05', '--max-bytes', '40'],
      capture(),
    );
    const text = readFileSync(path, 'utf8');
    expect(text).toContain('# truncated');
  });
});

describe('sniff', () => {
  it('prints an annotated listing live and a summary at the end', async () => {
    usePorts({ bytes: sessionBytes(), chunking: 8, intervalMs: 0 });
    const io = capture();
    expect(await runCli(['sniff', '-p', '/dev/fake', '--seconds', '0.05'], io)).toBe(0);
    expect(io.stdout).toContain('Read by Identifier');
    expect(io.stdout).toContain('target room        21.5°C');
  });
});

describe('regressions found by adversarial review', () => {
  it('does not destroy an existing capture when the port cannot be opened', async () => {
    // The file is the target of `capture`, and opening it truncates. Proving
    // the port works first is what keeps a typo in -p from erasing hours of
    // recording.
    const dir = tmp();
    const path = join(dir, 'precious.lin');
    const original = readFileSync(join(FIXTURES, 'real-idle-inetbox.lin'), 'utf8');
    writeFileSync(path, original);

    usePorts({ openError: new Error('ENOENT: no such file or directory') });
    const io = capture();
    expect(await runCli(['capture', path, '-p', '/dev/nope', '-s', '1'], io)).toBe(1);
    expect(io.stderr).toContain('intact');
    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  it('reports failure when an import converts nothing', async () => {
    // Exit 0 on a header-only output would tell a script the conversion worked.
    const dir = tmp();
    const input = join(dir, 'not-a-log.txt');
    writeFileSync(input, 'this is not a truma log at all\njust some prose\n');
    const io = capture();
    expect(await runCli(['import', 'pylog', input, join(dir, 'out.lin')], io)).toBe(1);
    expect(io.stderr).toContain('nothing was converted');
  });

  it('rejects an inverted time window instead of returning nothing', async () => {
    const io = capture();
    expect(
      await runCli(
        ['decode', join(FIXTURES, 'real-idle-inetbox.lin'), '--from', '5000', '--to', '1000'],
        io,
      ),
    ).toBe(1);
    expect(io.stderr).toMatch(/--from .* is after --to/);
  });

  it('rejects numeric options that are not usable numbers', async () => {
    for (const args of [
      ['capture', 'x.lin', '-s', 'abc'],
      ['capture', 'x.lin', '-b', 'abc'],
      ['capture', 'x.lin', '--max-bytes', '0'],
      // Large enough to overflow a 32-bit timer, which would fire immediately.
      ['capture', 'x.lin', '-s', '3000000'],
    ]) {
      const io = capture();
      expect(await runCli(args, io), args.join(' ')).toBe(2);
      expect(io.stderr).toMatch(/wants a positive number/);
    }
  });
});

describe('time windows', () => {
  it('refuses a --from or --to that is not a number rather than returning nothing', async () => {
    // `--from abc` used to parse to NaN, filter out every event, and exit 0
    // with an empty listing - indistinguishable from a genuinely empty window.
    for (const args of [
      ['decode', join(FIXTURES, 'real-idle-inetbox.lin'), '--from', 'abc'],
      ['decode', join(FIXTURES, 'real-idle-inetbox.lin'), '--to', 'NaN'],
      ['decode', join(FIXTURES, 'real-idle-inetbox.lin'), '--from=-5'],
    ]) {
      const io = capture();
      expect(await runCli(args, io), args.join(' ')).toBe(2);
      expect(io.stderr).toMatch(/--(from|to) wants a number/);
    }
  });

  it('accepts zero as a start', async () => {
    const io = capture();
    expect(
      await runCli(['stats', join(FIXTURES, 'real-idle-inetbox.lin'), '--from', '0'], io),
    ).toBe(0);
  });
});
