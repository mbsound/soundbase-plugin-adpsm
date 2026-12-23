# ADTQ and ADTD properties

The DMP addresses this plugin reads and writes, and how their values decode.
The same map serves the ADTQ (four channels) and the ADTD (two).

## Addressing

```
0x02 <channel> <object>     a channel's property; channel index 0 = channel 1
0x01 <class> <property>     a property of the unit as a whole
```

A channel address is `0x02000000 | (channel - 1) << 16 | object`, so channel 1's
frequency is `0x02000804` and channel 3's is `0x02020804`.

Integers are big-endian. Strings are a 2-byte big-endian total length (the
header included) followed by ASCII. An address that does not exist answers a
read with GET_FAIL, reason `02`.

## Channel properties

| Object | Type | Meaning | Write |
|---|---|---|---|
| `0x0001` | string | the channel's name, 1–8 characters, none of `{` `}` `\|` | yes (`channelName`) |
| `0x0025` | bool | the channel's identify flash | yes (`identifyChannel`) |
| `0x0102` | i8 | gain, dB, −20 to +16 | yes (`gain`) |
| `0x0117`, `0x0119` | i32 | audio level, RMS, left and right, dB | no |
| `0x0118`, `0x011a` | i32 | audio level, peak, left and right, dB: the card's meters | no |
| `0x0127` | u16 | tone generator frequency, Hz: 400 or 1000 | yes (`toneFrequency`) |
| `0x0128` | i8 | tone generator level, dB: −60 to 0 in 6 dB steps, −128 = off | yes (`toneLevel`) |
| `0x0179` | u8 | input source in use: 0 none, 1 analog, 2 AES3, 3 Dante | no |
| `0x017a` | u8 | input selection: 0 Rear Panel, 1 Dante | yes (`inputSource`) |
| `0x01d3`, `0x01d4` | i32 | audio level, raw, left and right, dB | no |
| `0x01d5`, `0x01d6` | u8 | the panel's 7-dot meter, left and right: bit n lit = dot n+1 lit | no |
| `0x01da` | bool | input limiter active | no |
| `0x01dc`, `0x01dd` | bool | input overload, left and right | no |
| `0x0612` | u8 | analog sensitivity: 0 Aux (+18 dBV FS), 1 Line (+28 dBV FS) | yes (`analogSensitivity`) |
| `0x0613` | u8 | audio mode: 1 stereo, 0 mono (summed) | yes (`audioMode`) |
| `0x0802` | string | `"group,channel"` | no |
| `0x0804` | u32 | frequency, kHz, 25 kHz raster | yes (`frequency`) |
| `0x0805` | u8 | 0 frequency not on the compatible list, 1 on it, 2 no frequency server | no |
| `0x080e` | bool | RF mute | yes (`mute`) |
| `0x0811` | u8 | RF power: 0 Normal, 1 High, 2 Low (identifiers, not a scale) | yes (`txPowerMode`) |
| `0x081f` | u8 | mute status | no |
| `0x08fb` | string | the channel label; in a wideband preset, the names of a carrier's mixes joined by commas | no |
| `0x0f00` | u8 | number of packs linked to the channel | no |
| `0x0f10`+slot | 16 bytes | the ID of the pack in link slot 0–7; zeros when empty | no |
| `0x0f30`+slot | u8 | that pack's status: 0 offline, 1 online | no |
| `0x1000`+slot | string | that pack's name | no |
| `0x2000` | u8 | encryption: 0 off, 3 on; device-wide, written on channel 1, applied about 2 s later | yes (`rfEncryption`) |

A SET on `0x08fb` is refused (NOT_WRITABLE); a name is written at `0x0001`.

## Unit properties

