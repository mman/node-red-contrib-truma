# Apple Home and Victron GX in detail

How the two adapter nodes, `truma homekit` and `truma victron`, are set up and why they behave as
they do. The short version is in the [README](../README.md).

The truma node speaks in intents and reports a control view; the adapter nodes in this package
translate between that and two outside systems. Each adapter is one node per role, wired the same
way: the truma node's state output (1) and command output (3) into the adapter's input, the
outside system's node output into the same input; the adapter's output 1 to the outside system's
node, output 2 back to the truma node. A change from outside is shown as done at once and sent to
the heater as an intent; the CP Plus confirms within about half a minute, and if it refuses, or
nothing comes back within the revert time, the real values are shown again and the node warns.

## HomeKit, through node-red-contrib-homekit-bridged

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

## Victron GX, through node-red-contrib-victron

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
