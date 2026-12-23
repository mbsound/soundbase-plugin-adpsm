// One ADXR in-ear receiver, reached through its AD610 access point: a held-open plain-DMP
// session, typed reads and writes with read-back, and the changes the receiver pushes.

import { EventEmitter } from 'node:events';
import { PlainSession } from '../acn/plain-session.js';
import { DMP, DMP_FAIL_REASON } from '../acn/pdu.js';
import { receiverRegistry } from '../adtq/receiver-registry.js';
import {
  ADXR_BY_ADDR,
  ADXR_BY_ID,
  ADXR_METER_IDS,
  ADXR_NEWER_IDS,
  ADXR_PROPS,
  EQ_DEFAULTS,
  decodeValue,
  encodeValue,
} from './properties.js';

const noop = () => {};

export class AdxrDevice extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} options.host the access point's address
   * @param {number} options.port the receiver's own port on it, from the access point's advert
   * @param {Buffer|string} options.cid the receiver's component id, from the same advert
   * @param {number} [options.slpPort]
   * @param {boolean} [options.multicast=true]
   * @param {object} [options.session] session timings
   */
  constructor({ host, port, cid, slpPort, multicast = true, session = {}, log = noop }) {
    super();
    this.host = host;
    this.port = port;
    this.cid = Buffer.isBuffer(cid) ? Buffer.from(cid) : Buffer.from(String(cid).replace(/[^0-9a-f]/gi, ''), 'hex');
    if (this.cid.length !== 16) throw new Error('an ADXR needs its 16-byte component id, from the access point\'s advert');
    this.id = this.cid.toString('hex');
    this.slpPort = slpPort;
    this.multicast = multicast;
    this.sessionOptions = session;
    this.log = log;
    this.session = null;
    this.closed = false;
    // the newer settings this receiver's firmware lacks: never read, shown or written
    this.lacking = new Set(ADXR_NEWER_IDS);
  }

  get connected() {
    return Boolean(this.session?.ready) && !this.closed;
  }

  /** Opens the session and reads the receiver's identity. */
  async connect() {
    const session = new PlainSession({
      host: this.host,
      port: this.port,
      deviceCid: this.cid,
      multicast: this.multicast,
      ...(this.slpPort ? { slpPort: this.slpPort } : {}),
      ...this.sessionOptions,
      log: this.log,
    });
    session.on('error', (err) => this.emit('error', err));
    session.on('leaving', () => this.emit('leaving'));
    session.on('close', () => {
      if (this.session === session && !this.closed) this.emit('dropped');
    });
    // what the receiver pushes on its own: a setting changed on the pack, a lamp, the battery
    session.on('dmp', (prop) => {
      if (prop.vector !== DMP.EVENT) return;
      const def = ADXR_BY_ADDR.get(prop.addr >>> 0);
      if (!def) return;
      const value = decodeValue(def, prop.value);
      if (value !== null) this.emit('change', { id: def.id, value });
    });
    this.session = session;
    receiverRegistry.hold(this.id, this);
    try {
      await session.open();
    } catch (err) {
      receiverRegistry.release(this.id, this);
      throw err;
    }
    // one read of each newer setting: only a value in reply means the receiver holds it
    this.lacking = new Set();
    const newer = await this.read(ADXR_NEWER_IDS);
    this.lacking = new Set(ADXR_NEWER_IDS.filter((id) => newer.values[id] === null));
    const { values } = await this.read(['model', 'serial', 'deviceId', 'band', 'transMode']);
    return {
      model: values.model ?? 'ADXR',
      serial: values.serial ?? null,
      name: values.deviceId ?? null,
      band: values.band ?? null,
      transMode: values.transMode ?? null,
    };
  }

  requireSession() {
    if (!this.connected) throw new Error('no live session with the receiver');
    return this.session;
  }

  /**
   * Reads properties by id: `{ values: { id: value|null }, unanswered, asked }`. The access
   * point relays over radio, so few requests are in flight and each waits a while.
   */
  async read(ids, { concurrency = 3, retries = 1, timeoutMs } = {}) {
    const session = this.requireSession();
    const props = ids.filter((id) => !this.lacking.has(id)).map((id) => ADXR_BY_ID.get(id)).filter(Boolean);
    const { replies, unanswered } = await session.getMany(props.map((p) => p.addr), { concurrency, retries, timeoutMs });
    const values = {};
    for (const p of props) {
      const r = replies.get(p.addr);
      values[p.id] = r?.vector === DMP.GET_REPLY ? decodeValue(p, r.value) : null;
    }
    return { values, unanswered: unanswered.length, asked: props.length };
  }

  readAll() {
    return this.read(ADXR_PROPS.map((p) => p.id));
  }

  readMeters() {
    return this.read(ADXR_METER_IDS, { retries: 0, timeoutMs: 900 });
  }

  /**
   * SETs one setting and reads it back: `{ ok, value, id, refused? }`, `value` being what the
   * receiver then holds. A SET the receiver ignores is otherwise invisible.
   */
  async write(id, value) {
    const prop = ADXR_BY_ID.get(id);
    if (!prop?.write || this.lacking.has(id)) throw new RangeError(`${id} is not a setting of the receiver`);
    const session = this.requireSession();
    const r = await session.set(prop.addr, encodeValue(prop, value));
    const after = r.after ? decodeValue(prop, r.after) : null;
    const out = { ok: r.ok, value: after, id };
    if (r.refused !== null && r.refused !== undefined) out.refused = DMP_FAIL_REASON[r.refused] ?? `code ${r.refused}`;
    return out;
  }

  /** An action: an empty SET with nothing to read back. The newer ones came with the preferred id. */
  async pulse(id) {
    const prop = ADXR_BY_ID.get(id);
    if (prop?.type !== 'action') throw new RangeError(`${id} is not an action of the receiver`);
    if (prop.newer && this.lacking.has('preferredId')) throw new RangeError(`${id} is not an action of this receiver`);
    const session = this.requireSession();
    const r = await session.set(prop.addr, Buffer.alloc(0));
    const out = { ok: r.ok, id };
    if (r.refused !== null && r.refused !== undefined) out.refused = DMP_FAIL_REASON[r.refused] ?? `code ${r.refused}`;
    return out;
  }

  /** The eight EQ bands back to their defaults, one write each; the EQ switch is left as it is. */
  async resetEq() {
    const results = [];
    for (const [id, value] of Object.entries(EQ_DEFAULTS)) {
      if (!this.connected) break;
      results.push(await this.write(id, value));
    }
    return results;
  }

  async close() {
    this.closed = true;
    receiverRegistry.release(this.id, this);
    const session = this.session;
    this.session = null;
    if (session) await session.close();
  }
}
