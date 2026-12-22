// The AD8C antenna combiner on the wire: the same discovery and session as the transmitters,
// with its own property map. Every write reads back.

import { AdtqDevice } from '../adtq/device.js';
import { DMP, DMP_FAIL_REASON } from '../acn/pdu.js';
import { NETWORK_PROPS } from '../adtq/network.js';
import {
  PORT_COUNT, PORT_PROPS, UNIT_PROPS, UNIT_PROP_BY_ADDR, UNIT_PROP_BY_ID,
  decodeValue, encodeValue, portAddr, splitPortAddr, valueError,
} from './properties.js';

/** The control port's settings: the part of the network block an AD8C has. */
export const CONTROL_NETWORK_PROPS = Object.freeze(NETWORK_PROPS.filter((p) => p.path[0] === 'control'));
const PORT_MODE = PORT_PROPS.find((p) => p.id === 'portMode');

export class Ad8cDevice extends AdtqDevice {
  constructor(options) {
    // the eight inputs are ports, not channels: nothing here is addressed through the channel map
    super({ ...options, channels: 1 });
    this.fixedUnit = {};
  }

  async connect() {
    const identity = await super.connect();
    // changes the unit pushes: `{ port: null | n, key, value }`
    this.session.on('dmp', (prop) => {
      if (prop.vector !== DMP.EVENT) return;
      const unit = UNIT_PROP_BY_ADDR.get(prop.addr >>> 0);
      const port = unit ? null : splitPortAddr(prop.addr >>> 0);
      const def = unit ?? port?.prop;
      if (!def) return;
      const value = decodeValue(def, prop.value);
      if (value !== null) this.emit('combiner', { port: port?.port ?? null, key: def.key, value });
    });
    return identity;
  }

  /**
   * The whole unit in one pass: `{ unit: { mode, outA, … }, ports: { n: { mode, connected,
   * cascade } }, unanswered, asked }`. A field is null when the unit gave no value. Model, serial
   * and the band limits are read once per session.
   */
  async readCombiner({ fresh = false } = {}) {
    const session = this.requireSession();
    const wanted = UNIT_PROPS.filter((p) => fresh || !(p.fixed && this.fixedUnit[p.key] != null));
    const addrs = wanted.map((p) => p.addr);
    for (let port = 1; port <= PORT_COUNT; port += 1) for (const p of PORT_PROPS) addrs.push(portAddr(port, p.obj));
    const { replies, unanswered } = await session.getMany(addrs);
    const read = (addr, prop) => {
      const r = replies.get(addr);
      return r?.vector === DMP.GET_REPLY ? decodeValue(prop, r.value) : null;
    };
    const unit = {};
    for (const p of UNIT_PROPS) {
      let value = read(p.addr, p);
      if (p.fixed) {
        if (value !== null) this.fixedUnit[p.key] = value;
        else value = this.fixedUnit[p.key] ?? null;
      }
      unit[p.key] = value;
    }
    const ports = {};
    for (let port = 1; port <= PORT_COUNT; port += 1) {
      ports[port] = {};
      for (const p of PORT_PROPS) ports[port][p.key] = read(portAddr(port, p.obj), p);
    }
    return { unit, ports, unanswered: unanswered.length, asked: addrs.length };
  }

  /** The control port's network settings, flat by key; see `AdtqDevice.readNetwork`. */
  readControlNetwork(options = {}) {
    return this.readNetwork({ ...options, props: CONTROL_NETWORK_PROPS });
  }

  async #write(addr, prop, value) {
    const session = this.requireSession();
    const bad = valueError(prop, value);
    if (bad) throw new RangeError(`${prop.id} expects ${bad}`);
    const r = await session.set(addr, encodeValue(prop, value));
    const after = r.after ? decodeValue(prop, r.after) : null;
    const out = { ok: r.ok, value: after, key: prop.key };
    if (r.refused !== null && r.refused !== undefined) out.refused = DMP_FAIL_REASON[r.refused] ?? `code ${r.refused}`;
    return out;
  }

  /** Writes one unit setting by its id (`combinerMode`, `fanMode`, `deviceName`, …) and reads it back. */
  async setUnitProperty(id, value) {
    const prop = UNIT_PROP_BY_ID.get(id);
    if (!prop) throw new RangeError(`no AD8C setting ${id}`);
    return this.#write(prop.addr, prop, value);
  }

  /** One input port's mode, `Auto` or `Override`, read back. */
  async setPortMode(port, mode) {
    return this.#write(portAddr(port, PORT_MODE.obj), PORT_MODE, mode);
  }
}
