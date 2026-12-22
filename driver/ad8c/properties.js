// The AD8C antenna combiner's DMP property map: the addresses the plugin uses and how their
// values decode. Eight input ports, combined four to one (outputs A and B) or eight to one
// (output A+B).

/** The device classes an AD8C or AD8CX advertises in SLP (`esta.dmp/cd:<id>`). */
export const AD8C_DEVICE_CLASSES = new Set([
  '317653EC-2932-11ED-8BBF-0015C5F3F612', '058C554A-FD5A-11E3-A8D1-0015C5F3F612', '326B64EA-2932-11ED-8BBF-0015C5F3F612',
  '326AFDD4-2932-11ED-8BBF-0015C5F3F612', '3176BC74-2932-11ED-8BBF-0015C5F3F612', '058CC71E-FD5A-11E3-8BEE-0015C5F3F612',
  '326A2FF8-2932-11ED-8BBF-0015C5F3F612', '326A99C0-2932-11ED-8BBF-0015C5F3F612', '326894D6-2932-11ED-8BBF-0015C5F3F612',
  '3267C966-2932-11ED-8BBF-0015C5F3F612', '32674234-2932-11ED-8BBF-0015C5F3F612', '32683180-2932-11ED-8BBF-0015C5F3F612',
]);
/** The model name every one of them carries. */
export const AD8C_MODEL = 'AD8C';
/** True for an SLP reply from an AD8C: by its device class, or by the model it names. */
export const isAd8c = (reply) =>
  AD8C_DEVICE_CLASSES.has(String(reply?.dcid ?? '').toUpperCase()) || String(reply?.fctn ?? '').trim().toUpperCase() === AD8C_MODEL;

export const PORT_COUNT = 8;
/** `0x02 <port - 1> <object>`. */
export function portAddr(port, obj) {
  if (!Number.isInteger(port) || port < 1 || port > PORT_COUNT) throw new RangeError(`port must be 1..${PORT_COUNT} (got ${port})`);
  return ((0x02 << 24) | ((port - 1) << 16) | obj) >>> 0;
}

export const COMBINER_MODES = Object.freeze({ 0: '4 to 1', 1: '8 to 1' });
export const COMBINING_LEVELS = Object.freeze({ 0: 'Open', 1: '1 to 2', 2: '2 to 1', 3: '4 to 1', 4: '8 to 1', 5: '16 to 1', 6: '32 to 1 or more', 255: 'Not applicable' });
export const PORT_MODES = Object.freeze({ 0: 'Auto', 1: 'Override' });
export const CASCADE_STATES = Object.freeze({ 0: '4 to 1', 1: '8 to 1', 2: '16 to 1', 3: '32 to 1 or more' });
export const FAN_MODES = Object.freeze({ 0: 'Automatic', 1: 'Always on' });
export const BRIGHTNESS_LEVELS = Object.freeze({ 0: 'Auto', 1: 'Low', 2: 'Medium', 3: 'High' });
export const DISPLAY_ORIENTATIONS = Object.freeze({ 0: 'Normal', 1: 'Inverted' });
export const DISPLAY_SLEEP = Object.freeze({ 0: 'Off', 1: 'After 10 s', 2: 'After 30 s', 3: 'After 60 s' });
export const DEVICE_NAME_PATTERN = /^[\x20-\x7a~]{1,31}$/;

/**
 * The unit's properties. `kind` is how the value decodes: `flag` is one byte, 1 = true; `enum`
 * one byte through `options`; `i8` a signed byte; `u8` a byte; `u32` a 4-byte number; `string`
 * a length-prefixed string. `id` is the property a controller writes it by (absent: read-only).
 * `fixed` cannot change while a session lasts.
 */
export const UNIT_PROPS = Object.freeze([
  { key: 'model', addr: 0x01000000, kind: 'string', fixed: true },
  { key: 'serial', addr: 0x01000002, kind: 'string', fixed: true },
  { key: 'name', addr: 0x01000012, kind: 'string', id: 'deviceName' },
  { key: 'identify', addr: 0x01000021, kind: 'flag', id: 'identify' },
  { key: 'powerLock', addr: 0x01000023, kind: 'flag', id: 'powerLock' },
  { key: 'temperature', addr: 0x01000024, kind: 'i8' },
  { key: 'fanMode', addr: 0x01000025, kind: 'enum', options: FAN_MODES, id: 'fanMode' },
  { key: 'serviceFans', addr: 0x01000026, kind: 'flag' },
  { key: 'overTemperature', addr: 0x01000028, kind: 'flag' },
  { key: 'systemFault', addr: 0x01000029, kind: 'u8' },
  { key: 'uptime', addr: 0x0100002b, kind: 'string' },
  { key: 'bandLower', addr: 0x01070001, kind: 'u32', fixed: true },
  { key: 'bandUpper', addr: 0x01070002, kind: 'u32', fixed: true },
  { key: 'mode', addr: 0x01070055, kind: 'enum', options: COMBINER_MODES, id: 'combinerMode' },
  { key: 'outA', addr: 0x01070056, kind: 'flag' },
  { key: 'outB', addr: 0x01070057, kind: 'flag' },
  { key: 'outAB', addr: 0x01070058, kind: 'flag' },
  { key: 'levelA', addr: 0x01070065, kind: 'enum', options: COMBINING_LEVELS },
  { key: 'levelB', addr: 0x01070066, kind: 'enum', options: COMBINING_LEVELS },
  { key: 'levelAB', addr: 0x01070067, kind: 'enum', options: COMBINING_LEVELS },
  { key: 'brightness', addr: 0x010c0001, kind: 'enum', options: BRIGHTNESS_LEVELS, id: 'frontPanelBrightness' },
  { key: 'orientation', addr: 0x010c0002, kind: 'enum', options: DISPLAY_ORIENTATIONS, id: 'frontPanelOrientation' },
  { key: 'displaySleep', addr: 0x010c0004, kind: 'enum', options: DISPLAY_SLEEP, id: 'displaySleep' },
  { key: 'panelLock', addr: 0x010c0010, kind: 'flag', id: 'panelLock' },
  { key: 'externalDc', addr: 0x010f0100, kind: 'i8' },
]);

