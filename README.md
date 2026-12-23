# Shure ADPSM (ADTQ, ADTD, AD8C and ADXR) — SoundBase plugin

Puts Shure **ADTQ** (four-channel) and **ADTD** (two-channel) Axient Digital
PSM transmitters, and the **AD8C** antenna combiner, into SoundBase's device
monitoring, over the network: every
channel's name, frequency, group/channel, RF power, gain, audio mode, RF mute
state and audio meters on a card, with the settings writable from it, plus the
unit's own settings, its network settings and alerts.

---

## Try it

```sh
npm install
npm run doctor      # is everything wired up?
npm test            # protocol vectors, the driver against a fake unit,
                    # the adapter through the real shell
npm run smoke       # boots start.js as SoundBase does and drives the fake
```

Nothing above needs hardware. The fake unit (`driver/fake/fake-adtq.js`)
speaks the same wire protocol on loopback.

### With a unit

The command-line tool talks to a unit through the plugin's own driver, with
SoundBase nowhere in the picture:

```sh
npm run adtq -- discover                     # who answers on the network?
npm run adtq -- status 192.0.2.10            # every mapped property, all channels
npm run adtq -- watch  192.0.2.10            # print what the unit pushes when something changes
npm run adtq -- mute   192.0.2.10 1 on       # RF mute channel 1
npm run adtq -- power  192.0.2.10 2 low
npm run adtq -- mode   192.0.2.10 2 mono
npm run adtq -- freq   192.0.2.10 3 500.125  # asks first: retuning drops the RF link
npm run adtq -- name   192.0.2.10 4 "Lead Vox"
npm run adtq -- meters 192.0.2.10            # count the meter readings the unit pushes
npm run adtq -- packs  192.0.2.10            # linked packs per channel and their batteries
npm run adtq -- network 192.0.2.10           # the network settings
npm run adtq -- identify 192.0.2.10 on       # flash the unit
```

Every write is followed by a read of the same property and reported as
`CONFIRMED` or `NOT APPLIED`, because a SET the device silently ignores is
otherwise indistinguishable from one that worked.

`SB_ADTQ_HOST=192.0.2.10 npm run smoke` adds a unit alongside the simulated
one and reads it. It changes nothing on it.

### Installing

Install the packaged release: `shure-adtq-<version>.zip` from the repository's
**Releases** page. GitHub's "Code → Download ZIP" is the source tree without
its dependencies; a plugin installed from it cannot start, and SoundBase reports
that it gave up after five restart attempts.

### In SoundBase

Put the folder where SoundBase looks for plugins, or point `SB_PLUGIN_DIRS` at
its parent — [docs/running-in-soundbase.md](docs/running-in-soundbase.md).
Units on the machine's network segment are discovered by SLP multicast and
appear in the device setup drawer; units elsewhere can be added by IP address
or listed under **Additional ADTQ addresses** in the plugin's settings. Tick
**Simulated units** to get a simulated ADTQ and AD8C with no hardware at all.

After an interface outage, a saved rack stays offline until discovery sees a
fresh reply with the same address, model and component ID. If two racks claim
the address, the plugin waits for the conflict to clear. Reconnecting uses the
existing device entry and restarts channel recording.

## What is exposed

