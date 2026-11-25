# Plan: writing to the bus (emulating the iNet box)

The working plan for the control phase, with its status. The design sections below are the
plan as approved on 2026-10-19; the status section is kept current so that work can resume
from this file alone.

## Status as of 2026-11-25

**0.14.0 released and live.** Deployed to the Pi at 14:54 and tested by Martin from Siri and the
Home app: heating on (eco 20, confirmed in 35 s, counters 2-5), AC on over it (the policy wrote
heating off + AC cool 25 °C, the 0.13.0 default, confirmed in 14 s), AC off (4 s). No warnings,
no adapter reverts. The release is the end of `merged` described under 2026-11-24, plus one
finding from the day:

**Siri "turn on Truma heating" said "not responding" - every time.** The Home app worked, so the
bridge was fine; Node-RED saw nothing at all. With `DEBUG=HAP-NodeJS:*` in the EnvironmentFile
the HAP log showed it: Siri writes `TargetHeatingCoolingState = 3` (Auto) for "turn on", whatever
the picker offers, and the service, declared with `validValues: [0, 1]`, refused it with
`INVALID_VALUE_IN_REQUEST` - which Siri reports as the accessory not responding. "Turn off"
writes 0 and worked. Fix: Auto is now a valid value on all three thermostats (`[0,1,3]` for the
room and the water, `[0,2,3]` for the AC) and `fromCharacteristics` reads it as the thermostat's
own "on"; the state keeps reporting Heat or Cool, so the picker never rests on Auto, and choosing
it in the Home app is just another way of switching on. The cost is a third entry on each
picker. Changed in `CHARACTERISTIC_PROPERTIES`, the example, the README table, and - since the
properties live on the HomeKit service nodes - in the live `flows.json` on the Pi (three nodes,
Node-RED stopped, backup `flows.json.bak-20261125-153858`). Verified: "turn on Truma heating"
over Siri confirmed on the panel at 16:16. The old "turn on the heating fan" phrasing is no
longer needed. HAP debug was removed again at 16:20.

## Status as of 2026-11-24