| Address | Type | Meaning | Write |
|---|---|---|---|
| `0x01000000` | string | model | no |
| `0x01000002` | string | serial number | no |
| `0x01000012` | string | Device ID: 1–31 printable ASCII characters, none of `{` `}` `\|` | yes (`deviceName`) |
| `0x01000021` | bool | the unit's identify flash | yes (`identify`) |
| `0x01000023` | bool | power lock | yes (`powerLock`) |
| `0x01000025` | u8 | fan mode: 0 automatic, 1 always on | yes (`fanMode`) |
| `0x0100002b` | string | uptime | no |
| `0x01070003` | string | band; a SET is refused | no |
| `0x0107000b` | u8 | the operational preset, as a transmission-mode code; the unit restarts to apply a change | yes (`operationalPreset`) |
| `0x0107000c` | list | the mode codes the band offers, in menu order: u16 total length, u32 count, a type byte, then u32 codes | no |
| `0x0107000d` | bool | every RF output muted | no |
| `0x01070052` | u8 | a derived preset identifier; a SET is refused | no |
| `0x01070088` | table | RF power levels by mode code, e.g. "Low (10 mW), Normal (20 mW), High (100 mW)" | no |
| `0x010c0010` | bool | front-panel lock | yes (`panelLock`) |
| `0x010f0100` | i8 | external DC: −1 unknown, 0 none fitted, 1 fitted with no power, 2 power available, 3 running on it | no |
| `0x01301001`, `02`, `08`, `13`, `14`, `15`, `1b`, `1c` | bool | fault flags: Dante processor, FPGA processor, FPGA authentication, RF calibration, power, DC module, firmware self-test, system module offline | no |

## Operational presets

A preset is a transmission-mode code. Which codes a unit offers depends on its
model and band.

| Code | Preset |
|---|---|
| 14, 13 | Narrowband; combined (ADTQ) |
| 26, 16 | Narrowband, spatial diversity; combined (ADTQ) |
| 18, 20 | 4-channel wideband; spatial diversity (ADTQ) |
| 42, 43 | 4-channel wideband, 2 frequencies; combined (ADTQ) |
| 40, 41 | 4-channel wideband, spatial diversity, 2 frequencies; combined (ADTQ) |
| 28 | 4-channel wideband, 4 frequencies (ADTQ) |
| 11, 12 | Analog FM; combined (ADTQ) |
| 23, 22 | Axient Digital Standard (PTP); combined (ADTQ) |
| 45, 46 | SC narrowband; combined (ADTD) |
| 3, 2, 5 | Narrowband; combined; spatial diversity (ADTD) |
| 31, 32 | 2-channel wideband; spatial diversity (ADTD) |
| 33, 34 | 2-channel wideband, 2 frequencies; combined (ADTD) |
| 6, 8 | 4-channel wideband; spatial diversity (ADTD) |
| 27, 30 | 4-channel wideband, 2 frequencies; combined (ADTD) |
| 0, 1 | Analog FM; combined (ADTD) |
| 10, 9 | Axient Digital Standard (PTP); combined (ADTD) |

## Wideband presets

In a wideband preset several mixes share one RF carrier: 4 in a "4-channel
wideband" preset and 2 in a "2-channel wideband" one. "2 frequencies" or "4
frequencies" adds carriers, each with the full set of mixes, so "4-channel
wideband, 2 frequencies" carries 8 mixes.

Every mix keeps its own name, gain, audio mode, tone and meters on its own
channel. The RF objects (`0x0802`, `0x0804`, `0x080e`, `0x0811`, `0x081f`,
`0x08fb`) answer only on a carrier's channel and are refused on the others.
Carrier n is on channel n. The plugin gives a mix its carrier's RF values and
reports which channels share a carrier as `carrierGroup` (ChannelMonitoring
1.3): `group` is the carrier and `lead` its first mix. The shared frequency is
set on the lead mix; a frequency set on another mix is refused. Power and mute
set on any mix go to the carrier. A preset change discards any read already
under way, and tuning waits for a complete carrier map. The plugin shows the
first carrier's mixes (4 on an ADTQ, 2 on an ADTD) and raises a notice when the
preset carries more.

## Tunable frequencies

`driver/adtq/band-ranges.js` holds the tunable ranges of every band, in kHz on
a 25 kHz raster. A band can have gaps. In a wideband preset a carrier stays
inside one 6 MHz TV channel, 0.4 MHz (4-channel) or 0.2 MHz (2-channel) clear
of its edges. A frequency outside the ranges for the unit's band and preset is
refused before anything is sent.

## Meters

The plugin subscribes to `0x0118`, `0x011a`, `0x01d5` and `0x01d6` on every
channel. The unit then pushes them on its own clock. A unit that pushes none is
read instead, no faster than every 500 ms.

## Network

The same addresses on both models. An IP address or mask is a 4-byte number;
the plugin tells the byte order from the control port's own current address.

