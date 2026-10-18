#!/usr/bin/env node
/**
 * `truma-lin` - watch a Truma LIN bus, record it, and read the recordings back.
 *
 * Receive-only throughout. The transport this uses has no way to write (see
 * serial.ts), which matters because a real iNet box may be on the bus and a
 * second device answering its node address would corrupt frames.
 *
 * Everything here is composition: the framing, decoding and statistics all come
 * from the same modules the Node-RED node uses, so what this prints is what the
 * node sees.
 */

import { parseArgs } from 'node:util';
import { CaptureStats, renderStats } from './stats.js';
import { CaptureWriter } from './capture/writer.js';
import { LinBus } from './bus.js';
import { LIN_BAUD_RATE, createPort, listPorts } from './serial.js';
import { formatCapture, type CaptureEvent } from './capture/format.js';
import { readCapture } from './capture/reader.js';
import { importPylog } from './capture/import-pylog.js';
import { importWomolin } from './capture/import-womolin.js';
import { replay, type Rechunk } from './replay.js';
import { renderLinEvent, renderState, renderTrumaEvent } from './render.js';
import { applyEvents, emptyState, summarise } from './truma/state.js';
import { KNOWN_IDS, LIN_ID } from './lin/pid.js';

export interface CliIO {
  out(line: string): void;
  err(line: string): void;
}

const consoleIO: CliIO = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

const USAGE = `truma-lin - observe a Truma CP Plus LIN bus

Usage: truma-lin <command> [options]

Commands
  probe                     Check a port for about thirty seconds and report a verdict
  capture <file.lin>        Record raw traffic to a capture file
  sniff                     Record nothing; decode and print live
  decode <file.lin>         Replay a capture and print an annotated listing
  stats <file.lin>          Replay a capture and print statistics
  import <kind> <in> [out]  Convert a foreign log; kind is "pylog" or "womolin"
  trim <in> <out>           Cut a time window out of a capture
  ports                     List the serial ports this system can see

Common options
  -p, --port <path>         Serial device (default /dev/serial0)
  -b, --baud <rate>         Baud rate (default ${LIN_BAUD_RATE}; do not change without reason)
  -s, --seconds <n>         How long to record or probe
      --max-bytes <n>       Stop recording after this many bytes
      --note <text>         Record a note in the capture header; say what the panel showed
      --json                Machine-readable output where supported
      --rechunk <n|random>  Re-split a replayed capture, to prove framing is
                            independent of how the bytes arrived
      --from <ms> --to <ms> Restrict a replay or trim to a time window
      --only <id>           Restrict a listing to one frame id, e.g. 0x3d
      --quiet               Suppress progress on stderr
      --verify              Report where an imported log disagrees with us

Safety: this tool only ever reads. If a real iNet box is on the bus, leave the
transceiver's TX pin unconnected as well.
`;

type Options = {
  port: string;
  baud: number;
  seconds?: number;
  maxBytes?: number;
  note?: string;
  json: boolean;
  rechunk?: Rechunk;
  from?: number;
  to?: number;
  only?: number;
  quiet: boolean;
  verify: boolean;
};

function parseRechunk(value: string | undefined): Rechunk | undefined {
  if (value === undefined) return undefined;
  if (value === 'random') return { mode: 'random', seed: 1 };
  const seeded = /^random:(\d+)$/.exec(value);
  if (seeded) return { mode: 'random', seed: Number(seeded[1]) };
  const size = Number.parseInt(value, 10);
  if (!Number.isFinite(size) || size < 1)
    throw new Error(`--rechunk wants a size or "random", got "${value}"`);
  return { mode: 'fixed', size };
}

function parseId(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  // Always hexadecimal: parseInt with radix 16 accepts a "0x" prefix as well
  // as a bare "3d", and a frame id is only ever written in hex.
  const id = Number.parseInt(value, 16);
  if (!Number.isFinite(id)) throw new Error(`--only wants a frame id such as 0x3d, got "${value}"`);
  return id & 0x3f;
}