| On the card | State key | Writable |
|---|---|---|
| Channel name | `channelName` | yes (`channelName`), 1–8 characters |
| Frequency, MHz | `frequency` | yes (`frequency`), 25 kHz raster, within the unit's band |
| Group, channel | `groupChannel` `{ group, channel }` | no |
| RF mute | `mute`, and `rfState` = not muted | yes (`mute`) |
| RF power | `x.shure-adtq.txPowerMode` — `Normal` / `High` / `Low` | yes (`txPowerMode`) |
| Gain, dB | `gain` | yes (`gain`), −20…+16 in 1 dB steps |
| Audio mode | `audioModes.txMode` — `stereo` / `mono` | yes (`audioMode`) |
| Audio meters | `meters` (`af`, `afR`), and the panel's 7-dot meter as `x.shure-adtq.afDots` | no |
| Input selection | `x.shure-adtq.input.source` — Rear Panel / Dante, per channel | yes (`inputSource`) |
| Analog sensitivity | `x.shure-adtq.input.sensitivity` — Aux (+18 dBV FS) / Line (+28 dBV FS) | yes (`analogSensitivity`) |
| Tone generator | `x.shure-adtq.tone` `{ level, frequency }` per channel | yes (`toneLevel`, `toneFrequency`) |
| Encryption | `rfEncryption` `{ mode, enabled }`, device-wide | yes (`rfEncryption`) — every receiver re-syncs |
| Device ID | `deviceName` | yes (`deviceName`) |
| Unit settings | `x.shure-adtq.unit` — model, serial, band, uptime, fan mode, panel lock, power lock | fan (`fanMode`), locks (`panelLock`, `powerLock`) |
| Operational preset | `x.shure-adtq.unit.operationalPreset` | yes (`operationalPreset`) — **the unit restarts to apply it** and every channel is off air for the restart |
| Band | `x.shure-adtq.unit.band` | no |
| RF power table | `x.shure-adtq.unit.rfPower` — "Low (10 mW), Normal (20 mW), High (100 mW)" | no |
| Identify | `x.shure-adtq.unit.identify` (the unit), `x.shure-adtq.identify` (per channel) | yes (`identify`, `identifyChannel`) |
| ShowLink preference, per channel (newer firmware) | `x.shure-adtq.showLink` — `preferredId` (0 to 254, or 255 for Open), `accessMode` (Priority, Strict) | yes (`remotePreferredId`, `remoteAccessMode`) |
| Command-string (TPCI) server (newer firmware) | `x.shure-adtq.unit.tpciServer` | yes (`tpciServer`) |
| Control network | `x.shure-adtq.network.control` — mode, address, subnet, gateway, MAC and the static settings | yes (`ipMode`, `staticIpAddress`, `staticSubnetMask`, `staticGateway`) — a change can move the unit to another address and drop the session |
| Dante ports | `x.shure-adtq.network.dantePrimary` / `.danteSecondary`, the same fields | yes (`dantePrimaryIpMode`, `dantePrimaryStaticIpAddress`, … and the `danteSecondary…` set) |
| Dante settings | `x.shure-adtq.network.dante` — name, network mode, sample rate, encoding, receive latency, clock leader, flows, lock, domain | yes (`danteDeviceName`, `danteNetworkMode`, `danteSampleRate`, `danteEncoding`, `danteLatency`) |
| Alerts | the host's warnings | each kind has an on/off setting in the plugin's settings |

The addresses behind each row are in
[docs/adtq-properties.md](docs/adtq-properties.md).

RF power is an extension key rather than SoundBase's `txPower` (milliwatts):
the unit exposes an enum whose indices are identifiers, not a scale.

**Two writes to think about before clicking.** Encryption is device-wide and
forces every receiver to re-sync. Gain is the level in someone's ears, so its
step is 1 dB and its limits are the unit's own.

**Wideband presets.** Set the shared frequency on the first mix of each
carrier. All mixes on that carrier follow it. RF power and mute also affect
the entire carrier. Each mix keeps its own name, gain, audio mode, tone and
meters. After a preset change, tuning waits for a complete carrier map from
the rack. For presets with two or four frequencies the card shows the first
carrier's mixes and indicates when more are available.

**Tunable frequencies.** The plugin carries every band's tunable ranges
(`driver/adtq/band-ranges.js`): bands have gaps, and in a wideband preset a
carrier must stay inside one 6 MHz TV channel and clear of its edges. A
frequency the unit's band cannot tune in its current preset is refused with the
nearest range that works, before anything is sent.

**The ADTD.** A second product, `plugin:shure-adtq/adtd`, with two channels;
discovery offers each unit as its own model.

