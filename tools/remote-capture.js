/*
 * Dependency-free LIN recorder, meant to be piped into `node` over SSH.
 *
 * Writes nothing to the host it runs on: it reads the already-configured serial
 * device and emits a .lin capture on stdout. Uses only node:fs and
 * node:perf_hooks, so no npm install and no native module are needed on the
 * machine attached to the bus.
 *
 * Read-only by construction: the device is opened O_RDONLY and nothing is ever
 * written to it.
 */
const fs = require('node:fs');
const { monitorEventLoopDelay } = require('node:perf_hooks');

const port = process.env.CAP_PORT || '/dev/serial0';
const seconds = Number(process.env.CAP_SECONDS || 60);
const note = process.env.CAP_NOTE || '';
const baud = process.env.CAP_BAUD || '9600';

const t0 = process.hrtime.bigint();
const nowMs = () => Number(process.hrtime.bigint() - t0) / 1e6;

const write = (s) => process.stdout.write(s);
const hex = (buf) => (buf.toString('hex').match(/../g) || []).join(' ');

write('#!truma-capture 1\n');
for (const [k, v] of [
  ['port', port],
  ['baud', baud],
  ['mode', 'passive'],
  ['started', new Date().toISOString()],
  ['clock', 'hrtime-monotonic, ms since started'],
  ['tool', `remote-capture.js, node ${process.version}, ${process.platform}-${process.arch}`],
  ['host', require('node:os').hostname()],
  ['note', note],
]) {
  if (v) write(`# ${k}: ${String(v).replace(/[\r\n]+/g, ' ')}\n`);
}

let bytes = 0;
let chunks = 0;

/** Emit one chunk, wrapping long ones onto continuation lines. */
function emit(tMs, buf) {
  const stamp = tMs.toFixed(3);
  for (let i = 0; i < buf.length; i += 16) {
    const slice = buf.subarray(i, i + 16);
    write(`${stamp} ${i === 0 ? '<' : '.'} ${hex(slice)}\n`);
  }
}

const loop = monitorEventLoopDelay({ resolution: 1 });
loop.enable();
const loopTimer = setInterval(() => {
  const ms = (ns) => (ns / 1e6).toFixed(1);
  write(
    `${nowMs().toFixed(3)} ! loop mean=${ms(loop.mean)} p99=${ms(loop.percentile(99))} max=${ms(loop.max)}\n`,
  );
  loop.reset();
}, 5000);
loopTimer.unref();

const stream = fs.createReadStream(port, { flags: 'r', highWaterMark: 4096 });

stream.on('data', (chunk) => {
  const tMs = nowMs();
  bytes += chunk.length;
  chunks += 1;
  emit(tMs, chunk);
});

stream.on('error', (err) => {
  process.stderr.write(`read error: ${err.message}\n`);
  process.exit(1);
});

function finish() {
  clearInterval(loopTimer);
  loop.disable();
  stream.close(() => {
    write(`# recorded: ${bytes} bytes in ${chunks} chunks over ${nowMs().toFixed(0)} ms\n`);
    process.stderr.write(
      `recorded ${bytes} bytes in ${chunks} chunks (${(bytes / (nowMs() / 1000)).toFixed(0)} B/s)\n`,
    );
    process.exit(0);
  });
}

setTimeout(finish, seconds * 1000);
process.on('SIGINT', finish);
process.on('SIGTERM', finish);
