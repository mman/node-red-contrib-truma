# node-red-contrib-truma

A Node-RED node that reads the LIN bus between a Truma CP Plus control panel and a Truma iNet
box, reports the heater's settings and status, and - with the real iNet box removed - takes the
box's place so a flow can change those settings.

> **Passive by default.** In its default mode the node only listens, through a serial interface
> that has no write method. Writing is a separate mode that must be switched on and confirmed,
> transmits only after the node has listened for another iNet box and heard none, and stops the
> moment anything suggests one. See [Controlling the heater](#controlling-the-heater).

> [!NOTE]
> Truma is a registered trademark of Truma Gerätetechnik GmbH & Co. KG. This project is an
> independent, community-built effort that is not endorsed by, affiliated with or supported by
> Truma, and the name is used only to say which hardware it talks to.

> [!NOTE]
> This is a research project. It puts a device of your own on the LIN bus of a gas appliance,
> which Truma's terms treat as an unapproved modification: defects attributed to it fall outside
> their warranty.

## Why

- **The settings a Truma Combi actually holds are not on the display frames.** They are
  exchanged over the LIN transport layer, and only when something is acting as an iNet box. A
  tool that reads only the broadcast frames can show you a temperature, but not what the heater
  is actually set to.
- **The existing Python implementation is hard to extend and hard to test.** `inetbox.py` works,
  but its framing has known resynchronisation problems, it never verifies an incoming status
  buffer's checksum, and it cannot decode a reply from a real iNet box at all. This project
  reimplements the protocol with the framing logic separated from the I/O and covered by tests.
- **Node-RED is where the rest of a van's automation already lives.** Going through MQTT and a
  separate Python service to reach a heater adds two moving parts that can fail independently.

## What

One node, `truma`, plus a command-line tool, `truma-lin`, that share exactly the same decoding
code. The node opens a serial port, decodes the bus, and emits the heater's state as it changes;
in active mode it takes the iNet box's place and changes the settings a flow asks for. The CLI
does the same thing interactively, and additionally records raw traffic to a file so it can be
replayed, diffed and turned into a test fixture. Two adapter nodes, `truma homekit` and
`truma victron`, put the heater into the Home app and onto a Victron GX display - see
[Integrations](#integrations).

Everything that interprets bytes is pure: no I/O, no timers, time passed in as an argument. That
is enforced by a lint rule rather than left to discipline, so the same protocol core serves the
node, the CLI, the worker process, or a separate package.

## Why listening comes first

A LIN slave has to begin answering within roughly **5 ms** of a frame header. At 9600 baud the
whole frame may take 1.4 × (34 + 90) bit times ≈ 18.1 ms, of which the header consumes about
3.5 ms and the response itself about 9.4 ms — leaving around 5 ms of slack to notice the header
and start transmitting.

Node-RED's event loop is shared with every other flow in the instance, so a single slow Function
node could blow that budget and corrupt a frame on a bus that controls a gas appliance. That is
why the part of this node that answers the bus runs in a **process of its own**, with a small
young generation so that a garbage collection pause stays short, and reports its own event-loop delay
so the node can warn when answers might be late. On a Raspberry Pi 4 that delay measures a p99
of about 1.5 ms.

Listening first was also how the protocol was learned. Everything this node says on the bus was
first observed from a real iNet box - 45 captures, byte for byte - and the responder is held to
them by a test that replays every capture with our code standing in for the box. Before the real
box was ever unplugged, the same comparison ran live for an hour: **0 mismatches**.

The simpler reason still stands. If a real iNet box is connected, it answers at node address
`0x03`, and a second device answering the same address collides with it and corrupts frames. So
while a real iNet box is on the bus, nothing else may transmit - and in passive mode this node
cannot.

## Hardware

Tested against a Truma Combi 6 E with a CP Plus panel and an Aventa Comfort air conditioner.
**The CP Plus must be "inet ready".**

You need a LIN-to-UART transceiver module between the bus and the host's UART. On the common
breakout:

| Transceiver pin | Connects to                                                                  |
| --------------- | ---------------------------------------------------------------------------- |
| `12V`           | the same 12 V supply that powers the Combi                                   |
| `GND`           | a ground pin on the host, and RJ12 pin 5                                     |
| `LIN`           | RJ12 pin 3                                                                   |
| `TX`            | the host's UART **RX** (GPIO 15 on a Pi)                                     |
| `RX`            | the host's UART **TX** (GPIO 14) — **only for the control phase**, see below |
| `INH`, `SLP`    | unused                                                                       |

The RJ12 connector (6P6C) plugs into any port on the Combi, or into a splitter inserted between
the Combi and the CP Plus. Standard RJ12 cables work.

**While a real iNet box is on the bus, leave the transceiver's `RX` pin unconnected.** In passive
mode nothing transmits, so the host's TX line has no job - and with it disconnected the tap is
physically incapable of disturbing a bus that a real iNet box is driving. Connect it only when
you reach the control phase, and then only with the real iNet box removed.

## Preparing the Raspberry Pi

1. Enable the UART and free it from the kernel console, so `/dev/serial0` is yours:

   ```sh
   sudo raspi-config nonint do_serial_hw 0      # enable the hardware UART
   sudo raspi-config nonint do_serial_cons 1    # disable the serial console
   ```

2. Let your user reach the port, then reboot:

   ```sh
   sudo adduser "$USER" dialout
   sudo reboot
   ```

3. **Stop `inetbox.py` if you run it.** It opens the port exclusively, so the two cannot share a
   device:

   ```sh
   sudo systemctl stop miqro_truma
   ```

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

## Using the node

Drag in the **truma** node, set the serial port, and deploy.

### Configuration

| Setting                | Default        | Meaning                                                                                                 |
| ---------------------- | -------------- | ------------------------------------------------------------------------------------------------------- |
| Serial port            | `/dev/serial0` | The device to listen on.                                                                                |
| Baud                   | `9600`         | The Truma bus rate. Do not change without reason.                                                       |
| Only emit when changed | on             | Suppress messages that would repeat the previous state.                                                 |
| Min interval           | `1000` ms      | Never emit more often than this, however chatty the bus is.                                             |
| Emit decoded events    | off            | Send every decoded event on output 2.                                                                   |
| Log every frame        | off            | Very noisy; for debugging.                                                                              |
| Capture to             | off            | Path to a `.lin` file to record raw traffic into.                                                       |
| Mode                   | passive        | `passive`, `dry-run` or `active`; see [Controlling the heater](#controlling-the-heater).                |
| Confirmation           | off            | For active mode: the real iNet box is disconnected and TX is wired. Without it, active runs as dry-run. |
| Remember last state    | off            | Restore the last known state after a restart, marked with its age.                                      |
| Default target         | `18` °C        | Room setpoint used when a heating mode is set without one.                                              |
| AC default target      | `25` °C        | AC setpoint used when the air conditioner is switched on without one, in cool, hot or auto.             |
| Command timeout        | `120` s        | How long to wait for the CP Plus to ask for an upload.                                                  |
| Mutually exclusive     | on             | Heating on switches the AC off and vice versa, in the same command. See [Commands](#commands).          |

### Input

An empty payload, `"get"` or `{ "command": "get" }` makes the node emit the current state
immediately, for polling it from a flow rather than waiting for a change. In active mode an
object changes settings - see [Controlling the heater](#controlling-the-heater).
`{ "remember": { "heating": { "target": 23 } } }` (or `"ac"`) is not a command: it sets the
setpoint the next switch-on will use, which the state carries as `control.heating.nextTarget`
and `control.ac.nextTarget`, so that every adapter switches on at the same temperature whichever
UI chose it; the node also keeps these up to date from what the appliances report - a setpoint
one is running at, or a change in the one it reports while off, which is somebody at the panel;
not the first sight of a parked one, which is the unit's own memory (the Aventa reports its last
setpoint for ever) and would otherwise hide the editor's default - and fills them into any
switch-on that names no temperature. One that arrives while that appliance is being
switched on becomes the setpoint of that command instead. `{ "clock": "now" }` sets the CP Plus
clock to this host's time, `{ "clock": "14:05" }` to a given one - see
[Setting the clock](#setting-the-clock). Anything else is refused on the input with a reason, and
never reaches the bus.

### Outputs

1. **State** — `msg.topic = "truma/state"`, with five parts:
   - `control`: the heater as something to control, flat and in the vocabulary of the input -
     `heating` {on, mode, target, current, active}, `water` {mode, target, current, active}, `ac`
     {on, mode, fan, target, current, active}, `energy` {source, power}, `fault` {code, active},
     `bus` {live, settingsKnown, acKnown, txEnabled, inetboxPresent, mode, persistedAgeMs} and
     `pending`, the command in
     flight. `active` means heating right now: for the room it is the one panel status that only
     ever shows for room heating (`operating_status` says 7 for water-only and fan-only too), for
     the boiler it is its status reading "heating" rather than "done". `fault.active` holds while
     the panel says error even as the code alternates with zero. Everything below is what this is
     derived from.
   - `settings`: what the heater is actually set to, from the status buffers. Authoritative.
   - `display`: what the panel is showing, from the broadcast frames. Arrives without any
     handshake, but cannot be written and is less completely understood.
   - `unknown`: bytes whose meaning has not been worked out, passed through rather than dropped.
   - `meta`: what has been seen on the bus — command ids, the command counter, whether an iNet
     box is answering, when each kind of frame last arrived.

   Values are `null` until the bus has said what they are, so "off" and "not yet known" stay
   distinguishable. That matters when a capture starts mid-conversation.

   `meta` also carries `mode`, `txEnabled`, and `persistedAgeMs` - non-null while the values
   shown are the last known from before a restart and no live data has arrived yet.

2. **Events** (when enabled) — `msg.topic = "truma/event"`, one decoded event per message.

3. **Commands** — `msg.topic = "truma/command"`, the life of each command sent on the input:
   `id`, `phase`, `detail`, `counters`, the original `requested` payload and its `intent`,
   `effective` (what is actually written, once planned; the policy may have added the other
   appliance switching off, listed in `applied`), `terminal`, and `ok` - true only for confirmed,
   null until there is a verdict - on a message that carries the properties of the message that
   asked. Phases run `planned` → `uploading` → `awaiting-ack` → `acked` → **`confirmed`**, or end
   in `rejected-by-panel`, `unconfirmed`, `stalled`, `failed` or `cancelled`. A command the node
   refuses at its input - in passive or dry-run mode, or with no worker - ends in `rejected` at
   once, alongside the error on the input, so an adapter that has already shown the change can
   take it straight back. A command a newer one replaces ends `cancelled`, in the worker's words,
   with the newer command's id in `replacedBy` - or `failed` with `replacedBy`, when it gave up
   its upload retries and a command held behind it took over; what it asked for lives on in that
   command's `intent`, which the state shows as `control.pending` - unless the newer command
   dropped it, High then off, in which case the request is simply over (see
   [Who owns the truth](#who-owns-the-truth)). If the worker goes away with commands pending, or
   the node is redeployed, they end `failed` at once rather than waiting out a timeout.

### Status

| Status      | Meaning                                                                                              |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| yellow ring | Opening the port; listening for another iNet box; or the bus is quiet.                               |
| yellow dot  | Data arriving but no settings buffer seen yet, or values are the last known.                         |
| green dot   | Settings known. The text summarises temperature, target and mode, and names the mode if not passive. |
| red ring    | The port failed or the bus went silent; retrying with backoff.                                       |
| red dot     | Transmission was disabled by the guard; the text says why.                                           |

If no settings ever appear, that is expected when nothing is acting as the iNet box — the
settings simply are not on the bus to be read.

### The log

At Node-RED's default log level the node keeps a paper trail of what mattered, and nothing else:

- **What was asked, and what went to the bus**, once per command:
  `command 7f3a-12 from victron heater mode: heating boost → writing heating high 22 °C (boost asked for, high sent: …)`
  — the sender is the adapter that tagged the message, by its node name, or `flow`.
- **How it ended**, once: `command 7f3a-12 confirmed after 4.2s: the CP Plus now reports the values that were sent [counters 5, 6, 7, 8]`, or `cancelled after 0.8s: replaced by a newer command`/`unconfirmed`. Failures and rejections by the panel are warnings.
- **What the CP Plus now reports that it did not before** — heating mode, room and water targets, energy source and power, operating status, error code, and the air conditioner's mode, fan and target:
  `CP Plus: heating off → high, room target off → 22 °C (command 7f3a-12 confirmed)` — the suffix names the command the change belongs to, `in flight` or just decided, so it is not mistaken for the panel's own doing; a line without one is the panel's. Temperatures, the clock, the display and the bookkeeping are not logged; they change all the time.
- A setpoint chosen while the appliance is off: `next setpoint from homekit thermostat: heating 23 °C`.
- Clock writes the same way: `clock write … from flow: 14:05:30`, then `confirmed after 31.0s`.

Everything about the port, the collision guard and the bus - opening, listening, armed, silence, another box answering - was already logged, as were all failures. **Log every frame** remains the firehose for debugging; nothing above needs it.

## Controlling the heater

To change a setting on this bus you have to _be_ the iNet box: answer the CP Plus at node
address `0x03`, exactly as the real one does, and upload a settings buffer when asked. So the
real iNet box has to come off the bus, permanently, and this node takes its place. There is no
way for the two to coexist.

### Modes

- **passive** - reads only, through a port type with no write method. The default.
- **dry-run** - computes every answer it would give as the iNet box, reports each one with how
  long the decision took, and never writes. For checking wiring and timing before going live.
- **active** - answers as the iNet box and accepts commands. Needs the confirmation setting;
  without it the node runs as dry-run and says so. Even confirmed, the worker transmits only after
  the collision guard has **listened for twenty seconds** - longer than the master's idle cycle -
  and seen the data-pending poll go unanswered at least three times with nothing answering as the
  box. It stays armed only until something suggests otherwise: an answer on one of its frames that
  it did not send, an echo that differs from what it sent, or three missing echoes in a row. Any
  of those disables transmission, fails the command in flight, and turns the status red; a
  redeploy or `{ "command": "enable-tx" }` re-runs the guard.

### Commands

```json
{ "heating": { "on": true, "mode": "eco", "target": 19 } }
{ "water": { "mode": "hot" } }
{ "ac": { "on": true, "mode": "cool", "fan": "low", "target": 22 } }
{ "energy": { "source": "mix", "power": 1800 } }
{ "heating": { "on": false }, "water": { "mode": "off" } }
```

Four sections, any of them, each with only what should change:

| Section   | Fields                                                                                                               |
| --------- | -------------------------------------------------------------------------------------------------------------------- |
| `heating` | `on` true/false; `mode` `off`, `eco`, `high`, `boost` (the fan level); `target` 5–30 °C, or `null` for off           |
| `water`   | `mode` `off`, `eco` (40 °C), `hot` (60 °C), `boost`                                                                  |
| `ac`      | `on` true/false; `mode` `off`, `vent`, `cool`, `hot`, `auto`; `fan` `low`, `mid`, `high`, `night`; `target` 16–30 °C |
| `energy`  | `source` `gas`, `electricity`, `mix`; `power` 900 or 1800 W, for the electric sources only                           |

`on: true` without a mode keeps the mode the appliance is already running in, and switches it on
in `eco` (heating) or `auto` (AC) when it was off. `on: false` is the mode `off`. A `target` alone
switches the heating on at that temperature; a mode without a target uses the default from the
editor.

`heating.mode` `boost` is sent as `high` unless the setpoint is more than 10 °C above the room
temperature the bus reports - the panel's own rule for offering boost (see
[Things worth knowing](#things-worth-knowing-found-while-building-this)). The rule is applied to
whatever would put boost on the bus: a request naming it, a pending one, or boost already running
when only the setpoint moves to within 10 °C of the room. The command's `intent` says `high` while
its `requested` payload keeps what was asked, the node logs the substitution, and the verdict's
`applied` names it (`boost asked for, high sent: …`, or `boost running, …`). Room heating only:
hot water's `boost` is a setpoint, and no room temperature has a say in it.

`energy` follows the Truma app's own coupling: gas always carries 0 W, an electric source keeps
the power already running or takes 900 W when none was, and a `power` on its own needs an electric
source to apply to. `ac.fan` cannot be set in `auto`, where the unit picks its own speed and the
app greys the selector out; asking anyway is refused rather than silently dropped.

**Heating and air conditioning are kept mutually exclusive.** Switching one on switches the other
off in the same command, every AC mode included; asking for both at once is refused. Hot water and
the energy selection are independent of either. This is the Truma app's rule, which the hardware
mostly shares: switching the AC to cool from the panel makes the CP Plus drop the room heating by
itself, and switching the heating on from the app makes the box upload an AC-off buffer first.
Only for `vent` and `auto` is the policy stricter than the panel, which has been seen holding room
heat and AC auto together - so a checkbox in the editor turns it off.

The request is validated and refused with an error if anything is wrong. Nothing reaches the bus
until it has been merged into the settings the CP Plus itself last pushed in this session - a
write is a whole buffer, not a delta - so a command sent before any settings have been seen is
refused too, as is one more than three minutes after the last push.

### Setting the clock

```json
{ "clock": "now" }
{ "clock": "14:05" }
{ "clock": "14:05:30" }
```

`now` is the host's local time the moment the message arrives - the Pi's timezone, so set that
first. The node uploads one buffer, cid `0x14`: the clock buffer the CP Plus last pushed, with the
time of day replaced and everything else - the display mode, the clock source, the constant bytes -
echoed as it came. That is what inetbox.py sends, and the panel takes it. The verdict comes on
output 3 like a command's, with `clock` (`{ "hours": 14, "minutes": 5, "seconds": 30 }`) in place
of `intent`. It is `confirmed` when the panel's next clock push - a minute away at most - reads,
to within ten seconds, the time sent plus the time since the upload went out; a push that reads
something else ends it `rejected-by-panel`. Only a push after the upload counts: a panel that
happened to be close before the write is not taken as proof the write landed.

It is not a setpoint: it is not merged with anything, never shows as pending in the control view,
and is refused rather than queued while a command is in flight - sync the clock when nothing is
pending. A command arriving while the clock write waits for its upload replaces it. It needs a
clock push from this session, at most three minutes old; the panel pushes its clock once a
minute, and on a cold bus well before the settings, so a sync sent in the first seconds after a
deploy is refused with a reason.

From a flow, one inject node keeps the clock right: payload JSON `{"clock":"now"}`, _inject once
after_ 120 seconds, _repeat_ at an interval of 24 hours. In passive or dry-run mode the request is
refused on the input, like any other write.

The real iNet box has never been seen writing the clock (see
[Things worth knowing](#things-worth-knowing-found-while-building-this)), so unlike every other
buffer this node writes, this one is held to inetbox.py's bytes rather than to a capture of the
genuine box. Watched landing on a real CP Plus on 2026-11-24: a panel running an hour fast was
sent `12:44:35`; four seconds later it pushed its clock buffer back reading exactly `12:44:35`
with `clock_source` changed from `manual` to `inetbox` - by the panel itself, the write had echoed
`manual` - and its next on-the-minute push read `12:45:00`. The panel applies the time when it
processes the upload, three to four seconds after the message arrived at the node, so its clock
runs that far behind the host's until the next sync; to the minute, as displayed, it is right.

### What happens on the bus

A command is written as the real box writes it, byte for byte. The node raises its data-pending
flag; the CP Plus asks for an upload; the node answers with a 38-byte settings buffer over seven
frames. A heating change is four such uploads in the order the real box uses - energy, settings,
settings again, air conditioning - and an air-conditioning change is the AC buffer twice. Each
upload carries the next command counter. The CP Plus then acknowledges every counter with a
counter-only buffer and pushes its settings; the push that carries what was sent is the
**confirmed** phase. A push that does not match is not a verdict on its own - the CP Plus applies
the buffers one at a time and pushes between them - so rejection is reported only when the window
closes with every upload acknowledged and nothing ever matching.

The node's own frames come back on the receive side, because LIN is a single wire. Rather than
discard that echo, the node completes the frame from it and checks it against what it sent: that
is the collision detector.

### Who owns the truth

The CP Plus is the LIN master and the only authority on what the heater is set to. Everything
on output 1 - `settings`, `display`, `ac`, and the `control` view derived from them - is written
from the bus and from nothing else. A command never writes into it: asking for 19 °C changes
nothing in the state until the CP Plus pushes a settings buffer that says 19 °C. What this side
keeps of its own is short:

- **One desired state per appliance**, in the node: the whole of what is currently asked of the
  heating, the water, the air conditioner and the energy selection, which is `control.pending`.
  Every request from any adapter or flow is laid over it, section by section, and what goes to
  the bus is always all of it. It sits beside the bus's values, not in place of them, so a UI
  can show what was asked for while the CP Plus takes its half a minute; the adapters project it
  over the view they show.
- **One command in flight**, in the worker. Its buffers are complete write forms, merged into
  the settings the CP Plus last pushed - the seed - at the moment the command is planned, and
  not touched after that.
- **`control.heating.nextTarget`**, **`ac.nextTarget`** and **`ac.nextFan`**: the values
  switching on will use - a setpoint a slider chose while the appliance was off, else the last
  one the heater reported, else the editor's default; the fan the air conditioner last ran at.
  The node fills them into a switch-on that names none, so no adapter has to carry a copy.
- Each adapter's **own last request**, shown at once until the state carries it as pending, and
  taken back only on its verdict or its revert timer.

Two situations follow from this, and tests pin both down - in `test/slave.test.ts` under "the
bus is the truth", in `test/adapter-core.test.ts`, and in `test/node.test.ts`.

**The CP Plus pushes its settings between the request and the upload.** It pushes every 57-72 s
at rest, and asks for the upload a few seconds after the node raises its flag, so this happens.
The push wins in the state at once: output 1 goes out with the pushed values and with `pending`
still set, and the adapters keep showing the request. The command itself is untouched. Its
buffers were merged when it was planned, so for every field the request did not mention they
carry that earlier seed, and when they go up they overwrite the push for all of them - a change
made at the panel in that window of a few seconds is lost. The confirmation is a later push that
carries the uploaded bytes exactly. A push that does not match is not a verdict by itself, since
the CP Plus applies the buffers one at a time and pushes between them; and if a push already
carried what the command asks for, the command still goes up and is confirmed on its
acknowledgements.

**Three moves in quick succession: the level to High, 22 on the dial, the switch on.** One thing
a person does, in three requests from as many controls, faster than the CP Plus asks for the
upload. Each request is laid over the desired state: the first makes it "on, high"; the second
adds 22; the third's "on" keeps the high rather than resetting it to eco, because the mode is
resolved from what is asked before what the bus reports. The worker holds one command and
replaces it with each newer one, but every command it receives is the whole desired state, so
nothing asked for is lost. Each replaced request ends `cancelled` on output 3, in the worker's
words, "replaced by a newer command", with that command's id in `replacedBy`: here one upload
sequence, with counters 1 to 4, and one `confirmed` message, the third's. The first two are not
told about it, and need not be: what they asked for is in the third's `intent`, the state showed
it as `pending` from the moment the third was sent, and the confirmed values arrive in the state
like any other change. A request whose content the newer one drops - High, then off - gets the
same `cancelled`, and is simply over. The node emits the state with the newer command pending
before the worker can answer, so on the node's own outputs it precedes the verdict on the one it
replaces, and an adapter sees the node carrying its request before it hears that its own command
is over. When the last pending command ends, the state goes out before its verdict for the same
reason. A newer request the worker refuses on
the spot - heating and air conditioning in one, a stale seed, no AC frame yet - ends `failed`
alone and changes nothing for the command before it. A section the request does not name stays
as it was asked for, water included; off discards the rest of its section; switching one
appliance on drops a pending switch-on of the other, as the policy would. A flow that wants a
clean slate names every section.

Earlier releases kept a replaced request alive as `merged` and repeated the carrying command's
verdict under its id. That bookkeeping had to guess which command carried which, and the guess
could be wrong whenever the worker refused a command or ended one on its own. Nothing read those
verdicts - the adapters follow the state and `pending`, and revert only on a failure of their own
latest request - so 0.14.0 dropped them.

Where the newer request lands in the worker matters only for the counters:

- While the seven frames of a buffer are queued for the CP Plus to poll, a few hundred
  milliseconds, the newer command is held and takes over the moment the buffer is out.
- Between the buffers of a four-buffer upload, about two seconds apart, the command is `planned`
  again and the newer one replaces it. The CP Plus may have applied part of the older one; the
  newer one's full buffers, which carry the same content and more, overwrite it.
- Once every buffer is up and the command awaits confirmation, the newer one supersedes it, and
  the CP Plus's pushes decide what is set.

An adapter that sent one of the three sees its request in the state's `pending` - covered by what
the newest command carries, not necessarily identical to it - and lets the node's view take over
from its own. The `cancelled` that follows for its own request is then nothing to act on; only a
failure of its latest request, before the state has caught up with it, makes it revert. A
verdict on a request it has since moved on from is ignored by sequence number.

### Hardware prerequisites, and the first steps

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

### Measured on the real bus

Raspberry Pi 4, PL011 UART, Node 22, Combi 6 E with CP Plus, 2026-10-19. The captures are in
`test/fixtures/real-emulated-*.lin` and a test holds the decoder to them.

| Step                                       | Result                                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Live shadow, real box present, 1 h         | 22,048 headers, 3,357 real answers compared, **0 mismatched**                                   |
| Dry-run, box removed                       | guard passed after 20 s: 14 polls unanswered, 0 foreign; answers decided in 0.2–1.2 ms          |
| Poll-only, active                          | 39 sent, 39 echoes verified, 0 mismatched                                                       |
| Response delayed 2–12 ms                   | every echo still clean; the next slot is 52 ms away, so a late answer does not collide          |
| Full duties, 150 s                         | 129 sent, 129 verified; identifier 44/45, heartbeat 5/5, downloads acknowledged 5/5             |
| No-op write                                | four upload requests, **counters 1–4 acknowledged**                                             |
| Heating eco 19 °C, then off                | both confirmed by the CP Plus's push and on the panel; operating status 2 → 6 → 7 and back to 2 |
| Latency, header → write                    | p50 0.3 ms, p99 0.9 ms, worst 6.6 ms over ~1,000 answers                                        |
| Latency, header → echo (response complete) | p50 14.0 ms, p99 16 ms, worst 25 ms                                                             |
| Worker event-loop delay                    | p99 1.2–1.8 ms                                                                                  |

Two things the bus taught on the day: the CP Plus accepts a command counter that restarts at 1
on every run, so continuity across restarts is not enforced (the node persists it anyway); and a
write that changes nothing is followed by no prompt settings push - there is nothing new to
report - so a command whose uploads are all acknowledged while the last push already carries its
values is confirmed on that acknowledgement.

## Integrations

The truma node speaks in intents and reports a control view; the adapter nodes in this package
translate between that and two outside systems. Each adapter is one node per role, wired the same
way: the truma node's state output (1) and command output (3) into the adapter's input, the
outside system's node output into the same input; the adapter's output 1 to the outside system's
node, output 2 back to the truma node. A change from outside is shown as done at once and sent to
the heater as an intent; the CP Plus confirms within about half a minute, and if it refuses, or
nothing comes back within the revert time, the real values are shown again and the node warns.

### HomeKit, through node-red-contrib-homekit-bridged

`examples/homekit.json` is the whole layout, ready to import: three accessories and three sensors.
Set the bridge on each parent service node where it says `REPLACE-WITH-YOUR-BRIDGE`, set the
truma node to active, deploy, and pair.

| Role               | HomeKit service   | What it is                                                                           |
| ------------------ | ----------------- | ------------------------------------------------------------------------------------ |
| `room-thermostat`  | Thermostat        | Off or heat, 5–30 °C; "heating" only while the room is actually heated               |
| `room-fan`         | Fanv2, linked     | The heating level as a speed: 33 % eco, 67 % high, 100 % boost; off is heating off   |
| `water-thermostat` | Thermostat        | Off or heat, a dial of three stops: 40 eco, 50 hot, 60 boost; the boiler temperature |
| `ac-thermostat`    | Thermostat        | Off or cool, 16–30 °C; the unit's own sensor; "current" says what it really does     |
| `ac-fan`           | Fanv2, linked     | 25 % night, 50 % low, 75 % mid, 100 % high; on its own, ventilation at that speed    |
| `sensor-room`      | TemperatureSensor | Room temperature; inactive while the bus is quiet, fault while the panel shows one   |
| `sensor-water`     | TemperatureSensor | Boiler temperature, likewise                                                         |
| `sensor-ac`        | TemperatureSensor | The air conditioner's own sensor                                                     |

Three plain cards, because HomeKit's mode pickers are Apple's own lists - Off, Heat, Cool, Auto -
and the one thing an accessory can do to them is leave values out. There is no way to name a
state "eco" or "boost", and a row of switches is worse than no level: so Heat on the thermostat
keeps the level the heating is at (or starts it in eco), the level itself rides on a fan linked to
the heating card as a speed the slider snaps to, and the water's three levels are three stops on
its dial. The Home app folds a linked fan into its parent's accessory - it is reachable through
the tile's settings, not on the tile - which is the right place for it. The numbers on that dial are for the eye - on the bus eco is 40 °C, hot is 60 and boost
is a code, which evenly spaced reads better than 40/60/200. The air conditioner's picker has
Off and Cool: hot and auto chosen at the panel show as cool, "current" reports heating or cooling
for what the unit really does, and a setpoint change then keeps the mode the unit is in. Its fan
is linked under it, as the heating's is: speed while running, ventilation on its own.

Every picker also lists Auto, and that is for Siri, not for the finger. "Turn on the heating"
over Siri writes Auto to the thermostat whatever modes the picker offers - seen on the HAP log -
and a value the service does not accept comes back as "Truma Heating is not responding". So Auto
is accepted and read as the thermostat's own "on": heat for the Combi and the boiler, cool for the
air conditioner. The state always reports Heat or Cool back, so the picker never rests on Auto,
and choosing it in the Home app is just another way of switching on.

Thermostats throughout, rather than HomeKit's HeaterCooler for the air conditioner. The heater has
one setpoint per appliance, and so has a Thermostat, so "set it to 21" over Siri lands on it; the
HeaterCooler has two thresholds, and the same sentence lands on the wrong one often enough to be a
known bug in every bridge. And the Home app folds a fan linked to a HeaterCooler into the card and
gives it no tile, where a fan linked to a Thermostat is there under the tile's settings.

Each service node needs its **Characteristic Properties**, which limit the Home app to what the
heater can do; the example has them filled in, and each `truma homekit` node shows its own with a
Copy button. For the record:

| Role               | Characteristic Properties                                                                                                                                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `room-thermostat`  | `{"TargetHeatingCoolingState":{"validValues":[0,1,3]},"CurrentHeatingCoolingState":{"validValues":[0,1]},"TargetTemperature":{"minValue":5,"maxValue":30,"minStep":1}}`   |
| `room-fan`         | `{"RotationSpeed":{"minValue":0,"maxValue":100,"minStep":1}}`                                                                                                             |
| `water-thermostat` | `{"TargetHeatingCoolingState":{"validValues":[0,1,3]},"CurrentHeatingCoolingState":{"validValues":[0,1]},"TargetTemperature":{"minValue":40,"maxValue":60,"minStep":10}}` |
| `ac-thermostat`    | `{"TargetHeatingCoolingState":{"validValues":[0,2,3]},"TargetTemperature":{"minValue":16,"maxValue":30,"minStep":1}}`                                                     |
| `ac-fan`           | `{"RotationSpeed":{"minValue":0,"maxValue":100,"minStep":25}}`                                                                                                            |
| `sensor-*`         | `{"StatusActive":true,"StatusFault":true}`                                                                                                                                |

The linked roles' service nodes (the two fans) are not parents, have no bridge, and name the
parent role's service node as their parent service - the same arrangement as a door with a lock. Only messages
that came from the Home app or a hub are acted on (they carry `msg.hap.session`); the "accept
unsessioned" option lets an inject node drive an adapter for testing.

Both adapters recognise a value coming back from the other side as their own for twenty seconds
after they sent it, not merely while it is still the newest. Switching one appliance on makes the
node switch the other off, which moves several controls twice within a second, and the echo of the
first value arrives after the second has gone out; taken for a person's doing, acting on it moves
the control again. That loop once sent thousands of commands at a real heater. A second guard sits
behind it: an adapter asked to change more than eight times in ten seconds stops and warns, since
no hand moves a control that fast and no heater could keep up.

Each `truma homekit` node holds what it sends for a tenth of a second and lets only the last value
per characteristic through. HAP-NodeJS batches its notifications over about a quarter of a second
and does not collapse two values for one characteristic, and the Home app keeps the first of them;
a change refused on the spot - passive mode, the exclusivity policy - would otherwise put the
optimistic value and its reversal into one batch, and the tile would stay where it was taken back
from.

**Two "illegal value" warnings at every restart are expected, and harmless.** They look alarming:

```
[… @Hot Water@Target Temperature] characteristic was supplied illegal value: number 10 exceeded minimum of 40
[… @Air Conditioner@Target Temperature] … number 10 exceeded minimum of 16
```

Both are HAP checking a characteristic's _existing default_ against the narrower range the
properties above impose, and then clamping it to a legal one - 10 becomes 40, 10 becomes 16. A
read straight afterwards is clean, so nothing is left in an invalid state and the accessory is
published correct. HAP classes these as `debug-message`, its mildest kind, but prints them at
warning level because nothing is listening for the event.

They cannot be configured away. `characteristicProperties` sets properties, not values, so there
is no legal starting value to supply; and the narrowing that provokes them is what makes the
appliance representable at all - HomeKit's own maximum for a target temperature is 38 °C, so the
hot water dial has to declare 40-60 to offer 60 in the first place.

Things to say to Siri once paired: "turn on the heating", "set the heating to 21 degrees", "set
the heating fan to 100 percent" (boost), "turn the heating off", "turn on the hot water",
"set the hot water to 60" (boost), "turn on the air conditioner", "set the air conditioner to 22",
"set the air conditioner fan to 50 percent", "what is the water temperature".

### Victron GX, through node-red-contrib-victron

`examples/victron.json` puts six controls in the GX switch pane, grouped under "Truma", and
three temperature sensors VRM can graph. The levels are **stepped switches** - an on/off with a
row of segments beside it - so off is the switch itself and the segments are the levels, and
tapping a segment while off switches on at that level. Each comes with **Labels**
(`/Settings/Labels`, indexed like `/Dimming`: the first names the off state, the rest the steps),
and with the legend in its name as well. Which of the two you see depends on the GUI: a GX that
reads the labels shows names on the segments, and one that also honours the off name renders the
control as a single choice - the off button lit while off, a step lit while on, a tapped step
switching on; a GX that knows neither numbers the segments from 1, and the name is the legend.
Both land in the same adapter unchanged, because `/Dimming` is 1-based either way. The virtual
switch and virtual device nodes come typed, named and labelled; each `truma victron` node's editor
shows what its partner must be, should you rebuild one.

| Role              | Victron node                               | What it is                                                                     |
| ----------------- | ------------------------------------------ | ------------------------------------------------------------------------------ |
| `heater-mode`     | Virtual Switch, stepped, 3 steps           | The heating, whole: off \| 1 Eco · 2 High · 3 Boost; on at the setpoint shown  |
| `heater-setpoint` | Virtual Switch, temperature setpoint       | 5–30 °C; shows the room temperature                                            |
| `water-mode`      | Virtual Switch, stepped, 3 steps           | off \| 1 Eco · 2 Hot · 3 Boost                                                 |
| `ac-mode`         | Virtual Switch, stepped, 4 steps           | The air conditioner, whole: off \| 1 Vent · 2 Cool · 3 Hot · 4 Auto            |
| `ac-fan`          | Virtual Switch, stepped, 4 steps           | off \| 1 Low · 2 Mid · 3 High · 4 Night; on its own, ventilation at that speed |
| `ac-setpoint`     | Virtual Switch, temperature setpoint       | 16–30 °C; shows the unit's own sensor                                          |
| `temp-room`       | Virtual Device, temperature (Room)         | The room temperature                                                           |
| `temp-water`      | Virtual Device, temperature (Water heater) | The boiler temperature                                                         |
| `temp-ac`         | Virtual Device, temperature (Generic)      | The air conditioner's sensor                                                   |
| `heater-switch`   | Virtual Switch, toggle (optional)          | A separate heating on/off beside the level control; it says the same thing     |
| `ac-switch`       | Virtual Switch, toggle (optional)          | The same for the air conditioner                                               |

A stepped switch has its own off, so the level control _is_ the on/off: tapping Eco switches the
heating on at the setpoint the setpoint control shows, and its off switches the heating off. The
two toggles only ever repeated that, which is why the example no longer has them - six controls
and three sensors, not eight.

**The setpoint sliders never switch anything.** While an appliance is off, its slider sets what the
level control will switch on at - through the truma node, which holds it as the `nextTarget` for
every adapter, so a temperature chosen on the GX is what a tap on the Home app's fan starts at,
and the other way round; while it is on, the slider changes the setpoint. Switching on and
off is the level control's alone - a slider that could switch the heating on would take the air
conditioner down with it, by the policy, from a nudge.

**The setpoint controls always show a temperature, never zero.** Off, they show what switching on
would ask for: the live setpoint if there is one, else the next one the truma node holds, else
the adapter's **Heating default** / **AC default** setting. The on/off switch reports the state,
so the setpoint is free to report degrees - and the two agree, because flipping the switch on
names no temperature at all: the truma node fills in the one it holds, which is the one the
control shows.

The two appliances differ in how often that default is reached. The Combi zeroes its room setpoint
when the heating is off, so with the heating off there is nothing to show and the default is what
appears. The Aventa keeps reporting its own setpoint on frame `0x17` whether it is running or not,
so the AC control shows that and the AC default is only ever a cold-start fallback - to change
where the air conditioner comes on, set it once and it stays.

The box's auto fan is not on the fan switch: it is a code this node cannot ask for. Wire the
virtual switch's outputs after the first - what somebody changed on the GX; the second carries
the on/off, a stepped switch's third the segment - into the adapter. Values sent to a switch are
`{ "SwitchableOutput/output_1/State": 1 }` and the like; the output name is a setting, for a
switch with more than one. Nothing from the GX is acted on until the heater has reported, so
whatever the virtual switches replay after a restart cannot write to the bus; once it has, the
pane shows the heater's real values and follows them.

## How it works

The CP Plus is the LIN master. It polls a fixed set of frame ids at 9600 baud, 8N1:

| Id            | Carries                                                               |
| ------------- | --------------------------------------------------------------------- |
| `0x18`        | A one-byte flag: `0xFE` "waiting for updates", `0xFF` "update ready". |
| `0x20`–`0x22` | Display snapshots — temperatures, energy mode, vent mode, voltage.    |
| `0x3C`        | Diagnostic transport layer, master to slave.                          |
| `0x3D`        | Diagnostic transport layer, slave to master.                          |

Settings travel over `0x3C`/`0x3D` as LIN 2.x diagnostic messages: service `0xBB` pushes the
CP Plus's settings down, `0xBA` asks the iNet box to upload its own. The payload is two bytes of
echoed identifier followed by a 38-byte status buffer, segmented across one first frame and six
consecutive frames. The iNet box answers at node address `0x03` with identifier `17 46 00 1F`.

A status buffer is a constant 10-byte preamble, then length, command id, a command counter and a
checksum, then the payload. Command id `0x33` holds the heating and water settings; `0x15` the
clock; `0x3D` the timer. A buffer written back uses the command id minus one and carries only the
writable prefix.

### The master's schedule, and its timing

Everything on this bus happens because the CP Plus decided it should. It is the only master; a
slave never speaks except in the slot that follows a header addressed to it, and there is no way
for a slave to ask for anything. What a slave learns, it learns when the master next sends it.
All the figures below are measured from the captures in `test/fixtures`.

**One frame every 52 ms.** The master runs a fixed cycle of eleven slots, 51.9 ms apart (median),
so one cycle is about 572 ms:

```
0x20 0x21 0x22   display snapshots (temperatures, energy, vent, voltage)
0x3C 0x3D        a transport request, and the slot for its answer
0x17             air-conditioning status
0x3C 0x3D        a transport request, and the slot for its answer
0x18             the data-pending poll - only the iNet box answers it
0x3C 0x3D        a transport request, and the slot for its answer
```

Three transport pairs per cycle is where everything else goes: the broadcast Read by Identifier
that enumerates the slaves (one per cycle, hence the 572 ms it recurs at), the Truma heartbeat
(about every 33 s), downloads of status buffers, and the requests for uploads. A 38-byte buffer
does not fit one frame, so a download takes seven consecutive `0x3C` slots and an upload seven
consecutive `0x3D` slots, with the `0x3D` after a download carrying the acknowledgement. A slot
nobody answers is simply a header followed by the next break 52 ms later.

**The master rests.** At rest it runs that cycle for about five to seven seconds, then goes
silent for ten to twelve, a period of roughly seventeen seconds; while the heater is working, or
just after a command, it runs continuously. During a pause nothing moves on the bus at all, and
whatever sequence was in progress resumes at exactly the point it stopped. That is the
fourteen-second gap sometimes seen between two upload requests: the same 37 headers lie between
them as when they are 2.1 s apart, plus one 12.6 s pause. The real iNet box's captures show the
identical signature, so a slave must simply keep its flag raised and wait.

**What a slave has to do in time.** The header is three bytes - break, sync, protected id -
which is about 3.1 ms at 9600 baud, 8N1. The LIN specification allows a frame 1.4 times its
nominal length, which leaves a slave roughly 5 ms after the identifier to start its response;
the response itself, eight data bytes and a checksum, takes 9.4 ms; and the next header comes
52 ms after this one, so there is a great deal of slot left over. Measured on a Raspberry Pi 4
with this code answering: the write starts 0.3 ms after the identifier arrives (p99 0.9 ms,
worst 6.6 ms in a thousand answers), and the complete response is back on the receive side
14 ms after the identifier (p99 16 ms) - which includes the kernel's own receive latency of
about 3 ms, so on the wire it is earlier than that. Delaying every answer by a further 12 ms
still produced clean frames, because the next slot is so far away. The real iNet box starts its
answer within the kernel's receive window too, which is why its header and answer always arrive
in one read.

**How often things are pushed.** The settings buffer (`0x33`) every 57-72 s at rest; within
about two seconds after a change, then repeatedly two seconds apart while it settles; 2.4 s after
the master's own boot. The clock (`0x15`) once a minute, on the minute. Air-conditioning and
energy buffers (`0x35`, `0x37`) alongside the settings after a change. A node that joins a bus
already running therefore waits on the phase of that cycle - 40 s in one capture, 98 s in another

- while one that is present when the master boots learns everything within three seconds.

**A command, end to end.** The slave raises its flag on `0x18`; the master asks for an upload
about 1.3 s later and then once per buffer, every 2.1 s; the slave answers each request with its
seven frames inside the next burst. After the last buffer the flag drops, and the master
acknowledges each counter with a counter-only buffer about two seconds apart, with its settings
pushes interleaved - the push that carries the new values is the confirmation, and it comes
within a few seconds of the last upload when something changed. From flag to confirmation, a
heating command takes about 25 s if no pause falls inside it, and about 40 s if one does.

**Once, ever.** Registration - the panel's PR SET, which performs Assign NAD - happens once. The
master keeps its slave table through its own power cycles and through the slave's; a slave that
disappears is polled for at the normal cadence indefinitely and taken straight back on its old
address when it answers again. It is also indifferent to the command counter restarting: every
emulation run on 2026-10-19 began at 1 and every upload was acknowledged.

What is not known: whether the master enforces the specification's response budget - nothing here
has ever been late enough to find out.

### Things worth knowing, found while building this

- **The break condition is never visible.** Neither node-serialport nor pyserial reports a
  received break or a framing error, so a frame's start is inferred from the `0x00` byte or bytes
  the break collapses into, confirmed by a `0x55` sync byte with a parity-valid identifier after
  it. How many zero bytes a break becomes depends on the UART and driver, so the framer tolerates
  a run of them.
- **Display frames can go unanswered too.** The LIN-logger sample in `inetbox.py`'s README
  records lone bytes `61`, `E2`, `7D` and `D8` — exactly the protected identifiers of frames
  `0x21`, `0x22`, `0x3D` and `0x18`. So the display frames are published by a slave (presumably
  the Combi itself), not by the CP Plus, and they carry no data when it has nothing to say.
  Treating such a header as if it must carry data makes the _next_ frame's bytes look like this
  one's payload, and the error cascades.
- **The 16-bit status-buffer fields are little-endian.** `inetbox.py` compiles its bitstruct
  formats as `">" + fields + "<"`, where the leading `>` is bit order and the trailing `<` is
  byte order. The worked example in its own source settles it: `current_temp_water` reads
  `68 0b`, which little-endian is 2920 — 19.0 °C — where big-endian would claim 2390 °C.
- **`error_code` is two bytes, so the offsets after it shift by one.** Correcting that makes the
  status command 20 (`0x14`) bytes long, which is exactly the length byte in that same example,
  and its writable prefix 12 (`0x0C`), which matches the `0x0C, 0x32` the README describes for a
  write.
- **Incoming status-buffer checksums are worth verifying.** `inetbox.py` never does
  (`# todo: check the checksum`). A buffer that fails is the clearest signal that either the
  capture is damaged or the layout is misunderstood.
- **There is at least one more slave on the bus.** The same logged sample contains service
  `0xB8` addressed to node `0x01`, which is neither us nor documented anywhere. A real capture
  confirms it: the CP Plus polls three identifiers — `17 46 40 03` at NAD `0x01`, `17 46 00 0c`
  at NAD `0x02`, and `17 46 00 1f` at NAD `0x03`, the iNet box.
- **A slave that disappears is accepted straight back, with no re-registration.** The iNet box
  was unplugged from a live bus for 50 seconds and plugged back in while recording. Across the
  whole disruption the CP Plus issued no Assign NAD at all: it kept broadcasting Read by
  Identifier for the box's function id once or twice a second, got silence 17 times running,
  never reassigned the address or gave up, and accepted the returning box on its old NAD `0x03`
  within 100 ms. So `PR SET` is a once-ever pairing step, and a node that restarts does not have
  to register again — it simply starts answering.
- **The master does not re-register its slaves on its own cold boot either.** The whole Truma
  system was powered down and restarted while recording: the CP Plus lost power for 11 seconds,
  and on returning it issued no Assign NAD at all — straight to the broadcast enumeration at
  +1.8 s and the heartbeat at +3.5 s. So the slave table survives in non-volatile memory, and
  registration really is a once-ever act rather than something to re-handle after a power cut.
- **The settings buffer is pushed about every minute at rest, and at once on change.** Across
  the captures the interval between consecutive `0x33` pushes on an unchanging system is 57-72
  seconds, clustered around 60-68; when a setting changes, extra pushes follow roughly two
  seconds apart. A booting master is the exception and volunteers everything immediately - after
  a power cycle the settings arrived at +2.4 s. So a node joining a bus already in motion waits
  on the phase of that ~65 second cycle, which is why the measured waits were 39.8 s in one
  capture and 98 s in another.
- **Answering the broadcast enumeration is how a slave presents itself.** That same Read by
  Identifier goes to NAD `0x7F` carrying a supplier and a function id, and whichever device owns
  that function answers _with its own address_. It runs continuously, not just at registration,
  which means there is a standing invitation to announce ourselves rather than a one-shot
  handshake to catch.
- **An idle bus is not a continuously busy one.** A healthy, idle CP Plus was measured running
  about seven seconds of traffic, then ten seconds of complete silence, on a cycle of roughly
  seventeen seconds. Any check shorter than that cycle can land wholly inside a hole and see
  nothing, so `truma-lin probe` defaults to thirty seconds and says so in its verdict.
- **A cold start learns the clock well before the settings.** On a bus coming to life, the first
  byte arrived, the clock buffer 19.5 seconds later, and the heating settings buffer only at 39.8
  seconds. For those twenty seconds every settings field is still unknown — so `settingsKnown` is
  driven by the heating buffer alone. A flag that any buffer could set would claim knowledge of
  settings that are all `null`, which is exactly the "unknown versus off" confusion it exists to
  prevent.
- **Frame 0x21 byte 5 is two nibbles, not one enumeration.** `inetbox.py` reads it as a flat
  table in which `0x31` means error and `0x32` fatal error. Real captures disagree: stepping
  through the ventilation levels sweeps the high nibble 0, 2, 3, 4, 5, 6, 7 with the low nibble
  fixed at 1 and `error_code` zero throughout, while running the heater on gas, electricity and
  mix holds the high nibble at 2 and moves the low nibble 1 → 2 → 3. `0x31` therefore occurs
  with no error in four separate captures and `0x32` has never been seen at all. Reporting a fan
  level as a fatal error would tell an owner their heater had failed while it was working, so
  the two halves are decoded separately and a real fault is read from `error_code` and
  `heatingStatus2` instead.
- **`error_code` reports what is currently detected, not a latched fault log.** Error 632 was
  raised by asking a dry boiler to heat. Operationally it appears on the panel while the heating
  runs, clears from the panel once everything is off, and returns hours later when heating is
  started again — so it tracks heating attempts rather than recording that a fault ever happened.
  The underlying condition outlasted all of that: it was finally fixed only by pressing the
  protection switch on the Truma unit by hand, which neither commanding the heating off nor a
  full power cycle of the system achieved.

  Sampling the field once is therefore not enough. In one capture it alternated `0` → `632` →
  `0` → `632` across consecutive pushes seconds apart, while in another it read `632` steadily
  for 140 s and in a third went to `0` and stayed there for 270 s. What drives the alternation is
  not modelled yet; every one of those buffers was `from-cp-plus`, SID `0xBB`, read form, and
  byte-identical apart from the two error bytes and a drifting room temperature. Until it is
  understood, treat a non-zero code as significant, do not treat a zero reading as proof of
  health, and report it alongside the heating state rather than on its own.

- **Two readers on one serial device silently split the byte stream.** An orphaned recorder,
  reparented to init after its SSH session died, held `/dev/serial0` for hours and starved every
  later capture. It looks exactly like a dead bus and is very easy to mistake for a finding
  about the protocol. `tools/capture-remote.sh` now runs the remote recorder under `timeout` so
  it cannot outlive its connection, and the probe verdict mentions the failure mode.
- **The iNet box caches state; a status query never touches the bus.** Two SMS queries — one for
  temperatures, one for heater status — were answered with _no_ bus traffic at all: no upload,
  and the data-pending flag never once left `0xFE` across 1,700 frames.

  This matters more for writing than for reading. Anything emulating the box must **maintain the
  state itself** from the downstream pushes the CP Plus sends unprompted every 30-60 seconds,
  because nothing will ever prompt the bus on demand. An implementation that only gathered state
  when asked would answer a remote query with stale or empty data and look broken in a way that
  never shows up on the wire.

  It also explains an asymmetry visible in every earlier capture: each `0xFF` flag and each
  upload followed a _command_, never a read.

- **An error tracks the physical condition, and outlives the cause by minutes.** The dry-boiler
  fault persisted for at least eight minutes after the heating was switched off, while the
  vessel cooled from 50 °C to 35 °C, and then cleared on its own with nothing acknowledging it.

  Worth knowing before writing anything: a command that removes the cause does **not** clear the
  error. An implementation that waits for `error_code` to return to zero as confirmation would
  conclude its command had failed, and might well retry or report a fault that is merely cooling
  off.

- **Error reporting is confirmed against a real fault.** A boiler left heating with no water in
  it produced error bytes `20 06`, which decode as `bytes[1] × 100 + bytes[0]` = **632** — and
  the panel displayed `632H` while those bytes were on the wire. Until then `error_code` had
  read `00 00` in every capture and the formula was inherited untested.

  The `H` is a subsystem letter the panel adds (heating); it is not in the buffer. The fault
  also produced `heating_status_2` `0x05` "error", listed by inetbox.py but never before seen,
  and a panel-status byte of `0x60` that nobody has recorded.

  Worth knowing for anyone watching for trouble: the fault was signalled **only** through
  `error_code`. `operating_status` never produced inetbox.py's `0x01` "warning".

- **The registration handshake, captured.** Triggering `PR SET` makes the CP Plus enumerate
  every slave by identifier and then assign each one a node address with service `0xB0`,
  addressed to the **broadcast** NAD `0x7F` with the identifier in the payload selecting the
  device. On this bus: `17 46 40 03` → `0x01`, `17 46 00 0C` → `0x02`, `17 46 00 1F` → `0x03`
  (the iNet box).

  Crucially, read-by-identifier has **several selectors**, not one. The CP Plus asks the box for
  pages `0x00`, `0x20`, `0x22` and `0x23`, each with a different answer. Anything impersonating
  the box has to answer all of them, which is the sort of detail that would make a first attempt
  fail for no visible reason.

- **Air conditioning is decoded, and no prior project covers it at all.** It appears in three
  places, which all agree:

  | Carrier      | Layout                                                                            |
  | ------------ | --------------------------------------------------------------------------------- |
  | frame `0x17` | `<sensor16> <setpoint16> <fan> <mode> 00 ff`, broadcast continuously              |
  | frame `0x08` | `<setpoint16> <fan> <mode> 00 00 7b ff`, sent only when something changes         |
  | cid `0x34`   | `<mode> 00 <fan> 01 <setpoint16> 00 00 00 00 <water16>`, uploaded by the iNet box |

  Mode runs sequentially in the panel's menu order: `0x00` off, `0x04` vent, `0x05` cool,
  `0x06` hot, `0x07` auto. Fan speed is `0x70` off, `0x71` low, `0x72` mid, `0x73` high,
  `0x74` **night** — four speeds, not three. **All four modes are attested by a command that
  named them**: vent and cool by SMS, hot and auto each set on its own from the Truma app, which
  produced `0x06` and `0x07` in the buffers the box uploaded. They no longer rest on the order of
  a menu.

  This came from eight SMS commands driving the unit through vent at three speeds and cool at
  22 °C at four, which varies mode and fan independently; a single observation of "cooling"
  would have left the two bytes confounded. **Bytes 0-1 of `0x17` are the unit's own sensor**: the
  same value appears at offset `0x08` of the read form the CP Plus pushes under cid `0x35`, beside
  the Combi's own room reading, and over an hour of the air conditioner heating it climbed from 6
  to 13 °C while the Combi's reading moved by less than a degree.

  **The auto fan cannot be asked for.** `0x77` is what the box writes for the fan whenever the
  mode is auto — in every auto command from the app, whose fan selector is greyed out in that
  mode — while frame `0x17` goes on reporting the speed the unit actually picked. So it is a
  request for the unit to choose, not a speed. The planner writes it for auto and refuses a chosen
  speed there; the push and the frame therefore disagree about the fan in auto, by design and
  nowhere else.

- **The iNet box uploads three different buffers, and all three are now decoded.**

  | cid    | Carries                                                                              |
  | ------ | ------------------------------------------------------------------------------------ |
  | `0x32` | the settings: room and water setpoints, fan level, energy mix, electric power        |
  | `0x34` | air conditioning, plus the energy mix, electric power and water setpoint             |
  | `0x36` | the energy selection: mix and electric power, both mirrored, plus the water setpoint |

  **The sequence is the box's choice, not the CP Plus's demand.** In the 2026-10 session a heating
  or water change produced `0x36`, `0x32`, `0x32` again, then `0x34`, and an air-conditioning
  change the `0x34` buffer twice. In 2026-11 the same box, driven the same way, sent no `0x36` at
  all — for an energy change, `0x32` then `0x34`; for an AC change, one `0x34`; for a change of
  energy _source_ rather than power, two rounds of that pair, the source moving in the first and
  the power in the second, with the command counter jumping seven between them. The CP Plus
  acknowledged every variant. This code keeps the four-buffer heating sequence it has proven on
  the real bus, and uses the box's shorter sequences for the rest.

- **`el_power_level` really is mirrored**, at `0x04` and `0x08`. Every capture before shore power
  ran on gas at 0 W, where a mirror that is always zero is indistinguishable from no mirror at
  all. At 900 W and 1800 W both offsets carry the value, which is what makes the encoder's
  behaviour correct rather than merely untested.

- **`operating_status` reads `0x02` standby, `0x06` starting, `0x07` heating** on this unit, for
  gas, electricity and mix alike — none of which are inetbox.py's `0`, `1`, `4`, `5`. The panel's
  burner icon blinks whenever heating is active regardless of source, which is what `0x07`
  corresponds to.

- **inetbox.py's timer layout is wrong.** It declares the buffer 27 bytes with the schedule at
  `0x16`-`0x1A`; the real one is **24 bytes** with the schedule at `0x13`-`0x17`, so every
  schedule offset there is three too high. Decoded from a timer set to start 05:23 and stop
  21:47 — values chosen so no byte could be mistaken for another, since 23 and 47 are both above
  `0x10` and so rule out BCD.

- **There are three timer buffers, not one**, each being the matching settings buffer with a
  schedule appended: `0x3C`/`0x3D` for heating, `0x3E`/`0x3F` for air conditioning, and
  `0x40`/`0x41` for energy. Times are stored as `(minutes, hours)` byte pairs, and switching the
  timer off clears its active flag while leaving the schedule in place.

- **The write form is not always a prefix of the read form, and both forms of all six commands are
  now known.** It is a prefix for the settings buffer and the clock. For the other four it is a
  layout of its own: the timer's read buffer carries seven extra bytes between the settings and
  the schedule, so applying the read layout to the 18-byte write form would silently produce wrong
  times; the air conditioning and energy read forms are six bytes longer than their write forms
  and put the measured temperatures where the write form has the electric power. Each spec
  therefore carries a `writeFields` layout beside its `fields`, and the decoder picks by direction.

  The four write forms were read off the box's own uploads - the timers from schedules set in the
  app one field at a time, so that only the field changed moved - and the read forms were pinned
  against the settings buffer or the frame `0x17` pushed in the same second, across seventy
  buffers with the heater on gas and on shore power and the air conditioner off, venting, cooling,
  heating and in auto.

- **The clock is the panel's, and the box never writes it.** Command id `0x14` has not appeared in
  a single capture, and `clock_source` has read "manual" in every one. Closing and reopening the
  Truma app, which does sync the box's own clock over Bluetooth, produced no upload, no raised
  flag and no `0x14` across two minutes of recording. The panel does take a `0x14`, though:
  inetbox.py writes one, and so does this node on request - see
  [Setting the clock](#setting-the-clock). Seen on 2026-11-24: the panel applies it within four
  seconds, pushes the clock buffer straight back with the time it was given, and moves
  `clock_source` to `inetbox` (`0x02`) on its own, even though the write echoed `manual`. So the
  byte is the panel's record of who set the clock last, not a request flag.

- **The clock is 24-hour on the wire regardless of how the panel displays it.** Confirmed twice
  over: setting 19:43 reads `0x13` rather than `0x07` with a flag, and switching the panel to
  12-hour display moves `clock_mode` to `0x01` while the hours field stays 24-hour. A consumer
  reading the time should ignore `clock_mode` entirely.

- **The clock's bytes 3-5 are a constant, not an undecoded field.** They read `01 01 00` in
  every capture, survived two deliberate clock changes and a display-mode change, and the panel
  exposes no date to set. inetbox.py calls them `_time_display1/2/3`; whatever they are, they
  are not display-related either.

- **There is a timer buffer per subsystem, and they pad differently.** The heating timer
  `0x3C`/`0x3D` is 24 bytes with seven bytes of padding before its schedule; the air
  conditioning timer `0x3E`/`0x3F` is 22 bytes with five. Same structure - settings, padding,
  active flag, then start and stop as `(minutes, hours)` - but each needs its own layout.
  Switching a timer off clears its flag and leaves the schedule in place.

- **All ten fan-only ventilation levels are confirmed**, by stepping the Combi through them from
  the panel - which is the only place they can be set. The Truma app offers no fan control at all
  until the heating is on, and then only the heating fan level, so there is no writable field for
  ventilation to be found and the state reports it read-only.

- **The water setpoints are confirmed, 200 °C included.** The panel offers water as eco / hot /
  boost rather than as a temperature, and those map to 40, 60 and 200 °C. 200 is obviously not a
  temperature the boiler reaches; it is simply the code for boost, and it was verified on a real
  bus rather than taken on trust.
- **inetbox.py mislabels the heating mode, and this project contradicts it.** It lists `10`
  (`0x0A`) as "boost". It is "high". The correction comes from a remote command rather than
  anyone's recollection: an operator sent their iNet box an SMS setting the fan to HIGH, and the
  buffer the box uploaded in reply carried `0x0A`. The same operator then cycled the panel
  eco → high → boost → high → eco, and the bus showed `0x01` → `0x0A` → `0x0B` → `0x0A` → `0x01`
  — a palindrome whose centre is boost whatever order anyone remembers. Two independent
  observations, neither resting on recollection.

  Two quirks. The field is a fan level, and both SMS and the Truma app offer only eco and high, so
  boost is panel-only. And the panel refused to offer boost at a 17 °C setpoint until the target
  was raised to 23 °C. Truma's CP Plus instructions give the rule: boost is offered only when the
  selected room temperature is more than 10 °C above the current one, and the room was at 9 °C
  that day. Sent over the bus below that threshold (room 12 °C, target 20 °C, 2026-11-13), the
  CP Plus took the write, reported boost for forty seconds, then dropped back to eco by itself,
  and the command was never confirmed. So the truma node sends boost as high unless the rule
  holds, rather than ask for a level the panel will not keep.

- **`operating_status` does not match the documented table.** A real Combi 6 E reported `0x02`
  while idle and `0x06` then `0x07` as the burner lit. inetbox.py lists `0`, `1`, `4` and `5`.
  Rather than guess, unrecognised codes decode as `unknown (0x06)` and keep the raw value.

### The control path

A setting changed remotely - by SMS, or from the Truma app - is the only thing that makes the
iNet box talk rather than answer, and it is the exchange a write implementation has to
reproduce. Captured in full:

1. The box raises frame `0x18` from `0xFE` to **`0xFF`**, "I have an update ready".
2. The CP Plus answers with service **`0xBA`** on `0x3C`, itself segmented, carrying a truncated
   copy of the status-buffer preamble.
3. The box replies on `0x3D` with RSID **`0xFA`**: a first frame `03 10 29 FA 00 1F 00 1E` then
   consecutive frames `0x21`-`0x26`, exactly the segmentation inetbox.py produces.

The surprise is that **one command can produce four buffers**: an undocumented `0x36`, the
settings buffer `0x32`, that same `0x32` a second time, and an undocumented `0x34`. Both of those
ids are twelve bytes, checksum correctly, and carry the water setpoint; their layouts are worked
out above, and the number and order of buffers varies by what changed and by the session.

The **command counter** matters for writing. The CP Plus's settings pushes all carry counter
`0`, but the box's uploads carry an increasing one with irregular steps - `1, 2, 5, 7` for one
command, then `8, 9, 12, 13` for the next - and the CP Plus then answers each upload with a
counter-only `0x0D` buffer that **echoes the box's value back**: an acknowledgement, not a
counter of its own. So `meta.commandCounter` is taken only from the box's uploads, which is the
number a writer must continue from, and the echoed value is kept separately as
`meta.acknowledgedCounter`. An implementation has to carry the value forward rather than assume
it increments by one.

## What is not decoded yet

Honest list, because the undecoded bytes are passed through rather than hidden:

- what makes the master pause and resume;
- the trailing bytes of `0x17` and `0x08`;
- why the settings buffer is sent twice, and why the number of uploaded buffers varies between
  sessions for the same change;
- the layout of the energy timer buffer `0x40`/`0x41` beyond its schedule - the Truma app offers
  heating and air-conditioning timers only, so it cannot be driven from there;
- whether `operating_status` `0x06` really means "starting": it also persisted throughout a
  fault, which fits repeated ignition attempts but is a shorter observation than the rest;
- the seven bytes the timer's read form inserts before its schedule, and the five the
  air-conditioning timer's inserts - zero in every capture;
- the two bytes the energy read form `0x37` inserts at `0x06`, zero in every push but one, which
  carried 22.0 °C while an air-conditioning timer was being set;
- why the command counter advances in irregular steps - reproducibly, +7 between the two upload
  rounds of an energy-source change;
- bytes 6 and 7 of frame `0x20`; 3, 4, 6 and 7 of `0x21`; 4 to 7 of `0x22`;
- `unknown_03` and `unknown_13` in the status command, the first of which lies inside the
  writable prefix, so it is written back blind;
- five bytes of the clock command;
- service `0xB8`, and whatever node `0x01` is.

Several enumerations are also incomplete. An unrecognised code decodes as
`{ code: 0x7a, label: "unknown (0x7a)", known: false }` rather than being dropped, so a capture
will tell you when something new turns up.

Three things the real iNet box never does, which is worth knowing before looking for them in a
capture. The **clock** it never writes: cid `0x14` appears in no capture, and reconnecting the app
over Bluetooth - which does sync the box's own clock - puts nothing on the bus; this node writes
it on request all the same, as inetbox.py does - see [Setting the clock](#setting-the-clock).
**Fan-only ventilation** is panel-only; the app offers no fan control until
the heating is on, and then only the heating fan level. And **boost** is panel-only too: the app,
like SMS, offers eco and high alone.

## Supported traffic

`test/fixtures/*.lin` holds the captures this package is tested against.

The `real-*.lin` ones were recorded from an actual Combi 6 E with a genuine iNet box on the bus:
an idle baseline, the room setpoint moving from off to 21 °C to 23 °C as the burner lit, the
heating modes being cycled, the water setpoint moving between 40 °C and 60 °C, and the air
conditioning being set to cool at 23 °C. The `real-sms-upload-*.lin` ones capture the control
path: a setting changed remotely by SMS, and the four buffers the box uploads in response.
`real-water-levels.lin` and `real-fan-levels.lin` step the water and the heating fan through all
three of their levels, and `real-ac-vent-speeds.lin` / `real-ac-cool-speeds.lin` drive the air
conditioning through vent and cool at every fan speed, and `real-electric-mix.lin` runs the
heater on shore power through gas, electricity and mix at both power levels.
`real-timer-modes.lin`, `real-timer-and-clock.lin` and `real-clockmode-ac-timer-vent.lin` cover
the timers, the wall clock and the ventilation levels. `real-error-632.lin` and
`real-error-clears-and-silent-query.lin` are a genuine fault and its clearing, with the two SMS
status queries that produce no bus traffic at all; `real-prset-registration.lin` is the panel's
PR SET pairing every slave, the one exchange that disappears once the box is unplugged; and
`real-ac-modes.lin` steps the air conditioner through vent, auto and hot from the panel.

A second campaign on 2026-11-02 and 03 put the real box back and drove it from the Truma app over
Bluetooth, one setting at a time. `real-energy-*.lin` are four captures walking the energy
selection gas → electricity 900, electricity 1800 → mix 1800, mix 1800 → mix 900 and mix 900 →
gas, which is what made the energy fields writable. `real-timer-heating-set.lin` and its `-stop-only`, `-temp-only` and `-off`
companions change one timer field at a time, and `real-timer-ac-set.lin` / `-off` do the same for
the air-conditioning timer: together they settle both write forms. `real-ac-hot-from-app.lin` and
`real-ac-auto-from-app.lin` attest the last two AC modes by name, and
`real-ac-cool-long-idle.lin` holds the unit cooling for three minutes to vary the `0x35` read
form. `real-app-heating-over-ac.lin` and `real-panel-ac-over-heating.lin` show the app and the
panel each refusing to run the furnace and the compressor together, and
`real-app-reconnect-silent.lin` is the app reconnecting and writing nothing.
`real-reconnect-no-reregistration.lin` is the iNet box being unplugged from a live bus for 50
seconds and plugged back in, which is what settles whether a restart needs registering again.
`real-master-reboot.lin` is the whole system powered down and restarted, which is the master's
own cold boot rather than a slave's.
`real-wake-and-error-632.lin` catches a bus coming to life with the Combi latched in error 632,
and is the only capture that begins before the first byte — so it is what the cold-start timings
are measured from. `real-ac-on-23.lin` also contains a genuine single-bit
corruption — one frame in roughly nine thousand failed its checksum — which the framer reports
and then carries straight on from.

The rest are synthetic and say so in their headers, including deliberately broken ones: bad
checksums, noise with no sync byte, truncated frames, unanswered headers, a `0x55` inside a
payload, and a message addressed to another slave.

If your heater reports something this node decodes wrongly, the most useful thing you can attach
to an issue is a short capture plus a note of what the panel displayed at the time:

```sh
npx truma-lin capture -p /dev/serial0 -s 30 --note "panel: 21.5 target, gas, boiler 60" bug.lin
```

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

## Where this is going

The control phase's plan, with its current status and how to resume it, is in
[`docs/PLAN.md`](docs/PLAN.md).

## Credits

- The [WomoLIN project](https://github.com/muccc/WomoLIN) did the original protocol decoding and
  recorded the iNet box logs everything else is built on.
- [`inetbox.py`](https://github.com/danielfett/inetbox.py) by Daniel Fett is the implementation
  this one reimplements; its `new-sync-logic` branch in particular worked out the framing and
  resynchronisation logic ported here, comments and reasoning included.

Not endorsed by or affiliated with Truma. It drives a gas appliance; there is no warranty of any
kind.

## License

GPL-3.0-or-later. Both WomoLIN and `inetbox.py` are GPL-3.0, and this project ports their
algorithms and field tables rather than merely reading them, so it is a derivative work and
licensed accordingly.
