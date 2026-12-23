// The ADXR in-ear receiver's property map: every address the plugin reads or writes, with its
// encoding, its range or labels, and whether it is a setting. The receiver has one channel, so
// its channel properties are addressed plainly. Values arrive and leave as the receiver holds
// them: an enum is one byte, a dB figure a signed byte, a name a length-prefixed string.

import { decodeString, encodeString } from '../adtq/properties.js';
import { isReceiver } from '../adtq/receiver-battery.js';

/** An advert that names an ADXR (the model tag, never the editable name). */
export const isAdxrAdvert = isReceiver;
export const ADXR_NAME_MAX = 31;
/** On the access point: how many portables it proxies. */
export const ADXR_GATEWAY_COUNT_ADDR = 0x01021000;

const enumOf = (values, extra = {}) => ({ type: 'enum', values, ...extra });
const bool = Object.freeze({ type: 'bool' });
const num = (type, min, max, step = 1, extra = {}) => ({ type, min, max, step, ...extra });
const steps = (from, to, by, label) => Object.fromEntries(Array.from({ length: (to - from) / by + 1 }, (_, i) => [from + i * by, label(from + i * by)]));

const LIMITER = { ...steps(0, 16, 1, (n) => `${-3 * n} dBFS`), 254: 'Off' };
const Q = { 0: '0.7', 1: '1.4', 2: '2.9', 3: '5.8', 4: '11.5' };
const BALANCE = steps(0, 40, 1, (n) => (n < 20 ? `${20 - n} L` : n === 20 ? 'Centre' : `${n - 20} R`));
const PAD = steps(0, 30, 3, (n) => `${n} dB`);
const GAIN_2DB = num('i8', -12, 12, 2, { unit: 'dB' });

/**
 * Every property, in the order the settings dialog lists them within their groups.
 *   write    a setting the plugin offers for editing
 *   group    the dialog section of a setting
 *   unknown  codes that mean "no value"
 *   scale    multiplies the raw integer for display (RF level in tenths of a dBm)
 */