/** Each input port's properties, at `portAddr(port, obj)`. */
export const PORT_PROPS = Object.freeze([
  { key: 'mode', obj: 0x0875, kind: 'enum', options: PORT_MODES, id: 'portMode' },
  { key: 'connected', obj: 0x0876, kind: 'flag' },
  { key: 'cascade', obj: 0x0877, kind: 'enum', options: CASCADE_STATES },
]);

export const UNIT_PROP_BY_ADDR = new Map(UNIT_PROPS.map((p) => [p.addr, p]));
export const UNIT_PROP_BY_ID = new Map(UNIT_PROPS.filter((p) => p.id).map((p) => [p.id, p]));
const PORT_PROP_BY_OBJ = new Map(PORT_PROPS.map((p) => [p.obj, p]));
/** `port1Mode` … `port8Mode`: the property that sets one input port's mode. */
export const portModeId = (port) => `port${port}Mode`;
export const PORT_MODE_IDS = Object.freeze(Array.from({ length: PORT_COUNT }, (_, i) => portModeId(i + 1)));

/** `{ port, prop }` for a port address this map names, else null. */
export function splitPortAddr(addr) {
  if ((addr >>> 24) !== 0x02) return null;
  const port = ((addr >>> 16) & 0xff) + 1;
  const prop = PORT_PROP_BY_OBJ.get(addr & 0xffff);
  return prop && port <= PORT_COUNT ? { port, prop } : null;
}

/** A raw value as the plugin reports it, or null when the bytes are not that kind. */
export function decodeValue(prop, v) {
  if (!v) return null;
  switch (prop.kind) {
    case 'flag':
      return v.length === 1 ? v[0] === 1 : null;
    case 'enum':
      return v.length === 1 ? prop.options[v[0]] ?? null : null;
    case 'u8':
      return v.length === 1 ? v[0] : null;
    case 'i8':
      return v.length === 1 ? v.readInt8(0) : null;
    case 'u32':
      return v.length === 4 ? v.readUInt32BE(0) : null;
    case 'string':
      return v.length >= 2 && v.readUInt16BE(0) === v.length ? v.subarray(2).toString('latin1').replace(/\0+$/, '') : null;
    default:
      return null;
  }
}

/** Why `value` cannot be written to `prop`, or null when it can. */
export function valueError(prop, value) {
  if (!prop.id) return 'nothing: it is read-only';
  switch (prop.kind) {
    case 'flag':
      return typeof value === 'boolean' ? null : 'true or false';
    case 'enum':
      return Object.values(prop.options).includes(value) ? null : `one of ${Object.values(prop.options).join(', ')}`;
    case 'string':
      return typeof value === 'string' && DEVICE_NAME_PATTERN.test(value) ? null : '1-31 printable ASCII characters, none of { } |';
    default:
      return 'nothing: it is read-only';
  }
}

/** The bytes to SET for a value `valueError` passed. */
export function encodeValue(prop, value) {
  switch (prop.kind) {
    case 'flag':
      return Buffer.from([value ? 1 : 0]);
    case 'enum':
      return Buffer.from([Number(Object.keys(prop.options).find((k) => prop.options[k] === value))]);
    case 'string': {
      const out = Buffer.alloc(2 + value.length);
      out.writeUInt16BE(out.length, 0);
      out.write(value, 2, 'latin1');
      return out;
    }
    default:
      throw new RangeError(`${prop.key} is read-only`);
  }
}

/** What a property's control offers, as a PropertyControl value descriptor. */
export function valueDescriptor(prop) {
  if (prop.kind === 'flag') return { type: 'boolean' };
  if (prop.kind === 'enum') return { type: 'enum', options: Object.values(prop.options) };
  return { type: 'string', maxLength: 31 };
}