**Desired state, the clock, and a review.** The one-desired-state merge (`truma/desired.ts`),
live on the test board since 2026-11-13, is joined by a clock write (`{"clock":"now"}`, cid
`0x14`, the way inetbox.py does it) and an adversarial review of the whole diff. Of its ten
findings nine are fixed: the AC switch-on with no setpoint that wrote 0 °C (an AC default, 25 °C,
at every layer); the held command and the uploading phase that had no deadline (every
non-terminal phase now ages in the slave, and the node's sweep tells the worker to cancel); the
boost rule applied and _said_ wherever boost would reach the bus, and a demoted boost remembered
as the high that was sent, so a later request covers it; a carrier's `intent`/`effective` on the
verdicts repeated for what it carried; carried origins re-judged when their carrier is merged on;
`failed` with a seated successor treated as `merged`; a `remember` no longer escalated into a
command while the worker is down.

**The tenth finding, and the end of `merged` (in the working tree, for 0.14.0).** `startCommand`
committed the merge bookkeeping (`absorbedInto`, moving the base's `absorbed` list, cancelling
what the merge drops) _before_ the worker had accepted the command. A worker refusal -
exclusivity, a stale seed, no AC frame - therefore ended the absorbed origins `failed`, or
`cancelled`, while the base they actually ride on went on to confirm. Three fixes and three
adversarial review rounds followed in one afternoon: staging the bookkeeping and rolling it back
(three ways to go stale), then deciding the carrier when the worker ends a command by walking
the node's own list (two regressions, then three more cases where inferring "who replaced whom"
from list order is wrong - out-of-order endings from the slave's deferred notices, a refused
command as carrier, a guard-trip failure read as a replacement - plus a worker crash stranding
passengers). The reviewer's remedy was a `replacedBy` field from the slave. Martin's question
was better: who reads these verdicts? Nobody. `src/adapters/core.ts` follows the state and
`control.pending`, drops its own optimistic value once `pending` covers it, and reverts only on
a terminal `ok: false` for its own latest request; Martin's flows read no phases. The `merged`
chain served output 3 for a hypothetical flow and the log. So it is gone: a replaced request ends
`cancelled` in the worker's own words, terminal, and nothing is carried over - no `merged`
phase, no `mergedInto`, no `absorbed`, no carrier to pick, no map order to trust. The slave does
say which command took the older one's place - `replacedBy` on the notice, at the four places it
replaces one (protocol version 4) - and the verdict carries it, as information for a flow and so
an adapter can tell "superseded" from "failed". A fourth review of the removal found two
regressions, fixed: a worker loss failed the pending commands but never emitted the state, so
`control.pending` kept projecting a dead command; and a replaced _boost_ request reverted the
adapter's tile, because the node sends boost as high and `covers(high, boost)` was false (it is
true now - the high is as far as the node ever takes a boost). With them: every node-side ending
goes through one `endPendingHere` (pending list, status, log, verdict, optional withdrawal),
with the state emitted in the same breath; the worker's terminal updates emit the state at
once too; a redeploy fails what is pending (`node.on('close')`); a late worker word on a command
already ended here is logged, not re-reported; `startCommand` sends before it emits and turns a
throwing `send` into a `rejected`; the in-process `LocalWorkerClient` handles messages on a
microtask, as the forked worker's IPC would, so tests see a deployment's ordering.
A fifth review found nothing a user of the live flow would hit and started contradicting the
fourth on the finer points, which is where reviewing stopped. Taken from it: a worker loss or
redeploy ends a command past `planned` as `unconfirmed`, not `failed` - its buffers may be up
and accepted; the state precedes the verdict wherever the last pending command ends, and a
command ended for a newer one no longer re-emits the unchanged state; one `settle` step for
every ending; a `liveClient()` guard on the three input paths instead of try/catch; and the
`superseded` branch in the adapter core went again, since in the order the node guarantees it
never ran and in the reorder it was written for it compared against a stale pending. `replacedBy`
stays on the output 3 verdict as information; a `failed` with `replacedBy` (retries exhausted,
held command seated) is documented and names its successor in the warning. The desired-state merge itself (one intent laid over the
pending one, `control.pending` showing the whole) is unchanged. Net: ~80 lines fewer than 0.13.0
in `src/index.ts`; `test/node.test.ts` has a worker client that holds messages in order the way
the forked worker's IPC can, a port-corruption guard trip, and a port loss under a pending command.

**Known and left as design:** the merge base is the newest request whether or not the worker has
taken it yet, so a request about to be refused for a missing AC frame can pass its AC section to
the next request and get that one refused too - a lost write, not only a wrong verdict, and
pre-existing since 0.12.0. The real fix is for the node to hold one unanswered command and re-merge
queued requests when the worker answers; that changes how bursts are collapsed, and is for its own
release.

**The clock write, seen on the panel 2026-11-24:** sent `12:44:35` to a panel reading 13:45; it
pushed the clock back 4 s later reading `12:44:35` with `clock_source` flipped to `inetbox` by
itself, and `12:45:00` on its next minute. Confirmed by the node in 3.2 s. The panel ends up
3-4 s behind the host - the time is read at the input and applied when the CP Plus processes
the upload; computing it at upload time in the slave would close that, if it ever matters.

## Status as of 2026-11-03

**A second capture campaign, and one new blocker.** The real iNet box was put back on the bus on
2026-11-02 and driven from the Truma app over Bluetooth, one setting at a time, with Node-RED
stopped so `tools/capture-remote.sh` had the port. Seventeen captures were promoted to fixtures
(45 `real-*.lin` in all) and the suite is over 1,000 tests.

What the session closed:

- **Energy source and electric power are writable.** New `energy` intent section
  (`{"energy":{"source":"mix","power":1800}}`), with the app's own coupling: gas is always 0 W, an
  electric source keeps the power running or takes 900 W, a power alone needs an electric source.
  Four captures walk gas → el 900, el 1800 → mix 1800, mix 1800 → mix 900 and mix 900 → gas, and
  the planner reproduces each one's uploads byte for byte.
- **Both forms of all six commands are decoded.** The write forms `0x3C`, `0x3E`, `0x34`, `0x36`
  from the box's uploads, the read forms `0x35` and `0x37` - previously left undecoded on purpose -
  pinned against the settings buffer or frame `0x17` beside them. `CommandSpec` now carries
  `writeFields` instead of the old `writeFormDiffers` / `writeFormOnly` flags, and timers encode.