export const ADXR_PROPS = Object.freeze([
  // --- the unit
  { id: 'model', label: 'Model', addr: 0x01000000, type: 'string' },
  { id: 'serial', label: 'Serial', addr: 0x01000002, type: 'string' },
  { id: 'deviceId', label: 'Device ID', addr: 0x01000012, type: 'string', max: ADXR_NAME_MAX, write: true, group: 'unit' },
  { id: 'flash', label: 'Identify', addr: 0x01000021, ...bool, write: true },
  { id: 'cueMode', label: 'Cue Mode', addr: 0x010000f8, ...bool, write: true, group: 'unit' },
  { id: 'band', label: 'Band', addr: 0x01070003, type: 'string' },
  { id: 'transMode', label: 'Transmission Mode', addr: 0x01070052, ...enumOf({ 0: 'Single digital', 1: 'Four pack digital', 2: 'FM', 3: 'Two pack digital', 5: 'SC digital' }) },
  { id: 'antenna', label: 'Antenna', addr: 0x01070054, ...enumOf({ 0: 'Both', 1: 'A only', 2: 'B only' }), write: true, group: 'rf' },
  // --- display and locks
  { id: 'brightness', label: 'Display Brightness', addr: 0x010c0001, ...enumOf({ 0: 'Off', 1: 'Low', 2: 'Medium', 3: 'High' }), write: true, group: 'display' },
  { id: 'locks', label: 'Locks', addr: 0x010c0010, ...enumOf({ 0: 'None', 1: 'All', 2: 'Power', 4: 'Menu' }), write: true, group: 'display' },
  { id: 'displayTimeout', label: 'Display Timeout', addr: 0x010c0088, ...enumOf({ 0: '30 s', 1: '2 min', 2: '5 min', 3: '15 min', 4: '30 min', 5: 'Always on' }), write: true, group: 'display' },
  // --- power
  { id: 'batteryType', label: 'Battery Type', addr: 0x010f0002, ...enumOf({ 1: 'Alkaline', 2: 'Lithium', 3: 'NiMH', 4: 'Li-ion', 255: 'Unknown' }, { readOnlyCodes: [255] }), write: true, group: 'power' },
  { id: 'batteryBars', label: 'Battery Bars', addr: 0x010f0003, ...num('u8', 0, 5), unknown: [255] },
  { id: 'batteryMinutes', label: 'Battery Minutes', addr: 0x010f0004, ...num('u16', 0, 6000), unknown: [65533, 65534, 65535] },
  { id: 'batteryVoltage', label: 'Battery Voltage', addr: 0x010f0005, ...num('i16', 0, 6000), unknown: [32767], unit: 'mV' },
  { id: 'batteryCycles', label: 'Battery Cycles', addr: 0x010f0006, ...num('u16', 0, 65535) },
  { id: 'batteryHealth', label: 'Battery Health', addr: 0x010f0009, ...num('u8', 0, 100), unknown: [255], unit: '%' },
  { id: 'batteryCharge', label: 'Battery Charge', addr: 0x010f000d, ...num('u8', 0, 100), unknown: [254, 255], unit: '%' },
  { id: 'batteryTempK', label: 'Battery Temperature', addr: 0x010f000e, ...num('u16', 0, 65535), unit: 'K' },
  // newer firmware: the pack's own high-temperature alert
  { id: 'batteryHighTemp', label: 'Battery Temperature Alert', addr: 0x010f0025, ...bool, newer: true },
  { id: 'autoOff', label: 'Auto Off', addr: 0x010f0018, ...enumOf({ 0: 'Off', 5: '5 min', 30: '30 min', 60: '1 h' }), write: true, group: 'power' },
  { id: 'powerSave', label: 'Power Save', addr: 0x010f0019, ...bool, write: true, group: 'power' },
  { id: 'powerSaveActive', label: 'Power Save Active', addr: 0x010f0026, ...bool },
  { id: 'autoPowerSave', label: 'Automatic Power Save', addr: 0x010f0027, ...bool, write: true, group: 'power' },
  // --- ShowLink
  { id: 'showLinkPower', label: 'ShowLink Power', addr: 0x0102010d, ...enumOf({ 0: 'Normal', 2: 'High' }), write: true, group: 'showlink' },
  { id: 'linkQuality', label: 'ShowLink Quality', addr: 0x01020110, ...num('u8', 0, 255) },
  { id: 'linkBars', label: 'ShowLink Bars', addr: 0x01020111, ...num('u8', 0, 5) },
  // written through its own two-step control, never directly: the receiver may leave this access point
  { id: 'networkId', label: 'ShowLink Network ID', addr: 0x01021026, type: 'hex16', write: true, group: 'showlink' },
  // newer firmware only: a receiver is asked once per connection whether it holds them
  // which access points the pack uses: any (255, Open) or those with this ID, first (Priority) or only (Strict)
  { id: 'preferredId', label: 'Preferred Access Point ID', addr: 0x01021041, ...num('u8', 0, 255), write: true, group: 'showlink', newer: true },
  { id: 'preferredAccessMode', label: 'Preferred Access Point Mode', addr: 0x01021042, ...enumOf({ 0: 'Priority', 1: 'Strict' }), write: true, group: 'showlink', newer: true },
  // newer firmware: the receiver leaves its access point and chooses again (an empty SET), and the channel it is on
  { id: 'leaveAndReevaluate', label: 'Leave and Re-evaluate', addr: 0x01021050, type: 'action', newer: true },
  { id: 'showLinkChannel', label: 'ShowLink Channel', addr: 0x01020109, ...num('u8', 0, 26), unknown: [0], newer: true },
  { id: 'gateway', label: 'Access Point', addr: 0x01030301, type: 'cid' },
  { id: 'proxied', label: 'Through an Access Point', addr: 0x01030302, ...bool },
  // --- the channel
  { id: 'channelName', label: 'Channel Name', addr: 0x02000001, type: 'string', max: ADXR_NAME_MAX, write: true, allowEmpty: true },
  { id: 'squelch', label: 'Squelch', addr: 0x02000110, ...enumOf({ 0: 'High', 1: 'Mid', 2: 'Low', 3: 'Very low', 4: 'Pilot only', 5: 'No squelch' }), write: true, group: 'audio', fmOnly: true },
  { id: 'afLeft', label: 'Audio Left', addr: 0x02000117, ...num('i32', -100, 0), unit: 'dBFS' },
  { id: 'afRight', label: 'Audio Right', addr: 0x02000119, ...num('i32', -100, 0), unit: 'dBFS' },
  { id: 'volumeLock', label: 'Volume Lock', addr: 0x02000177, ...bool, write: true, group: 'audio' },
  { id: 'codecError', label: 'Codec Compatibility Error', addr: 0x0200017b, ...bool },
  { id: 'volume', label: 'Volume', addr: 0x02000192, ...num('u8', 10, 100), scale: 0.1 },
  { id: 'audioMode', label: 'Audio Mode', addr: 0x02000194, ...enumOf({ 0: 'Stereo', 1: 'Left', 2: 'Right', 3: 'Mix' }), write: true, group: 'audio' },
  { id: 'headphones', label: 'Headphones Connected', addr: 0x02000195, ...bool },
  // the audio limiter is its own thing, with its own Off; the volume limit belongs to the volume limiter below
  { id: 'limiter', label: 'Audio Limiter Threshold', addr: 0x02000196, ...enumOf(LIMITER), write: true, group: 'audio' },
  { id: 'volumeLimit', label: 'Volume Limit', addr: 0x02000198, ...enumOf({ 40: '4', 50: '5', 60: '6', 70: '7', 80: '8', 90: '9' }), write: true, group: 'audio', onlyWhen: { property: 'volumeLimitOn', in: [true] } },
  { id: 'headphoneGain', label: 'Headphone Gain', addr: 0x02000199, ...num('i8', -85, 20), unit: 'dB' },
  { id: 'volumeSafety', label: 'Volume Safety', addr: 0x0200019a, ...bool },
  { id: 'gainTrim', label: 'Gain Trim', addr: 0x0200019b, ...num('i8', -20, 20), unit: 'dB', write: true, group: 'audio' },
  { id: 'mixBalance', label: 'Mix Balance', addr: 0x0200019c, ...enumOf(BALANCE), write: true, group: 'audio' },
  { id: 'volumeLimitOn', label: 'Volume Limiter', addr: 0x0200019d, ...bool, write: true, group: 'audio' },
  { id: 'effectiveVolume', label: 'Effective Volume', addr: 0x0200019e, ...num('u8', 10, 100), scale: 0.1 },
  { id: 'levelLeft', label: 'Level Left', addr: 0x020001d5, type: 'leds' },
  { id: 'levelRight', label: 'Level Right', addr: 0x020001d6, type: 'leds' },
  { id: 'impedance', label: 'Load Impedance', addr: 0x020001f7, ...enumOf({ 0: 'Auto', 1: 'Low', 2: 'High', 3: 'Power efficient' }), write: true, group: 'audio' },
  // --- EQ
  { id: 'eqOn', label: 'EQ', addr: 0x02000200, ...bool, write: true, group: 'eq' },
  { id: 'eqLowShelf', label: 'Low Shelf Gain (100 Hz)', addr: 0x02000202, ...GAIN_2DB, write: true, group: 'eq', eq: true },
  { id: 'eqHighShelf', label: 'High Shelf Gain (10 kHz)', addr: 0x02000203, ...GAIN_2DB, write: true, group: 'eq', eq: true },
  { id: 'eqLowMidFreq', label: 'Low Mid Frequency', addr: 0x02000211, ...enumOf({ 0: '160 Hz', 1: '250 Hz', 2: '400 Hz', 3: '500 Hz', 4: '630 Hz' }), write: true, group: 'eq', eq: true },
  { id: 'eqLowMidQ', label: 'Low Mid Q', addr: 0x02000213, ...enumOf(Q), write: true, group: 'eq', eq: true },
  { id: 'eqLowMidGain', label: 'Low Mid Gain', addr: 0x02000214, ...GAIN_2DB, write: true, group: 'eq', eq: true },
  { id: 'eqHighMidFreq', label: 'High Mid Frequency', addr: 0x02000221, ...enumOf({ 0: '1 kHz', 1: '1.6 kHz', 2: '2.5 kHz', 3: '4 kHz', 4: '6.3 kHz' }), write: true, group: 'eq', eq: true },
  { id: 'eqHighMidQ', label: 'High Mid Q', addr: 0x02000223, ...enumOf(Q), write: true, group: 'eq', eq: true },
  { id: 'eqHighMidGain', label: 'High Mid Gain', addr: 0x02000224, ...GAIN_2DB, write: true, group: 'eq', eq: true },
  // --- RF
  { id: 'groupChannel', label: 'Group and Channel', addr: 0x02000802, type: 'string' },
  // four bytes of kHz and a status byte; read only, the transmitter tunes the pack
  { id: 'frequency', label: 'Frequency', addr: 0x02000804, type: 'freq5' },
  { id: 'rfA', label: 'RF A', addr: 0x02000812, ...num('i16', -1200, 0), scale: 0.1, unit: 'dBm' },
  { id: 'rfB', label: 'RF B', addr: 0x02000813, ...num('i16', -1200, 0), scale: 0.1, unit: 'dBm' },
  { id: 'rfLamp', label: 'RF Lamp', addr: 0x02000815, ...enumOf({ 0: 'Off', 1: 'Blue', 2: 'Red' }) },
  { id: 'quality', label: 'Quality', addr: 0x0200081b, ...num('u8', 0, 5), unknown: [255] },
  { id: 'rfBarsA', label: 'RF Bars A', addr: 0x02000870, type: 'rfbars' },
  { id: 'rfBarsB', label: 'RF Bars B', addr: 0x02000871, type: 'rfbars' },
  { id: 'rfPad', label: 'RF Pad', addr: 0x020008fc, ...enumOf(PAD), write: true, group: 'rf' },
  { id: 'linkCount', label: 'Linked Transmitters', addr: 0x02000f00, ...num('u8', 0, 1) },
  { id: 'linkCid', label: 'Linked Transmitter', addr: 0x02000f10, type: 'cid' },
  { id: 'linkOnline', label: 'Linked Transmitter Online', addr: 0x02000f30, ...enumOf({ 0: 'Offline', 1: 'Online' }) },
  { id: 'encryption', label: 'Encryption', addr: 0x02002000, ...enumOf({ 0: 'Off', 3: 'On' }), write: true, group: 'rf' },
  { id: 'encryptionError', label: 'Encryption Error', addr: 0x02002002, ...bool },
]);