**The ADXR.** A fourth product, `plugin:shure-adtq/adxr`, for the ADXR in-ear
receiver, reached through the AD610 access point it is on. An access point
advertises itself and every pack it carries in one SLP reply, each pack with
its own component id and a port of its own at the access point's address;
discovery lists each pack as `<model and band> (via <access point>)`, named by
its component id, so a pack that roams to another access point keeps its card.
One card shows the pack: RF A and B and audio left and right as bars, the
ShowLink level ("SL 4"), the RF quality ("Q 5") and the volume knob position
(1 to 10) beside them, battery and audio mode
along the foot, and the frequency, with RF lock, headphones, encryption and
the linked transmitter as lamps. The settings dialog is one tab, since a pack
is one channel, and carries every setting of the pack in folded sections:
audio (mode, squelch in FM, volume lock, the volume limiter and its limit,
which shows while the limiter is on, the audio limiter threshold, gain trim,
mix balance, load impedance), the EQ (switch, four gains, two mid frequencies and
Qs, and Reset EQ), RF (antenna, RF pad, encryption), ShowLink (power, the network id in two steps: enter the new id, then apply
it, since the pack may leave this access point for another network; on newer
firmware the preferred access point (Open, or an ID from 0 to 254) and its mode, the channel the pack is on, and
Leave and Re-evaluate, which makes it leave its access point and choose again), power (battery type, auto off,
power save), display and locks, and the unit (Device ID, cue mode, identify).
Frequency, volume and volume override are shown but not written: the
transmitter tunes the pack, and the volume is in someone's ears. Reads go in
rotation, a few settings with each meter pass, because the access point relays
them over radio; what the pack pushes arrives at once.

| On the ADXR card | State key | Writable |
|---|---|---|
| RF A and B, audio L and R | `meters` (`rf1`, `rf2`, `af`, `afR`; `lqi` carries the ShowLink quality for the list view) | no |
| Battery | `battery` — charge and minutes, or the five bars | no |
| Frequency, channel name, Device ID | `frequency`, `channelName`, `deviceName` | name and Device ID (`channelName`, `deviceId`) |
| ShowLink level, mode, volume, lamps | `x.shure-adtq.adxr` | no |
| Every property of the pack, by id | `x.shure-adtq.adxrUnit` | the settings listed above, each by its id |

The rack's **Pack battery low** alert takes a receiver's battery from its own
card when one is open, and opens no second connection to that pack.

**The AD8C.** A third product, `plugin:shure-adtq/ad8c`, for the AD8C and
AD8CX antenna combiners. One card shows the unit: the combiner mode (4 to 1 or
8 to 1), a lamp for each of the eight input ports, the outputs that mode uses
(A and B, or A+B) and a fault lamp. The combiner mode, each port's mode (under
advanced settings), the unit's panel settings and its network settings are
writable.

**Network settings.** A port's IP mode and static address, mask and gateway
are edited together and sent when its Apply switch is turned on: the static
fields first, the mode last. The port's current address is shown beside its
mode. Its addresses are in
[docs/adtq-properties.md](docs/adtq-properties.md).

**Meters.** The plugin subscribes to the audio meters and the unit pushes them
on its own clock, so meters cost no requests. A unit that pushes none is read
instead, no faster than every 500 ms.

**Alerts.** Pack battery low (at a settable number of bars), linked pack
offline, transmitter faults, external DC power lost, audio input overload,
Dante name conflict, frequency not on the compatible list, audio limiter
active and RF muted. Each can be switched off in the plugin's settings.

**ADXR batteries.** The rack plugin can read a linked ADXR directly through
an AD610, on the pack's standard DMP service. A pack whose own card is open
in this plugin is not asked again: its card shares the reading. When ShowLink Tools is monitoring the same receiver, the plugin
uses its local battery reading to avoid a second connection. It matches the
full component ID and accepts readings and connection requests for up to
eight seconds. A missing reading stays blank during a reconnect. If the
snapshot disappears after a valid reading, direct polling resumes after a
four-second grace period. Other receivers continue to poll independently.

