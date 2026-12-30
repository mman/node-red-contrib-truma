# The Truma LIN bus, and how this package speaks it

What was measured on a real Combi 6 E with a CP Plus, an Aventa Comfort and a genuine iNet box,
and how the implementation follows from it. None of this is needed to use the package; the
[README](../README.md) is.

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

**How often things are pushed.** The settings buffer (`0x33`) within about two seconds after a
change, then repeatedly two seconds apart while it settles, and 2.4 s after the master's own
boot; at genuine rest it thins out to gaps of ten minutes and more (see
[Things worth knowing](#things-worth-knowing-found-while-building-this)). The clock (`0x15`)
once a minute, on the minute. Air-conditioning and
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
- **The settings buffer is pushed at once on change, about every minute at rest, and sometimes
  not for eleven minutes.** When something changes, extra `0x33` pushes follow roughly two
  seconds apart; a write of ours is confirmed by a push 3 to 94 s later, median 18 s. At rest the
  old "every 57-72 seconds" holds most of the time but is not a guarantee: the gaps in the
  30-minute idle recording are 52, 632, 55, 2, 4, 2, **680**, 60, 60 and 149 seconds, and three
  idle recordings of four to ten minutes fall entirely inside one of those holes - which is how
  this project came to believe the pushes stop at rest, from captures too short to see them
  resume.

  Nine days of journal from a live installation measure the other side of it. The intervals
  between _changes_ there reach 52 hours, so long settled runs are the normal way the system is
  used; across them, 42 of 44 commands found a settings buffer younger than 180 s, which means
  pushes carrying nothing new keep arriving throughout - one command 37 hours into a run with no
  changes was accepted on a buffer less than three minutes old. The two that were refused found
  it 342 s and 610 s old, matching the holes above. So the holes are real, occasional, and not
  something a timeout can be tuned around: every recording is 30 minutes or less, and the journal
  only sees the pushes that carried a change.

  A booting master is the opposite extreme and volunteers everything immediately - after a power
  cycle the settings arrived at +2.4 s. A node joining a bus already in motion waits on the phase
  of whatever cycle it finds: the measured waits were 39.8 s in one capture and 98 s in another,
  but on a settled bus it can be many minutes.

  Consequence for anything that writes: a write merges into the last push, and the age of that
  push is a poor measure of whether it still describes the appliance. Silence means nothing
  changed, not that the picture went bad. See `seedCorroborated` in `src/truma/command.ts` for
  the test that replaces it - frame `0x20` broadcasts the setpoints several times a second, so a
  push it still agrees with is current whatever its age.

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
  also produced `heating_status_2` `0x05` "error", listed by inetbox.py but never before seen.
  The panel-status byte read `0x60` throughout, which looked like a fault code at the time; it
  is not, and turns up in healthy captures too — see the next item.

  Worth knowing for anyone watching for trouble: the fault was signalled **only** through
  `error_code`. `operating_status` never produced inetbox.py's `0x01` "warning".

- **The panel-status byte is a state plus a flag, and two of its values were mislabelled.**
  Frame `0x22` byte 1 looks like an eight-value enumeration. Bit `0x20` is a flag of its own:
  strip it and four states remain, each seen with the flag set and clear — standby
  (`0x00`/`0x20`), boiler off (`0x40`/`0x60`), combi on with the room heating off (`0x50`/`0x70`)
  and heating on (`0xD0`/`0xF0`). **Bit 7 is the "the room is being heated" signal**, and testing
  the whole byte against `0xF0` misses half the cases.

  Inherited from inetbox.py and now disproved: `0xD0` is not "error" and `0x60` is not a boiler
  fault. `real-master-reboot` ends on `0xD0` with its settings buffers reporting eco at 23 °C,
  `operating_status` "on" and `error_code` 0; `0x60` appears in thirteen of the real fixtures,
  including whole runs with `error_code` 0 from first frame to last.

  What the flag means is unsettled. Every flag-clear sighting in the whole capture set falls in
  that one recording, where the flag went clear at the power cut and had not come back ten
  minutes later with the real iNet box answering `0x18` throughout — so it is not "a box is
  registered". A second bus, a CP Plus `C4.04.01` with no box ever registered
  ([danielfett/inetbox.py#54](https://github.com/danielfett/inetbox.py/issues/54)), reports
  `0xD0` for a running gas burner, `0x50` for the fan run-on after switch-off and `0x00` at
  rest: our `0xF0`, `0x70` and `0x20` with the flag clear, which is independent confirmation of
  the pairing and of `0x50`, a value seen exactly once here.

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
  [Setting the clock](REFERENCE.md#setting-the-clock). Seen on 2026-11-24: the panel applies it within four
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

## The control path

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

## What happens on the bus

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

## Who owns the truth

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

**The CP Plus pushes its settings between the request and the upload.** A command puts the bus
into the state where pushes come every minute or two, and the master asks for the upload a few
seconds after the node raises its flag, so this happens.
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

## Measured on the real bus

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
it on request all the same, as inetbox.py does - see [Setting the clock](REFERENCE.md#setting-the-clock).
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