/** The settings only newer firmware holds. */
export const ADXR_NEWER_IDS = Object.freeze(ADXR_PROPS.filter((p) => p.newer && p.type !== 'action').map((p) => p.id));
export const ADXR_BY_ID = new Map(ADXR_PROPS.map((p) => [p.id, p]));
export const ADXR_BY_ADDR = new Map(ADXR_PROPS.map((p) => [p.addr, p]));

/** What moves: read every second. */
export const ADXR_METER_IDS = Object.freeze([
  'rfA', 'rfB', 'afLeft', 'afRight', 'quality', 'linkBars', 'rfLamp', 'rfBarsA', 'rfBarsB',
  'levelLeft', 'levelRight', 'headphones', 'volume', 'effectiveVolume', 'batteryBars', 'batteryCharge',
]);
/** What is read in rotation between meter passes: everything else. */
export const ADXR_SETTING_IDS = Object.freeze(ADXR_PROPS.map((p) => p.id).filter((id) => !ADXR_METER_IDS.includes(id)));

/** The settings dialog's sections, in order; every one starts folded. */
export const ADXR_GROUPS = Object.freeze([
  { id: 'audio', label: 'Audio', collapsed: true },
  { id: 'eq', label: 'EQ', collapsed: true },
  { id: 'rf', label: 'RF', collapsed: true },
  { id: 'showlink', label: 'ShowLink', collapsed: true },
  { id: 'power', label: 'Power', collapsed: true },
  { id: 'display', label: 'Display and Locks', collapsed: true },
  { id: 'unit', label: 'Unit', collapsed: true },
]);