export async function runCli(argv: string[], io: CliIO = consoleIO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        port: { type: 'string', short: 'p' },
        baud: { type: 'string', short: 'b' },
        seconds: { type: 'string', short: 's' },
        'max-bytes': { type: 'string' },
        note: { type: 'string' },
        json: { type: 'boolean', default: false },
        rechunk: { type: 'string' },
        from: { type: 'string' },
        to: { type: 'string' },
        only: { type: 'string' },
        quiet: { type: 'boolean', default: false },
        verify: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    io.err('');
    io.err(USAGE);
    return 2;
  }

  const { values, positionals } = parsed;
  const command = positionals[0];

  if (values.help || command === undefined || command === 'help') {
    io.out(USAGE);
    return command === undefined && !values.help ? 2 : 0;
  }

  /** Parse a numeric option, refusing anything that is not a usable number. */
  const positive = (raw: string | undefined, name: string, max = Number.MAX_SAFE_INTEGER) => {
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || value > max) {
      throw new Error(`${name} wants a positive number, got "${raw}"`);
    }
    return value;
  };

  /** Parse a millisecond offset: any finite non-negative number, including 0. */
  const millis = (raw: string | undefined, name: string) => {
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`${name} wants a number of milliseconds, got "${raw}"`);
    }
    return value;
  };

  let options: Options;
  try {
    options = {
      port: values.port ?? '/dev/serial0',
      baud: positive(values.baud, '--baud') ?? LIN_BAUD_RATE,
      // Capped so the value still fits a timer; beyond that setTimeout
      // overflows and fires immediately, which looks like an instant failure.
      seconds: positive(values.seconds, '--seconds', 2_000_000),
      maxBytes: positive(values['max-bytes'], '--max-bytes'),
      note: values.note,
      json: values.json,
      rechunk: parseRechunk(values.rechunk),
      // Milliseconds; zero is a legitimate start, so not `positive`. A value
      // that is not a number must be refused rather than parsed to NaN, which
      // would filter out every event and report an empty capture with exit 0.
      from: millis(values.from, '--from'),
      to: millis(values.to, '--to'),
      only: parseId(values.only),
      quiet: values.quiet,
      verify: values.verify,
    };
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 2;
  }

  try {
    switch (command) {
      case 'ports':
        return await cmdPorts(io);
      case 'probe':
        return await cmdProbe(options, io);
      case 'capture':
        return await cmdCapture(positionals[1], options, io);
      case 'sniff':
        return await cmdSniff(options, io);
      case 'decode':
        return await cmdDecode(positionals[1], options, io);
      case 'stats':
        return await cmdStats(positionals[1], options, io);
      case 'import':
        return await cmdImport(positionals[1], positionals[2], positionals[3], options, io);
      case 'trim':
        return await cmdTrim(positionals[1], positionals[2], options, io);
      default:
        io.err(`unknown command "${command}"`);
        io.err('');
        io.err(USAGE);
        return 2;
    }
  } catch (err) {
    io.err(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

async function cmdPorts(io: CliIO): Promise<number> {
  const ports = await listPorts();
  if (ports.length === 0) {
    io.out('no serial ports found');
    return 1;
  }
  for (const port of ports) {
    io.out(`${port.path}${port.manufacturer ? `  (${port.manufacturer})` : ''}`);
  }
  return 0;
}

/** Open the bus, run for `seconds`, and hand each event to the callbacks. */
async function withBus(
  options: Options,
  io: CliIO,
  seconds: number,
  handlers: {
    onChunk?: (bytes: Uint8Array, tMs: number) => void;
    onEvents?: (bus: LinBus) => void;
  },
): Promise<LinBus> {
  const bus = new LinBus({ path: options.port, baudRate: options.baud, lowLatency: true });

  bus.on('error', (err) => io.err(`serial error: ${err.message}`));
  bus.on('close', () => io.err('serial port closed unexpectedly'));
  bus.on('silence', ({ forMs, recovered }) => {
    if (options.quiet) return;
    io.err(
      recovered
        ? `data resumed after ${(forMs / 1000).toFixed(1)}s of silence`
        : `no data for ${(forMs / 1000).toFixed(1)}s - check wiring, baud rate and that nothing else holds the port`,
    );
  });
  bus.on('discarded', ({ bytes, runs, windowMs }) => {
    if (options.quiet) return;
    io.err(
      `${bytes} byte(s) in ${runs} run(s) could not be framed in the last ${(windowMs / 1000).toFixed(0)}s` +
        ' - a wrong baud rate looks exactly like this',
    );
  });
  if (handlers.onChunk) bus.on('chunk', handlers.onChunk);
  handlers.onEvents?.(bus);

  await bus.open();

  await new Promise<void>((resolve) => {
    const stop = () => {
      clearTimeout(timer);
      process.off('SIGINT', stop);
      resolve();
    };
    const timer = setTimeout(stop, seconds * 1000);
    process.once('SIGINT', stop);
  });

  await bus.close();
  return bus;
}

/**
 * Default probe duration.
 *
 * Thirty seconds rather than ten, because an idle CP Plus is not continuously
 * chatty: a real bus was measured running roughly seven seconds of traffic
 * followed by a ten-second hole, on a cycle of about seventeen seconds. A
 * ten-second probe can therefore land entirely inside a hole and report a
 * wiring fault on a perfectly healthy bus, sending the user hunting a problem
 * that is not there. Thirty seconds spans the whole cycle with margin.
 */
const PROBE_SECONDS = 30;

async function cmdProbe(options: Options, io: CliIO): Promise<number> {
  const seconds = options.seconds ?? PROBE_SECONDS;
  io.err(`probing ${options.port} at ${options.baud} baud for ${seconds}s...`);

  const stats = new CaptureStats();
  let bytes = 0;
  let answered = 0;

  const bus = await withBus(options, io, seconds, {
    onChunk: (chunk) => {
      bytes += chunk.length;
    },
    onEvents: (b) => {
      b.on('lin', (events) => {
        stats.pushLin(events);
        for (const event of events) {
          // A frame on an id a slave publishes means something out there is
          // answering - which, before going anywhere near transmitting, is the
          // single most important thing to know.
          if (
            event.kind === 'frame' &&
            (event.id === LIN_ID.TP_SLAVE_TO_MASTER || event.id === LIN_ID.DATA_PENDING)
          ) {
            answered += 1;
          }
        }
      });
      b.on('truma', (events) => stats.pushTruma(events));
    },
  });
  void bus;

  const ids = [...stats.byId.keys()].sort((a, b) => a - b);
  const unknownIds = ids.filter((id) => !KNOWN_IDS.includes(id));
  const sawMasterPoll = ids.includes(LIN_ID.TP_MASTER_TO_SLAVE);
  const errorRate = stats.checksumErrorRate ?? 0;

  if (options.json) {
    io.out(
      JSON.stringify(
        {
          port: options.port,
          baud: options.baud,
          seconds,
          bytes,
          frames: stats.framesTotal,
          unanswered: stats.unansweredTotal,
          discardedBytes: stats.bytesDiscarded,
          checksumErrorRate: errorRate,
          ids: ids.map((id) => `0x${id.toString(16)}`),
          somethingIsAnswering: answered > 0,
          sawMasterPoll,
        },
        null,
        2,
      ),
    );
  } else {
    io.out(renderStats(stats));
    io.out('');
    io.out(`bytes received: ${bytes}`);
  }

  // One plain verdict, and an exit code a script can use.
  if (bytes === 0) {
    io.err('');
    io.err(
      `VERDICT: nothing arrived in ${seconds}s. An idle CP Plus does go quiet for ten seconds at` +
        ' a time, so try a longer -s first; past about thirty seconds of complete silence,' +
        ' suspect the hardware.',
    );
    io.err(
      'Check the transceiver power and wiring, that TX and RX are not swapped, and that nothing' +
        ' else is holding the port - a second reader on the same device splits the byte stream,' +
        ' and an orphaned one is easy to miss (lsof /dev/serial0).',
    );
    return 1;
  }
  if (stats.framesTotal === 0) {
    io.err('');
    io.err(
      `VERDICT: ${bytes} bytes arrived but none framed. The baud rate is the usual cause;` +
        ` ${options.baud} was used here.`,
    );
    return 1;
  }
  if (errorRate > 0.05) {
    io.err('');
    io.err(
      `VERDICT: framing works but ${(errorRate * 100).toFixed(1)}% of frames fail their checksum.` +
        ' Suspect a marginal transceiver, a ground problem, or a second master.',
    );
    return 1;
  }

  io.err('');
  io.err(
    `VERDICT: healthy. ${stats.framesTotal} frames, ${(errorRate * 100).toFixed(2)}% checksum errors,` +
      ` ids ${ids.map((id) => `0x${id.toString(16)}`).join(' ')}.` +
      (unknownIds.length
        ? ` Unknown ids seen: ${unknownIds.map((i) => `0x${i.toString(16)}`).join(' ')}.`
        : ''),
  );
  io.err(
    answered > 0
      ? 'Something on the bus is answering as a slave - most likely a real iNet box. Keep this' +
          ' tool read-only and do not let anything transmit while it is there.'
      : 'No slave answered. Settings buffers only appear once something acts as the iNet box,' +
          ' so a capture now will show display frames and unanswered polls only.',
  );
  if (!sawMasterPoll) {
    io.err('No 0x3C poll was seen: the CP Plus may be idle, or not configured for an iNet box.');
  }
  return 0;
}

async function cmdCapture(path: string | undefined, options: Options, io: CliIO): Promise<number> {
  if (!path) {
    io.err('capture needs an output file: truma-lin capture my-capture.lin');
    return 2;
  }
  const seconds = options.seconds ?? 60;

  // Opening the writer truncates the target, so prove the port works first.
  // Otherwise a typo in -p, or inetbox.py already holding the device, destroys
  // whatever capture the file used to contain.
  const probePort = createPort({ path: options.port, baudRate: options.baud, lowLatency: true });
  try {
    await new Promise<void>((resolve, reject) => {
      probePort.open((err) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    io.err(`cannot open ${options.port}: ${err instanceof Error ? err.message : err}`);
    io.err('nothing was written, so any existing capture at that path is intact');
    return 1;
  }
  await new Promise<void>((resolve) => probePort.close(() => resolve()));

  const writer = new CaptureWriter({
    path,
    maxBytes: options.maxBytes,
    onError: (err) => io.err(`capture failed: ${err.message}`),
    fields: {
      port: options.port,
      baud: options.baud,
      mode: 'passive',
      started: new Date().toISOString(),
      clock: 'hrtime-monotonic, ms since started',
      tool: `node-red-contrib-truma, node ${process.version}, ${process.platform}-${process.arch}`,
      note: options.note,
    },
  });

  io.err(`recording ${options.port} to ${path} for ${seconds}s (Ctrl-C to stop early)...`);
  if (!options.note) {
    io.err(
      'tip: pass --note "what the CP Plus panel shows right now" - without it a capture cannot be' +
        ' checked against reality later.',
    );
  }

  const stats = new CaptureStats();
  const bus = await withBus(options, io, seconds, {
    onChunk: (bytes, tMs) => writer.write({ kind: 'rx', tMs, bytes }),
    onEvents: (b) => {
      b.on('lin', (events) => stats.pushLin(events));
      b.on('truma', (events) => stats.pushTruma(events));
      b.on('silence', ({ forMs, recovered }) =>
        writer.note(
          b.elapsedMs(),
          `${recovered ? 'resumed after' : 'silence'} ${(forMs / 1000).toFixed(1)}s`,
        ),
      );
    },
  });
  void bus;
  await writer.close();

  io.err('');
  io.out(renderStats(stats));
  io.err('');
  io.err(
    `wrote ${writer.bytesRecorded} bytes of traffic to ${path}` +
      (writer.truncated ? ' (stopped at the byte limit)' : ''),
  );
  if (stats.framesTotal === 0) {
    io.err('no frames were decoded - run `truma-lin probe` to find out why');
    return 1;
  }
  return 0;
}

async function cmdSniff(options: Options, io: CliIO): Promise<number> {
  const seconds = options.seconds ?? 3600;
  io.err(`watching ${options.port} (Ctrl-C to stop)...`);
  let state = emptyState();

  const bus = await withBus(options, io, seconds, {
    onEvents: (b) => {
      b.on('lin', (events) => {
        for (const event of events) {
          if (
            options.only !== undefined &&
            event.kind !== 'discarded' &&
            event.id !== options.only
          ) {
            continue;
          }
          io.out(renderLinEvent(event));
        }
      });
      b.on('truma', (events) => {
        state = applyEvents(state, events);
        for (const event of events) for (const line of renderTrumaEvent(event)) io.out(line);
      });
    },
  });
  void bus;

  io.err('');
  io.out(renderState(state));
  return 0;
}

/** Load a capture and apply the --from/--to window. */
async function loadWindowed(path: string, options: Options): Promise<CaptureEvent[]> {
  if (options.from !== undefined && options.to !== undefined && options.from > options.to) {
    throw new Error(`--from ${options.from} is after --to ${options.to}`);
  }
  const { events } = await readCapture(path);
  return events.filter(
    (e) =>
      (options.from === undefined || e.tMs >= options.from) &&
      (options.to === undefined || e.tMs <= options.to),
  );
}

async function cmdDecode(path: string | undefined, options: Options, io: CliIO): Promise<number> {
  if (!path) {
    io.err('decode needs a capture file');
    return 2;
  }
  const events = await loadWindowed(path, options);

  if (options.json) {
    const result = replay(events, { rechunk: options.rechunk });
    io.out(
      JSON.stringify(
        {
          events: result.trumaEvents,
          state: result.state,
          stats: {
            frames: result.stats.framesTotal,
            checksumBad: result.stats.checksumBad,
            unanswered: result.stats.unansweredTotal,
            discardedBytes: result.stats.bytesDiscarded,
          },
        },
        (_key, value) => (value instanceof Uint8Array ? Array.from(value) : value),
        2,
      ),
    );
    return 0;
  }

  const result = replay(events, {
    rechunk: options.rechunk,
    onNote: (note) => io.out(`${(note.tMs / 1000).toFixed(3).padStart(10)}  !    ${note.text}`),
    onStep: ({ lin, truma }) => {
      if (options.only !== undefined && lin.kind !== 'discarded' && lin.id !== options.only) return;
      io.out(renderLinEvent(lin));
      for (const event of truma) for (const line of renderTrumaEvent(event)) io.out(line);
    },
  });

  io.out('');
  io.out(renderState(result.state));
  if (result.pendingBytes > 0) {
    io.err(`${result.pendingBytes} byte(s) were still unframed when the capture ended`);
  }
  return result.stats.checksumBad > 0 ? 1 : 0;
}

async function cmdStats(path: string | undefined, options: Options, io: CliIO): Promise<number> {
  if (!path) {
    io.err('stats needs a capture file');
    return 2;
  }
  const events = await loadWindowed(path, options);
  const result = replay(events, { rechunk: options.rechunk });
  if (options.json) {
    io.out(
      JSON.stringify(
        {
          frames: result.stats.framesTotal,
          unanswered: result.stats.unansweredTotal,
          checksumBad: result.stats.checksumBad,
          discardedBytes: result.stats.bytesDiscarded,
          framesPerSecond: result.stats.framesPerSecond,
          latency: {
            count: result.stats.latency.count,
            mean: result.stats.latency.mean,
            p99: result.stats.latency.percentile(99),
            max: result.stats.latency.maximum,
          },
        },
        null,
        2,
      ),
    );
    return 0;
  }
  io.out(renderStats(result.stats));
  io.out('');
  io.out(`summary: ${summarise(result.state)}`);
  return 0;
}

async function cmdImport(
  kind: string | undefined,
  input: string | undefined,
  output: string | undefined,
  options: Options,
  io: CliIO,
): Promise<number> {
  if (!kind || !input) {
    io.err('import needs a kind and an input file: truma-lin import pylog truma.log out.lin');
    return 2;
  }
  const { readFileSync, writeFileSync } = await import('node:fs');
  const text = readFileSync(input, 'utf8');

  let events: CaptureEvent[];
  let summary: string;

  if (kind === 'pylog') {
    const result = importPylog(text);
    events = result.events;
    summary = `${result.events.length} chunk(s) from ${input}, ${result.ignored} line(s) carried no traffic`;
  } else if (kind === 'womolin') {
    const result = importWomolin(text);
    events = result.events;
    summary =
      `${result.frames} frame(s) and ${result.headers} unanswered header(s) from ${input}` +
      `, ${result.skipped.length} line(s) skipped`;
    if (options.verify) {
      if (result.disagreements.length === 0) {
        io.err(`verify: our checksum rules agree with the logger on all ${result.frames} frame(s)`);
      } else {
        for (const d of result.disagreements) {
          io.err(
            `verify: line ${d.line}, id 0x${d.id.toString(16)}: logger said ` +
              `${d.loggedKind ?? '?'} cs=${d.loggedChecksum.toString(16)}, we say ` +
              `${d.ourKind} cs=${d.ourChecksum.toString(16)}`,
          );
        }
      }
    }
    for (const s of result.skipped.slice(0, 10)) io.err(`skipped line ${s.line}: ${s.reason}`);
  } else {
    io.err(`unknown import kind "${kind}" - expected "pylog" or "womolin"`);
    return 2;
  }

  const text_ = formatCapture(
    {
      port: `imported from ${input}`,
      baud: options.baud,
      mode: 'imported',
      started: new Date().toISOString(),
      clock: kind === 'pylog' ? 'from the log, or paced at 9600 baud where absent' : 'from the log',
      source: kind,
      note:
        options.note ??
        'imported, so post-framing: break bytes and chunk boundaries are reconstructed, not recorded',
    },
    events,
  );

  if (events.length === 0) {
    io.err(`${summary}`);
    io.err(
      `nothing was converted - check that ${input} is really a ${kind} log, and for womolin` +
        ' that --first/--last match its column layout',
    );
    return 1;
  }

  if (output) {
    writeFileSync(output, text_);
    io.err(`${summary} -> ${output}`);
  } else {
    io.out(text_.trimEnd());
    io.err(summary);
  }
  return 0;
}

async function cmdTrim(
  input: string | undefined,
  output: string | undefined,
  options: Options,
  io: CliIO,
): Promise<number> {
  if (!input || !output) {
    io.err('trim needs an input and an output file');
    return 2;
  }
  const { writeFileSync } = await import('node:fs');
  const { header } = await readCapture(input);
  const events = await loadWindowed(input, options);
  // Rebase the timestamps so a trimmed capture reads from zero.
  const base = events[0]?.tMs ?? 0;
  const rebased = events.map((e) => ({ ...e, tMs: Math.round((e.tMs - base) * 1000) / 1000 }));
  writeFileSync(
    output,
    formatCapture(
      {
        ...header,
        note: options.note ?? `${header.note ?? ''} (trimmed from ${input})`.trim(),
      },
      rebased,
    ),
  );
  io.err(`${rebased.length} event(s) -> ${output}`);
  return 0;
}

if (require.main === module) {
  // Set the exit code and let Node exit naturally once stdout has drained.
  // process.exit() discards whatever is still buffered, which silently
  // truncates output piped into less, jq or a file - the worst failure mode
  // for a diagnostic tool whose output ends up in bug reports.
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
      process.exitCode = 1;
    });
}