- **AC hot `0x06` and auto `0x07` are attested by name**, each set alone from the app; the auto fan
  `0x77` is what the box writes whenever the mode is auto and cannot be asked for (the app greys
  the selector out). Bytes 0-1 of `0x17` are settled as the unit's own sensor - the same value sits
  at `0x08` of the `0x35` read form.
- **Mutual exclusion is the hardware's too**, not only our policy: the panel drops the room heating
  when the AC goes to cool, and the app uploads an AC-off buffer before a heating-on.
- Negatives, each costing a capture and worth not repeating: the box never writes the clock
  (`0x14` in no capture, and an app reconnect writes nothing); no energy timer in the app, so
  `0x40`/`0x41` stays panel-only; fan-only ventilation and boost are panel-only.

**One capture mistake, and what it cost.** Three of the day's recordings turned out to be missing
frames: `pkill` on a running `tools/capture-remote.sh` leaves the remote recorder alive for the
rest of its own `timeout`, so an orphan held `/dev/serial0` and the two readers split the byte
stream - the exact failure the README warns about. A 30-minute capture killed at 15:22 shadowed
everything recorded until ~15:52, and a second kill the next day shadowed a few minutes more.
Four captures were deleted - the three with provable gaps, and one that began inside the window
and whose answers only settled part-way through, which is the orphan expiring mid-recording. The
first clean capture of each day is the first one started after its window closed.

They nearly cost more than three files. Before the loss was found they had been read as evidence
that the master runs a second, pipelined schedule, and that was written up as a blocker against
active mode. The giveaway was that the _master's own_ segmented messages had gaps in them, which
no protocol behaviour can explain. `test/real-capture.test.ts` now asserts that no real fixture
has such a gap, so a lossy recording cannot be promoted again, and `tools/capture-remote.sh`
refuses to record when something already holds the port.

## Status as of 2026-10-22

**Done and proven on the real bus.** The real iNet box has been unplugged, permanently, since
2026-10-19, and this code answers as the box in its place.

| Step                                         | State                                                                                                                 |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 1. Framer header hook                        | done, `src/lin/framer.ts` (`onHeader`, eager `onEvents` sink)                                                         |
| 2. Duties tables and command planning        | done, `src/truma/slave-duties.ts`, `src/truma/command.ts`                                                             |
| 3. `TrumaSlave` state machine                | done, `src/truma/slave.ts`                                                                                            |
| 4. Shadow conformance oracle                 | done, `test/shadow.test.ts` passes on all 25 real captures                                                            |
| 5. Writable port, lint rule, fakes           | done, `src/serial-tx.ts`, `test/fake-port.ts` (`FakeWritablePort`)                                                    |
| 6. Worker core, scripted master, end-to-end  | done, `src/worker-core.ts`, `test/scripted-master.ts`, `test/worker-core.test.ts`                                     |
| 7. Worker process and client                 | done, `src/worker.ts`, `src/worker-client.ts` (+ `LocalWorkerClient` for tests); a thread until 2026-10-22, see below |
| 8. CLI `emulate`                             | done, `src/cli.ts`                                                                                                    |
| 9. P0–P2 on hardware                         | **done** - see "Measured on the real bus" in the README and `test/fixtures/real-emulated-*.lin`                       |
| 10. Node-RED node, persistence, help, README | done, `src/index.ts`, `src/persist.ts`, `src/truma-inetbox.html`                                                      |
| 11. Intent vocabulary, policy, control view  | done, `src/truma/intent.ts`, `policy.ts`, `control.ts`; verified on the real bus 2026-10-21                           |
| 12. HomeKit adapter                          | done, `src/adapters/homekit.ts`, `src/homekit-node.ts`, `examples/homekit.json`                                       |
| 13. Victron adapter                          | done, `src/adapters/victron.ts`, `src/victron-node.ts`, `examples/victron.json`                                       |
| 14. P3 Node-RED integration on the Pi        | done - installed 2026-10-22 (first deploy crashed, see below, fixed); both adapters live on the Pi since, see "P4"    |
| 15. P4 soak                                  | **ongoing** since 2026-10-22: the node is the permanent box; see "P4, as it stands" under "How to resume"             |

