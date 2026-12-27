# node-red-contrib-truma

Control your Truma heating, hot water and air conditioning from Node-RED, from the Apple Home app
and from a Victron GX display.

The package takes the place of the Truma iNet box. A Raspberry Pi with a small LIN bus adapter
connects to your Truma system and answers the CP Plus control panel the way an iNet box would, so
you can read and change the settings from your own flows. Ready-made flows for Apple Home and
Victron gui-v2 are included. The package itself runs locally in your vehicle and needs no
cloud service or account. With internet access, for example over 5G, you can also control it
remotely.

### In the Apple Home app

<img src="https://raw.githubusercontent.com/mman/node-red-contrib-truma/main/docs/images/apple-home.png" width="700" alt="Apple Home app showing tiles for Truma AC, Truma Heating and Truma Hot Water, each with its current temperature and all switched off, next to a door lock and an Apple TV">

Heating, hot water and air conditioning appear as ordinary Home accessories. Each tile shows the
current temperature; tap it to switch the appliance on or off and to set the temperature or level.
The door lock and Apple TV in the picture are not part of this package.

### On a Victron GX display

<img src="https://raw.githubusercontent.com/mman/node-red-contrib-truma/main/docs/images/victron-gui-v2.png" width="700" alt="Victron gui-v2 showing two cards: Truma AC with mode, temperature and fan controls, and Truma Heating with heating, temperature and hot water controls">