/** What Reset EQ restores: the four gains, both mid frequencies and both Qs. The EQ switch stays. */
export const EQ_DEFAULTS = Object.freeze({
  eqLowShelf: 0, eqHighShelf: 0, eqLowMidGain: 0, eqHighMidGain: 0,
  eqLowMidFreq: '400 Hz', eqHighMidFreq: '2.5 kHz', eqLowMidQ: '2.9', eqHighMidQ: '2.9',
});

const SIZES = Object.freeze({ u8: 1, i8: 1, u16: 2, i16: 2, u32: 4, i32: 4 });
const isCode = (prop, code) => Object.hasOwn(prop.values, code) && !prop.readOnlyCodes?.includes(Number(code));
/** The labels a setting offers. */
export const enumOptions = (prop) => Object.keys(prop.values).filter((c) => isCode(prop, c)).map((c) => prop.values[c]);

/** The value the receiver holds, from its bytes; null when the bytes say nothing usable. */
export function decodeValue(prop, bytes) {
  if (!bytes) return null;
  switch (prop.type) {
    case 'enum':
      return bytes.length === 1 ? (prop.values[bytes[0]] ?? null) : null;
    case 'bool':
      return bytes.length === 1 ? bytes[0] !== 0 : null;
    case 'string':
      return decodeString(bytes);
    case 'hex16':
      return bytes.length === 2 ? bytes.toString('hex').toUpperCase() : null;
    case 'cid':
      return bytes.length === 16 && bytes.some((b) => b !== 0) ? bytes.toString('hex') : null;
    case 'freq5': {
      if (bytes.length !== 5 && bytes.length !== 4) return null;
      const khz = bytes.readUInt32BE(0);
      return khz >= 100_000 && khz <= 2_000_000 ? khz / 1000 : null;
    }
    case 'leds': {
      if (bytes.length !== 1) return null;
      const mask = bytes[0];
      return (mask & (mask + 1)) === 0 ? Math.log2(mask + 1) : null;
    }
    case 'rfbars': {
      if (bytes.length !== 1) return null;
      const mask = bytes[0];
      return (mask & (mask + 1)) === 0 ? Math.min(5, Math.log2(mask + 1)) : null;
    }
    case 'action':
      return null;
    default: {
      const size = SIZES[prop.type];
      if (!size || bytes.length !== size) return null;
      const n = prop.type[0] === 'i' ? bytes.readIntBE(0, size) : bytes.readUIntBE(0, size);
      if (prop.unknown?.includes(n) || n < prop.min || n > prop.max) return null;
      return prop.scale ? Math.round(n * prop.scale * 100) / 100 : n;
    }
  }
}