Hardware results (2026-10-19): live shadow against the real box 3,357 answers compared, 0
mismatched; guard passed with the box removed; poll-only 39/39 echoes; full duties 129/129;
no-op write asked for and acknowledged (counters 1–4); heating eco 19 °C confirmed by the push
and on the panel (operating 2 → 6 → 7), then off; AC vent low then off, each two `0x34` uploads
byte-identical to the real box's. Latency header→write p99 0.9 ms, header→echo p99 16 ms, worker
loop p99 < 2 ms. Every one of ~1,300 answers had its echo verified; zero mismatches.

Facts learned on the day, already folded into code and README: the CP Plus accepts a command
counter restarting at 1; a no-op write gets no prompt settings push, so a command whose uploads
are all acknowledged while the last push already matches is confirmed on the acknowledgement;
`operating_status 6` is "starting"; the identifier-poll cadence is 572 ms with or without a box
(one per 11-slot cycle), so it is not an acceptance signal - the upload path is.

**The permanent install is in (2026-10-21)** and P2 was re-verified on it, so the writes above are
not a bench result: the wiring they ran through is the wiring that stays. The bus probes healthy -
206 frames, 0.00% checksum errors, all seven ids, 51.3 ms median gap, and the documented 10-12 s
master rest. Heating was set to eco 23 °C and confirmed on the panel by Martin, then off with the
heater stopping; 291 and 257 answers sent, every echo verified, 0 mismatched, 0 missing, 0 foreign,
4 uploads each, confirmed on counters 1-4 both times. Latency header→write p99 0.75 ms, worker loop
p99 1.6 ms. Recorded in `captures/write-heating-eco-23.lin` and `-off.lin`, kept local and not
promoted to fixtures: `real-emulated-write-eco-19.lin` and `-write-off.lin` already assert the same
upload sequence, so a second pair would only restate it.

Fixed the same day: `probe` counted every `0x3D` answer as a real iNet box, so on this box-less bus
it reported one and warned against transmitting while the guard correctly went ahead - the one
output that would talk you out of a safe write. It now uses the guard's two signals, an answer on
`0x18` or a `0x3D` answer carrying NAD `0x03`. Measured with nothing of ours transmitting, `0x3D`
is answered under NAD `0x01` and `0x02` - the Combi and the panel speaking for themselves. That
recording is committed as `test/fixtures/bus-nobox-idle.lin`, the first of a bus with no box on it,
and drives the probe in `test/cli.test.ts`. It is deliberately outside the `real-` prefix the
shadow corpus globs: with no box answering there is nothing to shadow, and the poll assertions
fail on it.

