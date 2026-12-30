# Node reference

Every setting, message and status of the `truma` node. For installing and first use, start with
the [README](../README.md); for the HomeKit and Victron adapter nodes, see
[INTEGRATIONS.md](INTEGRATIONS.md).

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
| Settings max age       | `900` s        | How old the last settings push may be when the display frames cannot confirm it. See below.             |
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
     flight. `active` means heating right now: for the room it is the panel-status bit that is
     set only while the room is being heated (`operating_status` says 7 for water-only and
     fan-only too), for the boiler it is its status reading "heating" rather than "done". `fault.active` holds while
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
   [Who owns the truth](PROTOCOL.md#who-owns-the-truth)). If the worker goes away with commands pending, or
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
[Things worth knowing](PROTOCOL.md#things-worth-knowing-found-while-building-this)). The rule is applied to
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
refused.

**How old that push may be** is the one setting worth understanding. The CP Plus pushes within
seconds of anything changing, and about every minute once everything is settled - but not
dependably: it has been seen to go eleven minutes without pushing, for no visible reason and with
nothing wrong. So age alone is a poor test of whether the push still describes the appliance, and
a short limit refuses perfectly good changes whenever one of those gaps happens to fall under
them. What settles it instead is frame `0x20`,
broadcast several times a second: when the setpoints it reports still match the push, the push is
current whatever its age, and the write goes ahead. **Settings max age** applies only when the
display cannot confirm it - a bus where the Combi has stopped broadcasting, or a panel holding
setpoints the push does not know about. The heating mode and the electric power level appear in no
display frame, so those two rest on the age limit alone.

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
[Things worth knowing](PROTOCOL.md#things-worth-knowing-found-while-building-this)), so unlike every other
buffer this node writes, this one is held to inetbox.py's bytes rather than to a capture of the
genuine box. Watched landing on a real CP Plus on 2026-11-24: a panel running an hour fast was
sent `12:44:35`; four seconds later it pushed its clock buffer back reading exactly `12:44:35`
with `clock_source` changed from `manual` to `inetbox` - by the panel itself, the write had echoed
`manual` - and its next on-the-minute push read `12:45:00`. The panel applies the time when it
processes the upload, three to four seconds after the message arrived at the node, so its clock
runs that far behind the host's until the next sync; to the minute, as displayed, it is right.