**The card.** SoundBase places the layout's nodes itself, by type and in the
order the manifest lists them. `meterStyle`, `region` and `labelFrom` are
ChannelMonitoring 1.1 layout properties. Grouped carriers use ChannelMonitoring
1.3 with SDK 0.15.0.

### Settings that depend on firmware

Three settings exist only on newer firmware: the per-channel ShowLink preference
(a preferred access point ID and mode) and the command-string server switch on an
ADTQ or ADTD, and the preferred access point ID and mode on an ADXR. When a unit is
opened the plugin asks it once whether it holds them. A unit that does gets them
in its settings dialog; a unit that does not is never asked again for the rest of
the session, shows no such rows, and works exactly as before.

The preferred access point decides which access points a pack links through:
Open is any of them, an ID from 0 to 254 is those set to the same ID. In Priority
mode the pack takes a matching access point first; in Strict mode it takes no
other. The packs leave ShowLink briefly to apply a change, so SoundBase asks
before sending one.

The audio meters report whatever level the unit gives, down to its floor, and a
channel with nothing connected reads as silence.

## Requirements

- Node 20 or newer; no native modules.
- The machine on the same network as the unit, with UDP 8427 (SLP) open in
  both directions. The devices answer SLP **to port 8427**, not to the
  request's source port, so the plugin binds it.
- Other control software can stay open: a unit serves more than one controller,
  and a change made in one shows in the other.

## Scripts

| | |
|---|---|
| `npm start` | run the plugin |
| `npm test` | the suite |
| `npm run doctor` | is this plugin well-formed? with fixes for anything that isn't |
| `npm run smoke` | boot as a child process, handshake, drive the simulated unit — what the host does |
| `npm run adtq -- …` | discover, read and control a unit from the terminal |
| `npm run manifest` | validate `soundbase-plugin.json` against the contract schema |
| `npm run pack:release` | build the zip users install, and boot-check it |
| `npm run bump <x.y.z>` | move the version in every file that carries it; tag and push to release |

Environment knobs, mainly for tests and CI: `SB_ADTQ_SIMULATE=1` (the
simulated unit), `SB_ADTQ_SLP_PORT` (an SLP port other than 8427),
`SB_ADTQ_NO_MULTICAST=1`, `SB_ADTQ_NO_DISCOVERY=1`, `SB_ADTQ_HOST` (smoke
check against a unit).

## Layout

```
soundbase-plugin.json   identity, the products, their layout and config fields
start.js                attaches rack recovery to the shell registry
main.js                 shell bootstrap — never edited
adapter.js              the device on the contract: discovery, state, commands
driver/
  netutil.js            interface selection, address parsing
  acn/crypto.js         session key, AES-CTR, the block tag
  acn/pdu.js            ACN root / SDT / DMP codec and builders
  acn/slp.js            discovery request, controller advert, reply parser, the standing browse
  acn/session.js        the held-open SDT session: prologue, acks, NAKs, request/reply
  adtq/properties.js    the address map and value codecs
  adtq/band-ranges.js   the tunable ranges of every band
  adtq/network.js       the network settings
  adtq/alerts.js        the alerts and their settings
  adtq/packs.js         linked packs and their batteries
  adtq/linked-batteries.js  optional ShowLink battery sharing
  adtq/receiver-battery.js  read-only ADXR session
  adtq/receiver-reports.js  check for outstanding receiver connections
  adtq/rack-recovery.js     saved rack reconnection and recording
  adtq/device.js        typed reads and writes with read-back, the change feed
  ad8c/                 the AD8C combiner: property map, driver and adapter
  fake/fake-adtq.js     a fake unit on the same wire, for tests and the simulator
__tests__/              vectors, driver against the fake, adapter through the shell
scripts/                adtq CLI, smoke, doctor, manifest, rename, bump, pack
docs/                   the SDK guide set, plus adtq-protocol.md and adtq-properties.md
```

## Licence

Business Source License 1.1 — see `LICENSE`. No Shure software is included or
required.