**The control interface (2026-10-21, evening).** Decided with Martin and built the same day: the
node's input is now the intent vocabulary only (`{"heating":{"on":true,"target":19}}`,
`{"water":{"mode":"hot"}}`, `{"ac":{...}}`; the planner's field names are gone from the input,
the node being unpublished); heating and air conditioning are kept mutually exclusive by a policy
in the worker, in front of the planner, with every AC mode counting and water independent; the
state carries `control`, a flat view with `active` derived from the signals the captures vouch
for (`cpPlusDisplayStatus 0xf0` for the room, `heatingStatus 0x11/0x31` for the boiler, the
panel's status byte 0x05 holding a fault while the code alternates); output 3 carries the intent,
what is actually written, and a verdict. Fan-only ventilation stays read-only: no capture shows
a writable field for it.

Verified on the real bus with the CLI, five writes, every one confirmed by the CP Plus with every
echo verified: heating on (eco 19); AC vent over it → the planner reported "also heating off",
four buffers, room off on the panel; heating on over the vent → "also air conditioning off";
water eco with heating left at eco 19 and the AC off; then everything off. The captures are on
the Pi as `~/truma-emulate/verify-{1..5}-*.lin`.

Two adapter nodes, one per role, both on a shared pure core (`src/adapters/core.ts`) that shows
a change as done at once and takes it back on a refusal or when no verdict comes. HomeKit: a Room
Thermostat with a linked Fan for the heating level, a Water Thermostat with a linked Switch for
boost, an AC HeaterCooler with a linked Fan for ventilation, and three TemperatureSensors; the
Characteristic Properties JSON is served to the editor and held to the README and the example by
a test. Victron: toggle, stepped (Martin's choice over dropdowns: an on/off with segments, which
the GX numbers from 1 and never labels, so the name carries the legend) and temperature-setpoint
virtual switches and three virtual temperature sensors, with the GX ignored until the heater has
reported. Neither has been run against a real Home app or GX yet - that is P3's manual checklist.

**P3 began (2026-10-22)** and found the one thing the CLI could not: with the package installed
into `~/.node-red` and a passive `truma` node deployed, Node-RED aborted (SIGABRT) the moment the
port produced bytes - `Poller::onData` in `@serialport/bindings-cpp` running on the main thread's
loop, "Entering the V8 API without proper locking", because the binding does
`uv_poll_init(uv_default_loop(), …)` and so cannot live in a worker thread. The worker is now a
child process (`fork`, advanced serialisation), which gives it its own loop and heap and means a
worker crash no longer takes Node-RED down. `test/worker.test.ts` now drives the real worker
through a pseudo-terminal with bytes flowing, which the thread would have failed. Also found and
fixed on the Pi that day, neither ours: Node-RED had been running on Node 20 and the system now
has Node 22, so `node-red-contrib-ble-scan`'s native module blocked every flow from starting until
rebuilt; and Tailscale subnet routing was advertised with IP forwarding off.

### How to resume (kept current; last 2026-11-24)

- Repo: `/Users/mman/Developer/mman/node-red-contrib-truma`, branch `main`; `git status -sb`
  says what is pushed. `npm ci && npm run lint && npm run typecheck && npm test && npm run build`
  - 1,137 tests in 36 files. Released 0.13.0 on 2026-11-24, tagged `v0.13.0` (the first tag);
    the working tree on top of it is 0.14.0 material. Three nodes in `package.json`
    (`truma-inetbox`, `truma-homekit`, `truma-victron`), the editor files copied from `src/*.html`
    by the build. A release is `npm version <v> --no-git-tag-version`, a status entry here, `npm
pack`, one commit titled `Release <v>: …`, tag `v<v>`, push.
- The Pi: `192.168.43.2`, `/dev/serial0`, Node-RED as the `nodered` systemd unit (`mman` may
  `sudo systemctl restart nodered`), project `node-red-dashboard-ismove`. The package is
  installed into `~/.node-red` from a tarball (`file:` dependency), not from npm. The deploy
  recipe that works: `npm pack` here, `scp` the tarball to `/tmp` on the Pi, back the installed
  package up with `cp -a` into `/tmp`, `rm -rf ~/.node-red/node_modules/node-red-contrib-truma`
  (a same-version reinstall is otherwise not picked up), `npm install /tmp/<tgz>`, restart. The
  guard re-runs on every restart and full deploy; it has passed every time.
- The live flow: one `truma-inetbox` node on the Truma tab, mode `active`, confirmed, room
  default 20 °C, persist off, outputs 1 and 3 fanned out to the HomeKit and Victron adapter tabs
  through link nodes (wires cannot cross tabs), their requests linked back to the input. An
  inject sends `{"clock":"now"}` once 60 s after start (no daily repeat yet). Nothing else in
  the flows reads phases, `ok` or intents. Edit `flows.json` directly rather than importing
  (import remaps ids and breaks the wiring), after a backup, with Node-RED stopped.
- The CLI is still the tool for a bench measurement: `node dist/cli.js emulate --mode active
--i-removed-the-inetbox ...`, always under `timeout`, and never while Node-RED holds the port
  - two readers split the byte stream, and the result looks exactly like a dead bus (2026-11-03).
- The bus has had no iNet box on it since 2026-10-19. The CP Plus polls for one indefinitely
  and takes it back without registration; our node is the box.

### P4, as it stands

The soak was never a separate phase: the node has been the permanent box since 2026-10-22, with
Martin's household driving it from the Home app and the GX, and every release since went live
the day it was built. What it has shown:

- **One real fault, found by the soak and fixed in 0.11.0 (2026-11-09).** The adapters and the GX
  controls talked to each other: a value moved twice within a second by the exclusivity came
  back late and was read as a person's gesture, and the two sides fed each other over 10,000
  commands in minutes. A value now counts as ours for 20 s (`ECHO_WINDOW_MS`), and a loop breaker
  stops an adapter at 8 requests per 10 s. The journal carries the trail if anything like it
  recurs. One unattributed `{"heating":{"on":false}}` 28 s after a restart the same day has not
  been seen again.
- **Writes confirm.** Every command and clock write watched on the panel since 2026-10-19 has
  been confirmed by the CP Plus, with every echo verified; the one-desired-state merge has been
  live since 2026-11-13 under real rapid-fire use from HomeKit and the GX.
- **Not measured as the plan asked:** guard trips, missed `0x18`, memory and loop delay over days
  have not been collected from the live node - the journal is volatile and the debug tracing was
  turned off on 2026-11-24. Worth one deliberate pass: the worker's `stats` (guard, echo and
  stale counters, latency, `loopDelayP99`) sampled daily for a week, and the worker process's RSS
  from `ps` on the Pi beside them, since the statistics carry no memory figure.

