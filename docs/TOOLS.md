# Command-line tool, captures and development

`truma-lin` ships with this package and uses exactly the same decoding code as the node. Run it
from the folder the package is installed in, usually `~/.node-red`, and only while nothing else -
Node-RED included - holds the serial port.

## Checking the installation from the command line

```sh
# 1. Which serial ports does this machine have?
npx truma-lin ports

# 2. Is the bus alive, is the wiring right, and is anything answering as a slave?
npx truma-lin probe -p /dev/serial0

# 3. Watch the traffic decode in real time.
npx truma-lin sniff -p /dev/serial0

# 4. Record a minute of it. Say what the panel was showing - without that, the
#    capture cannot be checked against reality later.
npx truma-lin capture -p /dev/serial0 -s 60 \
  --note "idle, panel shows 19.0 room / 18 target, gas" captures/idle.lin

# 5. Read it back, annotated, and see the state it decodes to.
npx truma-lin decode captures/idle.lin

# 6. How healthy is the bus, and how fast does the iNet box answer?
npx truma-lin stats captures/idle.lin
```

`probe` ends with a one-line verdict and a matching exit code, and it tries to name the likely
cause rather than leaving you to guess:

- nothing arrived → power, wiring, TX/RX swapped, or another process holding the port;
- bytes arrived but nothing framed → almost always the baud rate;
- frames arrived but many fail their checksum → a marginal transceiver, a ground problem, or a
  second master.

A healthy verdict also says whether a real iNet box is on the bus, which is what decides whether
anything may transmit. Only two things count as a box: an answer to the data-pending poll `0x18`,
which nothing else answers, and a `0x3D` answer carrying NAD `0x03`. Other `0x3D` answers are
_not_ a box — with no box fitted, the Combi and the panel still answer under their own addresses,
NAD `0x01` and `0x02`. These are the same two signals the transmit guard uses, so `probe` and the
guard always agree.

## Capturing LIN traffic

A capture is a text file, one line per chunk of bytes as the operating system delivered it:

```
#!truma-capture 1
# port: /dev/serial0
# baud: 9600
# note: idle, panel shows 19.0 room / 18 target
0.000 < 00 55 20 1a 0b 0b 00 00 01 04 20 5f
50.317 < 00
50.319 < 55 61 2e 0b 0b 00 00 22 ff ff 8a
1000.004 ! loop mean=0.4 p99=1.8 max=12.3
```

One line per _chunk_ rather than per frame is the whole point: it preserves the break bytes,
the noise, and the frames split across chunk boundaries. Chunk boundaries are where framing bugs
live, so a fixture that smoothed them away could not test the thing most likely to be wrong.
`--rechunk` re-splits a capture on replay to prove the decoding does not depend on them:

```sh
npx truma-lin decode captures/idle.lin --rechunk 1         # one byte at a time
npx truma-lin decode captures/idle.lin --rechunk random:42
```

Two caveats the format states in its own header. The timestamps are _chunk arrival_ times taken
when the read handler ran, so they include driver and event-loop latency, and bytes within a
chunk share one timestamp. And nothing in the framer consults them — they exist for reading, for
statistics, and for measuring how long a slave took to answer.

### Capturing from a machine with no npm install

`tools/remote-capture.js` is a dependency-free recorder for exactly this case: it uses only
Node's standard library, so it needs no `npm install` and no native module on the machine
attached to the bus. Pipe it in over SSH and the capture lands on your workstation, with nothing
written to the remote host:

```sh
ssh pi@raspberrypi '
  stty -F /dev/serial0 raw 9600 cs8 -cstopb -parenb -echo -crtscts -ixon -ixoff min 1 time 0
  CAP_SECONDS=60 CAP_NOTE="idle, panel shows 14.2 room / off" node
' < tools/remote-capture.js > captures/idle.lin
```

The device is opened read-only and nothing is ever written to it.

Existing logs can be converted rather than recaptured:

```sh
# A debug log from inetbox.py (run it with DEBUG_LIN=1).
npx truma-lin import pylog /var/log/truma/truma.log captures/from-python.lin

# A LIN-logger capture, as in the WomoLIN project's Trumalogs directory.
# --verify reports anywhere our checksum rules disagree with the logger's.
npx truma-lin import womolin Trumalogs/sample.log captures/womolin.lin --verify
```

Both are _post-framing_: break bytes and chunk boundaries are reconstructed, not recorded, so
they can confirm that we decode the same values from the same bytes but cannot exercise
resynchronisation. Only a capture from the wire can do that.

## Hardware prerequisites, and the first steps

Before active mode: the transceiver's `RX` pin wired to the host's UART TX; the serial console
and getty off on that UART (`console=serial0` removed from the kernel command line,
`dtoverlay=disable-bt` and `enable_uart=1` on a Pi); nothing else holding the device. The CLI runs
the same emulation outside Node-RED for the checks that should come before a flow ever sends a
command - every one of them with the real iNet box physically removed:

```sh
# 1. With the real box still connected: live shadow for an hour. Pass = 0 mismatched.
npx truma-lin emulate --mode passive -s 3600

# 2. Box removed, TX wired: see what would be sent, and the guard pass. Writes nothing.
npx truma-lin emulate --mode dry-run -s 120

# 3. Answer only the data-pending poll, and measure the echo. Pass = every echo verified.
npx truma-lin emulate --mode active --i-removed-the-inetbox --duties 18 -s 120

# 4. Find the master's tolerance: delay every answer, see when echoes stop being accepted.
npx truma-lin emulate --mode active --i-removed-the-inetbox --duties 18 --delay-ms 4 -s 120

# 5. All duties: presence. Pass = 0 foreign, 0 mismatch, every identifier poll, heartbeat and
#    download answered. (The CP Plus polls for the box at the same ~570 ms whether or not one
#    answers, so its cadence tells you nothing; the upload path in step 6 is the acceptance test.)
npx truma-lin emulate --mode active --i-removed-the-inetbox -s 600 --capture captures/presence.lin

# 6. The first write re-sends the current settings unchanged, then a real one.
npx truma-lin emulate --mode active --i-removed-the-inetbox --noop-write -s 180
npx truma-lin emulate --mode active --i-removed-the-inetbox -s 180 \
  --write '{"heating":{"mode":"eco","target":19},"water":{"mode":"eco"}}'
```

Every run prints the guard's decision, each command's phases, and statistics every five seconds:
echoes verified and mismatched, the latency from header to write, from write to echo and from
header to echo, the live shadow comparison, and the worker's event-loop delay.

## Development

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm run fixtures   # regenerate the synthetic captures in test/fixtures
```

The protocol core lives in `src/lin/` and `src/truma/` and may not import `serialport`,
`node:fs`, timers or `node-red`; `npm run lint` enforces that. `src/serial.ts` is the receive-only
port and `src/serial-tx.ts` the one with a write method; a second lint rule allows only the iNet
box worker (`src/worker-core.ts`, `src/worker.ts`) and the CLI's `emulate` command to import the
latter, so everything else stays unable to transmit by construction.

The responder (`src/truma/slave.ts`) is pure and is held to the real captures by
`test/shadow.test.ts`: every capture is replayed with our code standing in for the iNet box and
every answer compared with the real one. `test/worker-core.test.ts` drives the whole worker with
a scripted CP Plus on fake ports whose echo can be corrupted or swallowed.