/** The bytes for a value, whether or not the property is a setting (the fake seeds with this). */
export function encodeRaw(prop, value) {
  switch (prop.type) {
    case 'enum': {
      const byLabel = Object.keys(prop.values).find((c) => prop.values[c] === value && isCode(prop, c));
      const code = byLabel ?? (Number.isInteger(value) && Object.hasOwn(prop.values, value) ? value : null);
      if (code === null) throw new RangeError(`one of ${enumOptions(prop).join(', ')}`);
      return Buffer.of(Number(code));
    }
    case 'bool':
      if (typeof value !== 'boolean') throw new RangeError('true or false');
      return Buffer.of(value ? 1 : 0);
    case 'string': {
      if (typeof value !== 'string' || !/^[ -~]*$/.test(value) || value.length > prop.max || (!prop.allowEmpty && !value.trim()))
        throw new RangeError(`${prop.allowEmpty ? 'up to' : '1 to'} ${prop.max} printable ASCII characters`);
      return encodeString(value);
    }
    case 'hex16': {
      const hex = String(value).replaceAll('.', '').toUpperCase();
      if (!/^[0-9A-F]{4}$/.test(hex)) throw new RangeError('four hexadecimal digits, for example F.F.F.F');
      return Buffer.from(hex, 'hex');
    }
    case 'cid': {
      const hex = String(value).replace(/[^0-9a-f]/gi, '');
      if (hex.length !== 32) throw new RangeError('a 32-digit component id');
      return Buffer.from(hex, 'hex');
    }
    case 'freq5': {
      const khz = Math.round(Number(value) * 1000);
      if (!Number.isInteger(khz)) throw new RangeError('MHz');
      const b = Buffer.alloc(5);
      b.writeUInt32BE(khz, 0);
      return b;
    }
    case 'leds':
    case 'rfbars': {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0 || n > 8) throw new RangeError('lit steps, 0 to 8');
      return Buffer.of((1 << n) - 1);
    }
    case 'action':
      return Buffer.alloc(0);
    default: {
      const size = SIZES[prop.type];
      const n = Number(value);
      if (!size || !Number.isFinite(n) || n < prop.min || n > prop.max || !Number.isInteger((n - prop.min) / prop.step)) {
        throw new RangeError(`a number from ${prop.min} to ${prop.max}${prop.step !== 1 ? ` in steps of ${prop.step}` : ''}${prop.unit ? ` ${prop.unit}` : ''}`);
      }
      const b = Buffer.alloc(size);
      if (prop.type[0] === 'i') b.writeIntBE(n, 0, size);
      else b.writeUIntBE(n, 0, size);
      return b;
    }
  }
}