### Remaining

1. **Release 0.14.0** - replaced requests end `cancelled`, the worker's death fails what it held,
   the state leads the verdict - once it has run on the Pi for a few days.
2. **A week of numbers for P4**: sample the worker statistics daily from the live node; 0 guard
   trips, 0 missed `0x18`, flat memory, stable loop delay closes it. Add a daily `{"clock":"now"}`
   repeat to the live flow while there; compute "now" at upload time in the slave only if the
   3-4 s lag ever matters.
3. Optional: `uploadSequence: minimal` experiment (single `0x32`) to learn what the extra buffers
   are for - the 2026-11 box sent fewer buffers for the same changes and the CP Plus accepted
   them, so the extras may simply be belt and braces; the `--delay-ms` sweep beyond 12 ms to find
   the real acceptance window. _Energy source and electric power are done, 2026-11-03._
4. Open protocol questions (not blocking): command ids `0x0b` (registration only) and
   `0x17`-as-cid; what the `ventOrOperating` low nibble counts; what drives the `error_code`
   alternation during a fault. _What makes the master pause is answered: the heater running._

The P3 checklist of 2026-10-22 is done in use rather than in one sitting: the Home app shows three
Thermostat cards (heating with a linked fan at 33/67/100 %, hot water, AC with a linked fan) and
three sensors; the GX shows two stepped-switch groups with labels from Martin's gui-v2 branch;
heating, water and AC are all driven from both and confirmed on the panel. The two open points
are settled: the fan percentages read fine, and a fan linked to a Thermostat gets a slider under
the tile's settings (a fan linked to a HeaterCooler gets no tile at all, which is why the AC is a
Thermostat too).

---

## Context

Step 1 is done: `node-red-contrib-truma` listens to the Truma LIN bus, decodes everything the
real iNet box and the CP Plus say to each other, and has 25 byte-exact real captures. The next
step is the one the project exists for: **changing heater settings from Node-RED**. On this bus
the only way to write is to _be_ the iNet box - answer the CP Plus as LIN slave NAD `0x03` - so
the real box must come off the bus and ours must take its place permanently.

Decisions made by Martin (2026-10-19):

- **Replace the real iNet box permanently.** Production robustness is required; SMS/app control
  via the real box goes away and Node-RED becomes the remote control.
- **The timing-critical slave runs in a `node:worker_threads` worker inside the npm package**,
  owning the serial port; the node talks to it by messages. A separate daemon only if
  measurements prove the worker cannot meet the deadline. (Measurements say it can.)
  _Revised 2026-10-22: a child process, not a thread. serialport's binding polls the device on
  the process-default libuv loop, so from a worker thread its callbacks land on Node-RED's main
  thread and V8 aborts the whole instance - which it did on the first deploy. Same messages, own
  heap, and a crash in the worker can no longer take Node-RED down._
- **First writable controls:** room setpoint + heating mode (off/eco/high/boost), water setpoint
  (off/40/60/boost=200), and air conditioning (mode, fan, setpoint). Energy source / electric
  power deferred (fields are seeded through unchanged).

Everything stays test-first and the purity rule stands: `src/lin/**` and `src/truma/**` do no I/O,
time enters as `tMs`, eslint enforces it.