| Address | Type | Meaning | Write |
|---|---|---|---|
| `0x01010100` | 6 bytes | control port MAC | no |
| `0x01010101` | u8 | control port IP mode: 0 DHCP, 1 Static | yes (`ipMode`) |
| `0x01010102`–`04` | u32 each | current address, subnet mask, gateway | no |
| `0x01010105`–`07` | u32 each | static address, subnet mask, gateway | yes (`staticIpAddress`, `staticSubnetMask`, `staticGateway`) |
| `0x01400400`–`07` | as above | Dante primary port: MAC, mode, current and static settings | mode and static settings |
| `0x01400500`–`07` | as above | Dante secondary port | mode and static settings |
| `0x01400112` | string, 31 | Dante device name: letters, digits, hyphens | yes (`danteDeviceName`) |
| `0x01400120` | bool | Dante name conflict | no |
| `0x01400303` | u8 | Dante network mode: 1 Switched, 2 Redundant; 0 is "unknown", a reading only | yes (`danteNetworkMode`) |
| `0x01400304` | u32 | Dante receive latency, as the unit holds it | no |
| `0x01400310` | bool | Dante clock leader | no |
| `0x01400330`, `0x01400331` | u8 | Dante transmit and receive flows | no |
| `0x01400340` | u32 | Dante sample rate: 48000 or 96000 | yes (`danteSampleRate`) |
| `0x01400341` | u16 | Dante encoding: 24 or 32 (PCM) | yes (`danteEncoding`) |
| `0x01400361` | bool | Dante device lock | no |
| `0x01400610` | u8 | Dante domain: 0 none, 1 initializing, 2 disconnected, 3 connected | no |

Changing the control port's mode or static address can move the unit to
another address. The session then drops and the unit is found again by
discovery.

## Alerts

Raised as the host's warnings, rebuilt on every settings refresh and sent only
when the set changes. Each kind has a checkbox in the plugin's settings; a kind
that is off is not read from the unit.

| Kind (setting) | Default | Raised when | Id |
|---|---|---|---|
| Pack battery low (`alertPackBattery`, threshold `alertPackBatteryBars`) | on, at 1 bar | a linked, online pack reports its battery bars at or below the threshold (0 to 4); critical at 0 | `pack-battery-<pack id>` |
| Linked pack offline (`alertPackOffline`) | on | a linked pack reads offline | `pack-offline-<pack id>` |
| Unit faults (`alertUnitFault`) | on | a fault flag is set | `fault-<name>` |
| External DC power lost (`alertExternalPower`) | on | a DC module is fitted and has no power | `external-power` |
| Audio input overload (`alertAudioOverload`) | on | either side of a channel's input overloads | `audio-overload-ch<n>` |
| Dante name conflict (`alertDanteNameConflict`) | on | the flag is set | `dante-name-conflict` |
| Frequency not on the compatible list (`alertFrequencyNotCompatible`) | on | a channel reads 0 at `0x0805` | `frequency-not-compatible-ch<n>` |
| Audio limiter active (`alertLimiter`) | off | a channel's limiter is working | `limiter-ch<n>` |
| RF muted (`alertRfMuted`) | off | the unit or a carrier is muted | `rf-muted-unit`, `rf-muted-ch<n>` |

A pack's battery is a property of the pack, which is a device of its own,
reached through an AD610. The plugin finds each linked, online pack by its ID
in SLP, holds one read-only session with it on the pack's standard DMP service
and reads its battery bars (`0x010f0003`, 0–5, 255 unknown) and charge
(`0x010f000d`, percent) once a minute. Before retrying it checks that its
earlier session with the pack has been released. When ShowLink Tools is
reading the same pack, the plugin uses that reading and opens no second
session. A pack that cannot be found or joined has no reading and is retried a
minute later.

## AD8C antenna combiner

A third product, `plugin:shure-adtq/ad8c`, for the AD8C and AD8CX. It is found
by the device class it declares in SLP, or by the model name `AD8C`, and is
joined with the same session as the transmitters. One card shows the whole
unit: the combiner mode, the three outputs, an indicator for each of the eight
input ports, and fault lamps.

### Unit properties