/** The bytes for a setting's new value, or a RangeError naming what the setting takes. */
export function encodeValue(prop, value) {
  if (!prop?.write) throw new RangeError(`${prop?.id ?? 'this'} is not a setting of the receiver`);
  return encodeRaw(prop, value);
}

/** Why `value` is not acceptable for `prop`, or null when it is. */
export function valueError(prop, value) {
  try {
    encodeValue(prop, value);
    return null;
  } catch (err) {
    return err.message;
  }
}

/** The PropertyControl value descriptor of a setting. */
export function valueDescriptor(prop) {
  switch (prop.type) {
    case 'enum':
      return { type: 'enum', options: enumOptions(prop) };
    case 'bool':
      return { type: 'boolean' };
    case 'string':
      return { type: 'string', maxLength: prop.max };
    case 'hex16':
      return { type: 'string', maxLength: 7 };
    default:
      return { type: 'number', min: prop.min, max: prop.max, step: prop.step, ...(prop.unit ? { unit: prop.unit } : {}) };
  }
}

/** A plausible receiver, as a property store for the fake: `{ id: value }` overrides take the ids above. */
export function adxrDefaults(overrides = {}) {
  const values = {
    model: 'ADXR', serial: 'ADXR000001', deviceId: 'ADXR', flash: false, cueMode: false, band: 'G57', transMode: 0, antenna: 0,
    brightness: 2, locks: 0, displayTimeout: 0,
    batteryType: 4, batteryBars: 4, batteryMinutes: 300, batteryVoltage: 3900, batteryCycles: 12, batteryHealth: 97, batteryCharge: 80, batteryTempK: 300,
    autoOff: 0, powerSave: false, powerSaveActive: false, autoPowerSave: false,
    showLinkPower: 0, linkQuality: 200, linkBars: 5, networkId: 'FFFF', preferredId: 255, preferredAccessMode: 0, leaveAndReevaluate: true, showLinkChannel: 25, batteryHighTemp: false, gateway: '0'.repeat(32), proxied: true,
    channelName: 'Mix 1', squelch: 0, afLeft: -30, afRight: -32, volumeLock: false, codecError: false, volume: 45, audioMode: 0, headphones: true,
    limiter: 254, volumeLimit: 90, headphoneGain: -10, volumeSafety: false, gainTrim: 0, mixBalance: 20, volumeLimitOn: false, effectiveVolume: 45,
    levelLeft: 4, levelRight: 3, impedance: 0,
    eqOn: false, eqLowShelf: 0, eqHighShelf: 0, eqLowMidFreq: 2, eqLowMidQ: 2, eqLowMidGain: 0, eqHighMidFreq: 2, eqHighMidQ: 2, eqHighMidGain: 0,
    groupChannel: '1-12', frequency: 500.125, rfA: -650, rfB: -700, rfLamp: 1, quality: 5, rfBarsA: 5, rfBarsB: 4, rfPad: 0,
    linkCount: 1, linkCid: '0'.repeat(32), linkOnline: 1, encryption: 0, encryptionError: false,
    ...overrides,
  };
  const store = new Map();
  for (const prop of ADXR_PROPS) {
    // an override of `undefined` leaves the property out: older firmware, which refuses the address
    if (values[prop.id] === undefined) continue;
    const value = values[prop.id];
    // raw integers for scaled figures and enums, as the receiver stores them
    const raw = prop.scale && typeof value === 'number' ? value : value;
    if (prop.scale) {
      const b = Buffer.alloc(SIZES[prop.type]);
      if (prop.type[0] === 'i') b.writeIntBE(raw, 0, b.length);
      else b.writeUIntBE(raw, 0, b.length);
      store.set(prop.addr, b);
    } else store.set(prop.addr, encodeRaw(prop, value));
  }
  return store;
}