## What the captures settle (design inputs, all measured)

- **Slave duties** the real box performs: answer `0x18` every poll - `FE FF×7` idle, `FF×8` when
  an upload is pending; answer Read-by-Identifier for `17 46 00 1f` on three pages only: `0x00`
  (broadcast) → `03 06 f2 17 46 00 1f 00`, `0x20` (addressed) → `03 04 f2 03 01 05 ff ff`, `0x22`
  → `03 04 f2 03 07 00 ff ff`. Heartbeat `03 05 b9 00 1f 00 00 ff` → `03 02 f9 00 ff ff ff ff`.
  `0xBB` download → ack `03 01 fb ff…`. Assign NAD → `03 01 f0 ff…` (once-ever at PR SET).
  `0x3D` polls with nothing queued are left unanswered.
- **Write path:** flag `0x18` = `0xFF` → CP Plus sends segmented `0xBA` → we answer on successive
  `0x3D` polls with 7 frames (`03 10 29 fa 00 1f 00 1e`, then `03 21..26`) carrying a 38-byte
  status buffer. A heating command is four buffers `0x36, 0x32, 0x32, 0x34`, one `0xBA` round each
  (~2 s apart); the flag stays `0xFF` through all four; an AC command is the `0x34` buffer twice.
  Counters step +1 per upload. After the flag drops the CP Plus pushes one counter-only `0x0D`
  per uploaded buffer, echoing each counter, interleaved with `0x33` pushes carrying the new
  values. That is "confirmed".
- **Seeding:** the write form zero-fills, so every write is merged into the last from-cp-plus
  `0x33` of this session. The box writes the AC fan as `0x70` and the setpoint as `0` for both
  off and vent.
- **Timing:** one frame slot every 52 ms; a slave must start within ~5 ms of the PID; the real
  box answers inside the kernel's receive window. Measured for us: p99 0.9 ms to the write.
- **Presence is only needed for writing.** The CP Plus keeps pushing `0x33`/clock to NAD 3 while
  nothing is there, and polls for the box indefinitely. Settings arrive every 57–72 s at rest.
- **Echo:** LIN is single-wire; our bytes come back on RX. The framer completes the frame from the
  echo and the slave verifies echo == sent - the collision detector.
- **Bus idling:** ~5–7 s on, ~10–12 s off at rest; a sequence resumes where it stopped.

## The model

```
Node-RED process                          worker process (owns the port)
┌────────────────────────┐   messages    ┌──────────────────────────────────────────┐
│ truma-inetbox node     │◄────────────►│ WorkerCore                                │
│  input: commands       │  command /    │  LinBus(writable port) ─ framer.onHeader ─┐│
│  out1 state, out2 events│  state /     │  TrumaSlave (pure)  ◄── decoder events    ││
│  out3 command lifecycle │  chunk rx|tx │  guards: listen → arm → runtime trip       ││
│  CaptureWriter, persist │  tx-state    │  port.write(prepared 9 bytes) ◄────────────┘│
└────────────────────────┘               └──────────────────────────────────────────┘
```

Hot path, synchronous: port `data` → `framer.push` → `onHeader(id)` fires the moment `0x55` +
valid PID is seen → `slave.onHeader` returns a prebuilt `data+checksum` → `port.write` (if TX
enabled) → frame completes from the echo → `slave.onFrame` verifies → decoder → state. The slave
is pure and returns notices; the worker performs I/O. Three modes: `passive` (port type has no
`write`), `dry-run` (reports `would-tx`, never writes), `active`.

## Safety gates

1. **Mode** `passive` (default) | `dry-run` | `active`; `active` requires `confirmActive` in the
   node and `--i-removed-the-inetbox` on the CLI.
2. **Collision guard before TX**: listen 20 s (longer than the idle cycle), require ≥3 unanswered
   `0x18` polls, zero answered `0x18`, zero NAD-03 `0x3D` frames, `inetboxPresent === false`. No
   polls at all → keep waiting; never arm on silence.
3. **Runtime guard:** any foreign answer, any echo mismatch, or 3 consecutive missing echoes →
   TX disabled, command in flight failed, status red; re-arm by redeploy or `enable-tx`.