| Address | Type | Meaning | Write |
|---|---|---|---|
| `0x01000000` | string | model | no |
| `0x01000002` | string | serial number | no |
| `0x01000012` | string | Device ID: 1–31 printable ASCII characters, none of `{` `}` `\|` | yes (`deviceName`, `channelName`) |
| `0x01000021` | u8 | identify flash: 1 on, 0 off | yes (`identify`) |
| `0x01000023` | bool | power lock | yes (`powerLock`) |
| `0x01000024` | i8 | temperature, as the unit reports it | no |
| `0x01000025` | u8 | fan mode: 0 automatic, 1 always on | yes (`fanMode`) |
| `0x01000026` | u8 | 1 = the fans need service | no |
| `0x01000028` | u8 | 1 = over temperature | no |
| `0x01000029` | u8 | system fault; 0 when there is none | no |
| `0x0100002b` | string | uptime | no |
| `0x01070001`, `0x01070002` | u32 | the band's lower and upper limits, as the unit reports them | no |
| `0x01070055` | u8 | combiner mode: 0 four to one, 1 eight to one | yes (`combinerMode`) |
| `0x01070056`, `57`, `58` | bool | status of output A, B and A+B | no |
| `0x01070065`, `66`, `67` | u8 | combining level at A, B and A+B: 0 open, 1 one to two, 2 two to one, 3 four to one, 4 eight to one, 5 sixteen to one, 6 thirty-two to one or more, 255 not applicable | no |
| `0x010c0001` | u8 | display brightness: 0 auto, 1 low, 2 medium, 3 high | yes (`frontPanelBrightness`) |
| `0x010c0002` | u8 | display orientation: 0 normal, 1 inverted | yes (`frontPanelOrientation`) |
| `0x010c0004` | u8 | display sleep: 0 off, 1 after 10 s, 2 after 30 s, 3 after 60 s | yes (`displaySleep`) |
| `0x010c0010` | bool | front-panel lock | yes (`panelLock`) |
| `0x010f0100` | i8 | external DC, as on the transmitters | no |
| `0x01010100`–`07` | — | the control port's network settings, as on the transmitters | mode and static settings |

### Input ports

Eight ports, at `0x02 <port − 1> <object>`.

| Object | Type | Meaning | Write |
|---|---|---|---|
| `0x0875` | u8 | port mode: 0 auto, 1 override | yes (`port1Mode` … `port8Mode`) |
| `0x0876` | u8 | 1 = a unit is connected to the port | no |
| `0x0877` | u8 | cascade status: 0 four to one, 1 eight to one, 2 sixteen to one, 3 thirty-two to one or more | no |

### State and alerts

The card's values are reported per channel (the unit is channel 1) as
`x.shure-adtq.combiner`: `mode`, `outA`, `outB`, `outAB`, `levelA`, `levelB`,
`levelAB`, `in1` … `in8`, `in1Mode` …, `in1Cascade` …, `inputsConnected`,
`temperature`, `fault`, `overTemperature`, `serviceFans`. The unit's own
settings are under `x.shure-adtq.unit` and its network settings under
`x.shure-adtq.network.control`.

A system fault, over temperature and fans needing service are raised under the
"Unit faults" setting, and lost DC power under "External DC power lost".


## ADXR in-ear receiver

A pack is reached through its AD610 access point: the access point's SLP reply
carries one record per portable, with the portable's component id and a port of
its own at the access point's address. The session speaks standard DMP
(protocol 2) in the clear, with the controller declaring first and answering
the pack's own declaration on the pack's channel, and leaves with a LEAVING
that names the pack's channel and our member number in it. The pack has one
channel, so its channel properties are at their base addresses.

