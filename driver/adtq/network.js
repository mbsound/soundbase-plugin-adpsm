// The unit's network side: the control port's IP settings, the two Dante ports, and the Dante
// device settings. The same addresses on an ADTQ and an ADTD.
//
// One table drives everything: the driver reads and writes from it, the adapter builds its
// property descriptors and state from it, and the fake accepts what it allows.

import { isIpv4 } from '../netutil.js';
import { decodeString, encodeString } from './properties.js';

/** Device scope, replaced whole: `{ control, dantePrimary, danteSecondary, dante }`. */
export const NETWORK_KEY = 'x.shure-adtq.network';

export const IP_MODES = Object.freeze(['DHCP', 'Static']);
export const DANTE_SAMPLE_RATES = Object.freeze([48000, 96000]);
export const DANTE_ENCODINGS = Object.freeze({ 24: 'PCM 24', 32: 'PCM 32' });
/** `0` is a state the unit can report, not one to write. */
export const DANTE_NETWORK_MODES = Object.freeze({ 0: 'Unknown', 1: 'Switched', 2: 'Redundant' });
const DANTE_NETWORK_MODES_SETTABLE = Object.freeze(['Switched', 'Redundant']);
export const DANTE_DOMAIN_STATES = Object.freeze({ 0: 'None', 1: 'Initializing', 2: 'Disconnected', 3: 'Connected' });
export const DANTE_NAME_MAX = 31;
const DANTE_NAME = /^[a-zA-Z0-9]$|^[a-zA-Z0-9][a-zA-Z0-9-]{0,29}[a-zA-Z0-9]$/;

const port = (group, base, ids) => [
  { key: `${group}Mac`, path: [group, 'mac'], addr: base + 0x00, kind: 'mac', fixed: true },
  { key: `${group}Mode`, path: [group, 'mode'], addr: base + 0x01, kind: 'enum', options: { 0: IP_MODES[0], 1: IP_MODES[1] }, size: 1, id: ids.mode },
  { key: `${group}Address`, path: [group, 'address'], addr: base + 0x02, kind: 'ip' },
  { key: `${group}Subnet`, path: [group, 'subnet'], addr: base + 0x03, kind: 'ip' },
  { key: `${group}Gateway`, path: [group, 'gateway'], addr: base + 0x04, kind: 'ip' },
  { key: `${group}StaticAddress`, path: [group, 'staticAddress'], addr: base + 0x05, kind: 'ip', id: ids.address },
  { key: `${group}StaticSubnet`, path: [group, 'staticSubnet'], addr: base + 0x06, kind: 'mask', id: ids.subnet },
  { key: `${group}StaticGateway`, path: [group, 'staticGateway'], addr: base + 0x07, kind: 'ip', id: ids.gateway },
];

/**
 * `key` is the flat name in the driver's device state, `path` where it sits under NETWORK_KEY,
 * `id` the property a controller writes it by (absent: read-only), `fixed` what cannot change.
 */
export const NETWORK_PROPS = Object.freeze([
  ...port('control', 0x01010100, { mode: 'ipMode', address: 'staticIpAddress', subnet: 'staticSubnetMask', gateway: 'staticGateway' }),
  ...port('dantePrimary', 0x01400400, { mode: 'dantePrimaryIpMode', address: 'dantePrimaryStaticIpAddress', subnet: 'dantePrimaryStaticSubnetMask', gateway: 'dantePrimaryStaticGateway' }),
  ...port('danteSecondary', 0x01400500, { mode: 'danteSecondaryIpMode', address: 'danteSecondaryStaticIpAddress', subnet: 'danteSecondaryStaticSubnetMask', gateway: 'danteSecondaryStaticGateway' }),
  { key: 'danteName', path: ['dante', 'name'], addr: 0x01400112, kind: 'danteName', id: 'danteDeviceName' },
  { key: 'danteNameConflict', path: ['dante', 'nameConflict'], addr: 0x01400120, kind: 'bool' },
  { key: 'danteNetworkMode', path: ['dante', 'networkMode'], addr: 0x01400303, kind: 'enum', options: DANTE_NETWORK_MODES, settable: DANTE_NETWORK_MODES_SETTABLE, size: 1, id: 'danteNetworkMode' },
  // the receive latency as the unit holds it, a 4-byte number; shown, not set
  { key: 'danteLatency', path: ['dante', 'latency'], addr: 0x01400304, kind: 'u32' },
  { key: 'danteClockMaster', path: ['dante', 'clockMaster'], addr: 0x01400310, kind: 'bool' },
  { key: 'danteTxFlows', path: ['dante', 'txFlows'], addr: 0x01400330, kind: 'u8' },
  { key: 'danteRxFlows', path: ['dante', 'rxFlows'], addr: 0x01400331, kind: 'u8' },
  { key: 'danteSampleRate', path: ['dante', 'sampleRate'], addr: 0x01400340, kind: 'rate', id: 'danteSampleRate' },
  { key: 'danteEncoding', path: ['dante', 'encoding'], addr: 0x01400341, kind: 'enum', options: DANTE_ENCODINGS, size: 2, id: 'danteEncoding' },
  { key: 'danteLocked', path: ['dante', 'locked'], addr: 0x01400361, kind: 'bool' },
  { key: 'danteDomain', path: ['dante', 'domain'], addr: 0x01400610, kind: 'enum', options: DANTE_DOMAIN_STATES, size: 1 },
]);