4. **Write seed gate:** a command needs a from-cp-plus `0x33` from this session within 180 s (and
   a `0x17` within 10 s for AC). Persisted state is never a seed.
5. **Field rules** in `validateCommand`: room null/<5 → off; off → target 0; mode without target
   → default (18); room 5–30 integer; water ∈ {0,40,60,200}; AC mode/fan enumerated, target
   16–30, off/vent → fan `0x70`/setpoint 0 as the box does; energy fields seeded through.
6. **Rate limit:** one sequence in flight, never interrupted; a newer planned command replaces
   an older planned one.

## Responder state machine (per command)

```
idle ─queueCommand─▶ validating ─ok─▶ planned (flag := FF)
                        │reject            │ 0xBA complete
                        ▼                  ▼
                     rejected        uploading (buffer k, frame i/7)
                                        │ 7 frames handed out   │ frame went stale (>1 s)
                                        ▼                       ▼
                                 buffer k sent            retry same buffer, new counter, max 3 → failed
                                        │ k<N → planned (flag stays FF)
                                        │ k==N → flag := FE ─▶ awaiting-ack
                                               0x0D for every counter ─▶ acked
                                                 (seed already matches ─▶ confirmed)
                                               from-cp-plus 0x33 prefix == sent ─▶ confirmed
                                               window (90 s) closes, all acked, never matched ─▶ rejected-by-panel
                                               window closes otherwise ─▶ unconfirmed
planned: no 0xBA in 30 s → stalled; 120 s → failed; no 0x18 poll for >20 s → bus-quiet
```

## Node-RED surface

_As approved 2026-10-19. Superseded on 2026-10-21: the input is the intent vocabulary
(`{"heating":{"on":true,"target":19}}`, `{"water":{"mode":"hot"}}`, `{"ac":{...}}`,
`{"energy":{...}}`, `{"remember":{...}}`, `{"clock":"now"}`), and the README is the reference._

- Input: `{ targetTempRoom?, heatingMode?, targetTempWater?, ac?: {mode?, fanSpeed?, targetTemp?} }`;
  empty/`"get"` = state; `{command:'enable-tx'}`. Invalid → `done(err)`, nothing queued.
- Outputs: 1 state (+ `meta.mode`, `meta.txEnabled`, `meta.persistedAgeMs`), 2 events, 3 command
  lifecycle `{id, phase, detail, counters, requested}` on a message carrying the input's properties.
- Config: mode, confirmActive, persist, defaultTargetTempRoom, commandTimeoutS; hidden test knobs
  `listenMs`, `seedMaxAgeMs`, `uploadSequence`, and the reconnect/watchdog/silence intervals.

## Test strategy (all in place)

- `test/shadow.test.ts`: every real capture replayed with our slave standing in for the box;
  every answer compared byte for byte; commands queued when the real box's flag rose and the
  full 7-frame uploads compared.
- `test/emulated-writes.test.ts`: our own writes on the real bus, acknowledged and confirmed.
- `test/slave.test.ts`, `test/command.test.ts`, `test/slave-duties.test.ts`: the pure core.
- `test/worker-core.test.ts` with `test/scripted-master.ts` and `FakeWritablePort` (echo can be
  corrupted or swallowed): guards, dry-run, full command cycle, statistics.
- `test/node.test.ts`: the node through `LocalWorkerClient`, including a command from a flow
  message to `confirmed`, mode gating, persistence. `test/worker.test.ts`: the real thread.

## Risks → how they are detected

| Risk                              | Detected by                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------- |
| Response too late for the CP Plus | header→write/echo in `stats`; measured p99 0.9 / 16 ms; 12 ms extra still clean |
| Echo handling wrong               | `echoMismatch`/`echoMissing` counters; corrupt-echo tests                       |
| Counter desync                    | per-counter `0x0D` comparison; the CP Plus accepts restarts at 1 anyway         |
| `0x34`/`0x36` seeding wrong       | shadow oracle over SMS + AC fixtures; the real writes matched byte for byte     |
| GC pauses in the worker           | `loopDelayP99` in stats; `--max-semi-space-size` on the worker process          |
| Port ownership across deploys     | client close→closed→terminate; registry; P3 redeploy test                       |