| Address | Property | Values | Writable |
|---|---|---|---|
| `0x01000000` / `02` | model, serial | string | no |
| `0x01000012` | Device ID | string, 1–31 | yes |
| `0x01000021` | identify flash | bool | yes |
| `0x010000f8` | cue mode | bool | yes |
| `0x01070003` | band | string | no |
| `0x01070052` | transmission mode | 0 single digital, 1 four pack digital, 2 FM, 3 two pack digital, 5 SC digital | no |
| `0x01070054` | antenna | 0 both, 1 A only, 2 B only | yes |
| `0x010c0001` | display brightness | 0 off, 1 low, 2 medium, 3 high | yes |
| `0x010c0010` | locks | 0 none, 1 all, 2 power, 4 menu | yes |
| `0x010c0088` | display timeout | 0 30 s, 1 2 min, 2 5 min, 3 15 min, 4 30 min, 5 always on | yes |
| `0x010f0002` | battery type | 1 alkaline, 2 lithium, 3 NiMH, 4 Li-ion, 255 unknown | yes |
| `0x010f0003` … `0x010f000e` | battery bars (0–5, 255), minutes (65533+ unknown), voltage mV, cycles, health %, charge % (254/255 unknown), temperature K | | no |
| `0x010f0018` | auto off | 0 off, 5, 30, 60 minutes | yes |
| `0x010f0019`, `0x010f0027`, `0x010f0026` | power save, automatic power save, power save active | bool | the first two |
| `0x0102010d` | ShowLink power | 0 normal, 2 high | yes |
| `0x01020110`, `0x01020111` | ShowLink quality 0–255, bars 0–5 | | no |
| `0x01021026` | ShowLink network id | u16, shown as four hex digits | yes, in two steps |
| `0x01021041` | preferred id (newer firmware) | u8, 255 none | yes |
| `0x01021042` | preferred access mode (newer firmware) | 0 priority, 1 strict | yes |
| `0x01021050` | leave and re-evaluate (newer firmware) | an empty SET; the receiver leaves its access point and chooses again | yes, as a command |
| `0x01020109` | ShowLink channel (newer firmware) | 11–26, 0 none | no |
| `0x010f0025` | battery temperature alert (newer firmware) | bool; raised as an alert | no |
| `0x01030301`, `0x01030302` | access point id, through an access point | 16 bytes, bool | no |
| `0x02000001` | channel name | string, 0–31 | yes |
| `0x02000110` | squelch (FM) | 0 high, 1 mid, 2 low, 3 very low, 4 pilot only, 5 no squelch | yes |
| `0x02000117`, `0x02000119` | audio left, right | i32 dBFS, −100…0 | no |
| `0x02000177` | volume lock | bool | yes |
| `0x0200017b` | codec compatibility error | bool | no |
| `0x02000192`, `0x02000193`, `0x0200019e` | volume position, override, effective | u8 10–100, shown ÷10 | no |
| `0x02000194` | audio mode | 0 stereo, 1 left, 2 right, 3 mix | yes |
| `0x02000195` | headphones connected | bool | no |
| `0x02000196` | limiter threshold | 0–16 = 0 to −48 dBFS in 3 dB, 254 off | yes |
| `0x02000198`, `0x0200019d` | volume limit 40–90 step 10 (shown 4–9), volume limiter on | | yes |
| `0x02000199`, `0x0200019a` | headphone gain i8 dB, volume safety | | no |
| `0x0200019b` | gain trim | i8, −20…+20 dB | yes |
| `0x0200019c` | mix balance | 0–40: 20 L … centre … 20 R | yes |
| `0x020001d5`, `0x020001d6` | level LEDs left, right | bit mask of lit steps | no |
| `0x020001f7` | load impedance | 0 auto, 1 low, 2 high, 3 power efficient | yes |
| `0x02000200`, `0x02000201` | EQ on; EQ reset (write-only, not used: the bands are reset one by one) | bool | the switch |
| `0x02000202`, `0x02000203` | low shelf (100 Hz), high shelf (10 kHz) gain | i8, −12…+12 in 2 dB | yes |
| `0x02000211`, `0x02000213`, `0x02000214` | low mid frequency (160, 250, 400, 500, 630 Hz), Q (0.7, 1.4, 2.9, 5.8, 11.5), gain | | yes |
| `0x02000221`, `0x02000223`, `0x02000224` | high mid frequency (1, 1.6, 2.5, 4, 6.3 kHz), Q, gain | | yes |
| `0x02000802`, `0x02000804` | group and channel; frequency (u32 kHz and a status byte) | | no |
| `0x02000812`, `0x02000813` | RF A, B | i16, tenths of a dBm | no |
| `0x02000815` | RF lamp | 0 off, 1 blue, 2 red | no |
| `0x0200081b` | quality | 0–5, 255 unknown | no |
| `0x02000870`, `0x02000871` | RF bars A, B | bit mask of lit bars | no |
| `0x020008fc` | RF pad | 0–30 dB in 3 dB | yes |
| `0x02000f00`, `0x02000f10`, `0x02000f30` | linked transmitters count, id, online | | no |
| `0x02002000`, `0x02002002` | encryption (0 off, 3 on), encryption error | | the mode |

Reset EQ writes the eight band settings back to their defaults (gains 0 dB,
400 Hz and 2.5 kHz, Q 2.9) one at a time and leaves the EQ switch as it is.