export const NETWORK_PROP_BY_ADDR = new Map(NETWORK_PROPS.map((p) => [p.addr, p]));
export const NETWORK_PROP_BY_ID = new Map(NETWORK_PROPS.filter((p) => p.id).map((p) => [p.id, p]));

const ipText = (v, littleEndian) => {
  const b = littleEndian ? [v[3], v[2], v[1], v[0]] : [...v];
  return b.join('.');
};
const ipBytes = (text, littleEndian) => {
  const b = text.split('.').map(Number);
  return Buffer.from(littleEndian ? b.reverse() : b);
};

/** True for a contiguous subnet mask ("255.252.0.0"), not "0.0.0.0". */
export function isSubnetMask(text) {
  if (!isIpv4(text)) return false;
  const n = text.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
  if (n === 0) return false;
  const inverted = (~n >>> 0);
  return (inverted & (inverted + 1)) === 0;
}

/**
 * A raw value as the plugin reports it, or null when the bytes are not that kind. Addresses are
 * 4-byte numbers; `littleEndian` is the byte order the unit uses (see
 * `AdtqDevice.readNetwork`, which tells it from the control port's own address).
 */
export function decodeNetwork(prop, v, { littleEndian = false } = {}) {
  if (!v) return null;
  switch (prop.kind) {
    case 'ip':
    case 'mask':
      return v.length === 4 ? ipText(v, littleEndian) : null;
    case 'mac':
      return v.length === 6 ? [...v].map((b) => b.toString(16).padStart(2, '0')).join(':') : null;
    case 'bool':
      return v.length === 1 ? v[0] === 1 : null;
    case 'u8':
      return v.length === 1 ? v[0] : null;
    case 'enum': {
      if (v.length !== prop.size) return null;
      return prop.options[v.readUIntBE(0, v.length)] ?? null;
    }
    case 'rate':
    case 'u32':
      return v.length === 4 ? v.readUInt32BE(0) : null;
    case 'danteName':
      return decodeString(v);
    default:
      return null;
  }
}

/** Why `value` cannot be written to `prop`, or null when it can. */
export function networkValueError(prop, value) {
  switch (prop.kind) {
    case 'ip':
      return typeof value === 'string' && isIpv4(value) ? null : 'an IPv4 address such as 10.0.0.20';
    case 'mask':
      return typeof value === 'string' && isSubnetMask(value) ? null : 'a subnet mask such as 255.252.0.0';
    case 'enum': {
      const offered = prop.settable ?? Object.values(prop.options);
      return offered.includes(value) ? null : `one of ${offered.join(', ')}`;
    }
    case 'rate':
      return DANTE_SAMPLE_RATES.includes(Number(value)) ? null : `one of ${DANTE_SAMPLE_RATES.join(', ')} Hz`;
    case 'danteName':
      return typeof value === 'string' && DANTE_NAME.test(value) ? null : `1-${DANTE_NAME_MAX} letters, digits and hyphens, not starting or ending with a hyphen`;
    default:
      return 'nothing: it is read-only';
  }
}