The same settings on the GX device's switch pane: mode, temperature and fan speed for the air
conditioner, and heating level, temperature and hot water for the heater. The named buttons need a
gui-v2 change that is [still under review](https://github.com/victronenergy/gui-v2/pull/3372);
until then the buttons are numbered, and each control's name explains the numbers.

_Both screenshots are from the author's motorhome. The included flows create the same Truma
controls, with slightly different names and grouping._

### From anywhere

You can also control your Truma while you are away, for example to warm up the vehicle before you
return. For this the Raspberry Pi needs internet access, for example through a 5G router in the
vehicle, and so does the device that provides the remote connection:

- **Apple Home** needs a [home hub](https://support.apple.com/en-us/102557), such as an Apple TV or
  HomePod, in the vehicle.
- **Victron** needs the GX device connected to the VRM portal with full access. You then use its
  display through Remote Console.

Without internet access, everything keeps working inside the vehicle.

## What you can control

| Appliance        | Settings                                                            |
| ---------------- | ------------------------------------------------------------------- |
| Room heating     | Off, Eco, High or Boost, 5–30 °C                                    |
| Hot water        | Off, Eco (40 °C), Hot (60 °C) or Boost                              |
| Air conditioning | Off, Vent, Cool, Hot or Auto, 16–30 °C; fan Low, Mid, High or Night |
| Energy source    | Gas, electricity or mix, at 900 or 1800 W (from Node-RED flows)     |
| Panel clock      | Set from the Raspberry Pi's time (from Node-RED flows)              |

You can also read the room, water and air conditioner temperatures, and the error code when the
panel reports a fault.

## Before you start

> [!WARNING]
> This connects a device of your own to the control bus of a gas appliance. Truma's terms treat
> that as an unapproved modification, and defects attributed to it fall outside their warranty.
> There is no warranty of any kind on this package either. Use it at your own risk.

**It replaces a real iNet box; the two cannot work together.** If you have one, you must unplug
it before this package may control anything, and you lose Truma's own app and SMS control while it
is unplugged. The CP Plus panel keeps working as before.

## Requirements

- **A Truma system with a CP Plus panel marked "inet ready".** Tested with a Combi 6 E and an
  Aventa Comfort air conditioner. Other models have not been tested.
- **A Raspberry Pi** with Node.js 22 or newer and Node-RED 3 or newer. Tested on a Raspberry Pi 4.
- **A LIN bus adapter** (LIN to UART transceiver) and an RJ12 cable. The
  [inetbox.py hardware guide](https://github.com/danielfett/inetbox.py#hardware-requirements)
  shows which adapter to buy and how to connect it, with pictures. This package uses the same
  wiring.
- For Apple Home:
  [node-red-contrib-homekit-bridged](https://flows.nodered.org/node/node-red-contrib-homekit-bridged).
- For Victron:
  [@victronenergy/node-red-contrib-victron](https://flows.nodered.org/node/@victronenergy/node-red-contrib-victron)
  and a GX device. The included flow was made for Venus OS 3.80.

## Getting started

### 1. Connect the adapter

Follow the [inetbox.py guide](https://github.com/danielfett/inetbox.py#hardware-requirements).
In short:

| Adapter pin  | Connects to                            |
| ------------ | -------------------------------------- |
| `12V`        | The 12 V supply that powers the Truma  |
| `GND`        | RJ12 pin 5, and a ground pin on the Pi |
| `LIN`        | RJ12 pin 3                             |
| `TX`         | GPIO 15 on the Pi                      |
| `RX`         | GPIO 14 on the Pi                      |
| `INH`, `SLP` | Not connected                          |

The RJ12 cable goes into any port on the Combi, or into a splitter between the Combi and the
CP Plus. **If a real iNet box is still plugged in, leave `RX` disconnected until you have removed
it.** Without that wire the Pi can listen but cannot disturb the bus.

### 2. Prepare the Raspberry Pi

Turn the serial port on, turn the serial console off, and allow your user to use the port. Run
this as the user that runs Node-RED:

```sh
sudo raspi-config nonint do_serial_hw 0
sudo raspi-config nonint do_serial_cons 1
sudo adduser "$USER" dialout
```

On a Raspberry Pi with built-in Bluetooth, such as the Pi 4, also add this line to
`/boot/firmware/config.txt`. It gives the adapter the better of the two serial ports and turns
the Pi's own Bluetooth off:

```
dtoverlay=disable-bt
```

Then restart the Pi. If you run inetbox.py, stop it, because only one program can use the port.

### 3. Install the package

```sh
cd ~/.node-red
npm install node-red-contrib-truma
```

Before you restart Node-RED, check that the Pi hears the Truma bus. Nothing else may be using the
port, so stop Node-RED first if it already has a `truma` node:

```sh
npx truma-lin probe -p /dev/serial0
```

This listens for about thirty seconds and only listens. It tells you whether the connection is
good, what the likely cause is if not, and whether an iNet box is still answering. Then restart
Node-RED.

### 4. Take control

1. Unplug the real iNet box if you have one, and connect the adapter's `RX` pin.
2. In Node-RED, add a **truma** node, or import one of the flows described below.
3. Set its **Mode** to _active_, tick the confirmation that the iNet box is disconnected, and
   deploy.

A new node only listens until you do this. Even in active mode it first listens for twenty
seconds, starts only if no other iNet box answers, and stops if one appears later. The node shows
a green dot once it knows your settings, which can take a minute or two.

## Apple Home

In Node-RED, choose **Import → Examples → node-red-contrib-truma → homekit**. The flow gives you:

- **Heating**: on, off and temperature. The Eco, High and Boost levels are a fan slider in the
  tile's settings, at 33, 67 and 100 %.
- **Hot Water**: on, off and three levels on the dial: 40 is Eco, 50 is Hot and 60 is Boost.
- **Air Conditioner**: on, off and temperature, with the fan speed in the tile's settings.
- Three temperature sensors: room, water and air conditioner.

Choose your HomeKit bridge in each service node that says `REPLACE-WITH-YOUR-BRIDGE`, set the
`truma` node up as in step 4, deploy, and add the bridge in the Home app.

Siri works too: "turn on the heating", "set the heating to 21 degrees", "turn off the air
conditioner". If you rename the accessories, use your own names.

## Victron GX

Choose **Import → Examples → node-red-contrib-truma → victron**. The flow adds these controls to
the switch pane of your GX device:

- **Heating** and **Hot water**: off and three levels.
- **AC** and **AC fan**: off and four modes or speeds.
- **Heater setpoint** and **AC setpoint**: temperature sliders. They never switch anything on;
  while an appliance is off, they set the temperature it will start with.

The room, water and air conditioner temperatures appear as sensors, so VRM can graph them. Set
the `truma` node up as in step 4 and deploy.

**To use Apple Home and Victron together**, keep only one `truma` node, because only one can use
the serial port. Import both flows, delete the second `truma` node, and connect its adapter nodes
to the first in the same way. Changes made in one place then show up in the other.

## Your own flows

Send the `truma` node only what you want to change:

```json
{ "heating": { "mode": "eco", "target": 19 } }
{ "heating": { "on": false } }
{ "water": { "mode": "hot" } }
{ "ac": { "mode": "cool", "fan": "low", "target": 22 } }
{ "energy": { "source": "mix", "power": 1800 } }
{ "clock": "now" }
```

The first output sends the current state whenever it changes. `msg.payload.control` has the
values you will usually want, such as `control.heating.current` and `control.water.mode`. The
third output tells you whether each change was confirmed. The
[node reference](docs/REFERENCE.md) lists every setting and message.

## Good to know

- **Changes take about half a minute.** Apple Home and the GX show your change at once, while the
  panel takes a while to confirm it. If the panel refuses, they return to the real value.
- **Heating and air conditioning do not run together.** Switching one on switches the other off.
  You can turn this rule off in the `truma` node.
- **Boost needs a difference of more than 10 °C** between the room and the temperature you set.
  This is Truma's rule. Below it, the package asks for High instead. It does not apply to hot
  water.
- **Changes made on the CP Plus panel** show up everywhere else as well.

## If something does not work

| What you see                                    | What to check                                                                                                          |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `probe` hears nothing                           | 12 V and ground, `TX` and `RX` swapped, or another program using the port                                              |
| `probe` reports many checksum errors            | A poor ground connection or a faulty adapter                                                                           |
| The node only shows a yellow status             | Wait two minutes. After that, run `probe` with Node-RED stopped                                                        |
| Changes are refused                             | The node must be in active mode with the confirmation ticked, and show a green dot                                     |
| Red dot: transmission disabled                  | The node stopped for safety, often because a real iNet box answered. The status text says why; fix it and deploy again |
| "Illegal value" warnings when Node-RED restarts | Two from HomeKit are expected and [harmless](docs/INTEGRATIONS.md#homekit-through-node-red-contrib-homekit-bridged)    |

Still stuck? [Open an issue](https://github.com/mman/node-red-contrib-truma/issues) and attach a
short recording of the bus, with a note of what the panel showed at the time. Stop Node-RED while
you record:

```sh
npx truma-lin capture -p /dev/serial0 -s 30 --note "panel: 21.5 target, gas, boiler 60" problem.lin
```

## More documentation

- [Node reference](docs/REFERENCE.md): every setting, command, output and status.
- [Apple Home and Victron in detail](docs/INTEGRATIONS.md): roles, properties and wiring, for
  changing or rebuilding the included flows.
- [Command-line tool and development](docs/TOOLS.md): recording and decoding the bus, testing the
  hardware step by step, and working on the code.
- [The Truma LIN protocol](docs/PROTOCOL.md): how the bus works, as measured on a real system.

## Credits

This package reimplements [inetbox.py](https://github.com/danielfett/inetbox.py) by Daniel Fett,
including the framing logic from its `new-sync-logic` branch. The
[WomoLIN project](https://github.com/muccc/WomoLIN) first decoded the protocol and recorded the
logs that all of this is built on.

Truma is a registered trademark of Truma Gerätetechnik GmbH & Co. KG. This is an independent
project that is not endorsed by, affiliated with or supported by Truma, Apple or Victron Energy.

## License

[GPL-3.0-or-later](LICENSE), like inetbox.py and WomoLIN, whose work it is derived from.