/** The bytes to SET for a value `networkValueError` passed. */
export function encodeNetwork(prop, value, { littleEndian = false } = {}) {
  switch (prop.kind) {
    case 'ip':
    case 'mask':
      return ipBytes(value, littleEndian);
    case 'enum': {
      const code = Number(Object.keys(prop.options).find((k) => prop.options[k] === value));
      const b = Buffer.alloc(prop.size);
      b.writeUIntBE(code, 0, prop.size);
      return b;
    }
    case 'rate': {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(Number(value), 0);
      return b;
    }
    case 'danteName':
      return encodeString(value);
    default:
      throw new RangeError(`${prop.key} is read-only`);
  }
}

/** The nested object reported under NETWORK_KEY, from the flat device state; null when empty. */
export function networkState(device) {
  const out = {};
  let any = false;
  for (const prop of NETWORK_PROPS) {
    const v = device[prop.key];
    if (v === null || v === undefined) continue;
    (out[prop.path[0]] ??= {})[prop.path[1]] = v;
    any = true;
  }
  return any ? out : null;
}

/** What a property's control offers, as a PropertyControl value descriptor. */
export function networkValueDescriptor(prop) {
  switch (prop.kind) {
    case 'enum':
      return { type: 'enum', options: [...(prop.settable ?? Object.values(prop.options))] };
    case 'rate':
      return { type: 'enum', options: [...DANTE_SAMPLE_RATES], unit: 'Hz' };
    case 'danteName':
      return { type: 'string', maxLength: DANTE_NAME_MAX };
    default:
      return { type: 'string', maxLength: 15 };
  }
}

/** The sections of the settings dialog the network properties are filed under, in order. */
export const NETWORK_GROUPS = Object.freeze([
  { id: 'network', label: 'Control network', collapsed: true },
  { id: 'dantePrimary', label: 'Dante primary', collapsed: true },
  { id: 'danteSecondary', label: 'Dante secondary', collapsed: true },
  { id: 'dante', label: 'Dante', collapsed: true },
]);
const FIELD_LABELS = Object.freeze({
  mode: 'IP mode', staticAddress: 'Static IP address', staticSubnet: 'Static subnet mask', staticGateway: 'Static gateway',
  name: 'Dante device name', networkMode: 'Network mode', sampleRate: 'Sample rate', encoding: 'Encoding',
});

/** The ports whose address settings are edited together and sent with one Apply. */
const PORT_IDS = Object.freeze({
  control: { apply: 'applyNetwork', address: 'ipAddress' },
  dantePrimary: { apply: 'dantePrimaryApplyNetwork', address: 'dantePrimaryIpAddress' },
  danteSecondary: { apply: 'danteSecondaryApplyNetwork', address: 'danteSecondaryIpAddress' },
});
const STAGED_FIELDS = Object.freeze(['mode', 'staticAddress', 'staticSubnet', 'staticGateway']);
const isStaged = (prop) => Boolean(prop.id) && PORT_IDS[prop.path[0]] !== undefined && STAGED_FIELDS.includes(prop.path[1]);

/**
 * The network properties as PropertyControl descriptors, bound under `stateKey`, in dialog
 * order. A port's IP mode and static fields are edits held by the plugin (bound to
 * `<port>.edit`) until its Apply switch is turned on: then the static address, mask and
 * gateway are written, and the mode last, so the unit never switches to Static with a stale
 * address. The port's current address is a read-only row beside the mode. The static fields
 * show only while the edited mode is Static. Everything else is written as it is changed.
 */
export function networkPropertyDescriptors(props = NETWORK_PROPS, stateKey = NETWORK_KEY) {
  const out = [];
  const device = (id, path, value, label, group, extra = {}) => ({ id, scope: 'device', access: 'readWrite', stateBinding: { key: stateKey, path }, value, label, group, ...extra });
  for (const prop of props.filter((p) => p.id)) {
    const [port, field] = prop.path;
    const group = port === 'control' ? 'network' : port;
    if (!isStaged(prop)) {
      out.push(device(prop.id, [port, field], networkValueDescriptor(prop), FIELD_LABELS[field] ?? prop.id, group));
      continue;
    }
    const value = prop.kind === 'ip' ? { type: 'string', format: 'ipv4' } : prop.kind === 'mask' ? { type: 'string', format: 'subnetMask' } : networkValueDescriptor(prop);
    const mode = props.find((p) => p.path[0] === port && p.path[1] === 'mode');
    const whenStatic = field === 'mode' ? {} : { visibleWhen: { property: mode.id, in: [IP_MODES[1]] } };
    out.push(device(prop.id, [port, 'edit', field], value, FIELD_LABELS[field], group, whenStatic));
    if (field === 'mode') {
      // the address the port has now, to the right of its mode
      out.push({ ...device(PORT_IDS[port].address, [port, 'address'], { type: 'string' }, 'IP address', group), access: 'readOnly' });
    }
    if (field === 'staticGateway') {
      // changing the control port's address moves the unit and ends the session: the host asks first
      out.push(device(PORT_IDS[port].apply, [port, 'apply'], { type: 'boolean' }, 'Apply', group, port === 'control' ? { effects: ['communicationRestart'] } : {}));
    }
  }
  return out;
}

/**
 * The edits to a port's address settings that have not been sent yet. `stage` takes a staged
 * property's new value; `apply` sends a port's edits and forgets them; `decorate` adds each
 * port's `edit` values (the edits over the unit's own), `apply: false` and `pending` to the
 * network state the host is shown.
 */
export class NetworkEdits {
  constructor(props = NETWORK_PROPS) {
    this.props = props.filter(isStaged);
    this.byId = new Map(this.props.map((p) => [p.id, p]));
    this.applyPorts = new Map(Object.entries(PORT_IDS).filter(([port]) => this.props.some((p) => p.path[0] === port)).map(([port, ids]) => [ids.apply, port]));
    this.edits = new Map(); // property id -> value
  }

  /** True for a property this holds back until Apply. */
  stages(id) {
    return this.byId.has(id);
  }

  /** The port an Apply property sends, or undefined. */
  applyPort(id) {
    return this.applyPorts.get(id);
  }

  /** Why `value` cannot be staged for `id`, or null. */
  error(id, value) {
    return networkValueError(this.byId.get(id), value);
  }

  stage(id, value) {
    this.edits.set(id, value);
  }

  /** `[{ id, value }]` to write for a port, static fields first and the mode last. */
  plan(port) {
    const order = ['staticAddress', 'staticSubnet', 'staticGateway', 'mode'];
    return this.props
      .filter((p) => p.path[0] === port && this.edits.has(p.id))
      .sort((a, b) => order.indexOf(a.path[1]) - order.indexOf(b.path[1]))
      .map((p) => ({ id: p.id, value: this.edits.get(p.id) }));
  }

  /**
   * Sends a port's edits through `write(id, value)` (which resolves with the driver's
   * `{ ok, value, refused }`), in order, and forgets them. Stops at the first write the unit
   * refuses or does not take, so a mode change never follows a failed address. Returns
   * `{ sent: [{ id, ok }], failed: id | null }`.
   */
  async apply(port, write) {
    const sent = [];
    let failed = null;
    for (const { id, value } of this.plan(port)) {
      const r = await write(id, value);
      // no read-back at all is what a control port that has just moved looks like: not a failure
      const ok = r.value === null ? !r.refused : r.ok;
      sent.push({ id, ok });
      if (!ok) {
        failed = id;
        break;
      }
    }
    for (const p of this.props) if (p.path[0] === port) this.edits.delete(p.id);
    return { sent, failed };
  }

  decorate(state) {
    if (!state) return state;
    for (const port of new Set(this.props.map((p) => p.path[0]))) {
      const live = state[port];
      if (!live) continue;
      const edit = {};
      let pending = false;
      for (const p of this.props.filter((x) => x.path[0] === port)) {
        const staged = this.edits.has(p.id);
        if (staged && this.edits.get(p.id) !== live[p.path[1]]) pending = true;
        const v = staged ? this.edits.get(p.id) : live[p.path[1]];
        if (v !== undefined && v !== null) edit[p.path[1]] = v;
      }
      state[port] = { ...live, edit, apply: false, pending };
    }
    return state;
  }
}
