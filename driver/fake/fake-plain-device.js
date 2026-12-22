// A device that speaks standard DMP (protocol 2) in the clear, with no hardware: a property
// store behind the real wire. Also an access point that answers SLP for itself and for every
// portable it proxies, each portable on a port of its own at the access point's address.
//
// The wire is the one `PlainSession` expects: JOIN answered with JOIN_ACCEPT and a reciprocal
// JOIN; the controller's declaration of protocol 2 accepted, and the device's own declaration
// sent for the controller to accept; GET answered with GET_REPLY or GET_FAIL; a SET applied in
// silence unless `echoSets` (the controller reads it back); SUBSCRIBE accepted and the property
// pushed as an EVENT when it changes; reliable wrappers acknowledged.

import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import * as wire from '../acn/pdu.js';
import { SHURE_CID_TAIL, buildGatewayAdvert, isSrvRqst } from '../acn/slp.js';
import { ADXR_GATEWAY_COUNT_ADDR } from '../adxr/properties.js';

const noop = () => {};
const PLAIN = 2;
const management = (vector) => wire.pduEncode(vector, null, wire.u32(PLAIN), 1);
/** DMP vectors the shared codec does not name. */
const V = Object.freeze({ SUBSCRIBE: 7, UNSUBSCRIBE: 8, SUB_ACCEPT: 12, SUB_REJECT: 13 });
const FAIL_NOT_A_PROPERTY = 2;
const FAIL_DATA_ERROR = 5;
/** the root-layer LEAVING a member sends when it leaves a channel */
const ROOT_LEAVING = 8;

/** A component id in Shure's form: four random bytes, then the fixed tail. */
export const fakeCid = (lead = 'ff2c') =>
  Buffer.concat([Buffer.from(lead, 'hex'), randomBytes(2), Buffer.from(SHURE_CID_TAIL, 'hex')]);

const bind = (sock, port, host) =>
  new Promise((resolve, reject) => {
    sock.once('error', reject);
    sock.bind(port, host, () => {
      sock.removeListener('error', reject);
      resolve(sock.address().port);
    });
  });

export class FakePlainDevice extends EventEmitter {
  /**
   * @param {object} options
   * @param {Buffer} [options.cid]
   * @param {string} [options.fctn] the model tag the advert carries (`ADXR`, `AD610`)
   * @param {string} [options.uacn] the name the advert carries
   * @param {string} [options.host]
   * @param {Map<number, Buffer>} [options.props] address -> value
   * @param {boolean} [options.echoSets=false] answer an accepted SET with an EVENT, as some units do
   * @param {boolean} [options.declares=true] declare protocol 2 to the controller once joined
   */
  constructor({ cid = fakeCid(), fctn = 'ADXR', uacn = 'ADXR A', host = '127.0.0.1', props = new Map(), echoSets = false, declares = true, log = noop } = {}) {
    super();
    this.cid = Buffer.from(cid);
    this.fctn = fctn;
    this.uacn = uacn;
    this.host = host;
    this.props = props;
    this.echoSets = echoSets;
    this.declares = declares;
    this.log = log;
    /** value checks a SET must pass: address -> (value: Buffer) => boolean */
    this.checks = new Map();
    this.ctlSock = null;
    this.controlPort = 0;
    this.sessions = new Map(); // peer cid hex -> session state
    // test knobs
    this.pushToAll = true; // a change is pushed to every associated controller
    this.silent = false; // answer nothing (the device went away)
    this.rejectWrites = false; // every SET is refused
    this.writes = []; // every SET seen, `{ addr, value }`
    this.counters = { joins: 0, gets: 0, sets: 0, subscribes: 0, leaves: 0 };
  }

  get id() {
    return this.cid.toString('hex');
  }

  async listen({ controlPort = 0 } = {}) {
    this.ctlSock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.controlPort = await bind(this.ctlSock, controlPort, this.host);
    this.ctlSock.on('message', (msg, rinfo) => this.onControl(msg, rinfo));
    this.ctlSock.on('error', noop);
    return { controlPort: this.controlPort };
  }

  async stop() {
    try {
      this.ctlSock?.close();
    } catch {
      // closed already
    }
    this.ctlSock = null;
    this.sessions.clear();
  }

  get(addr) {
    return this.props.get(addr) ?? null;
  }

  /** Changes a property as the device itself would (a button, the battery draining) and pushes it. */
  setRaw(addr, value, { notify = true } = {}) {
    this.props.set(addr, Buffer.from(value));
    if (notify) this.push(addr);
  }

  /**
   * Pushes a changed property as an EVENT to every controller that has associated: a pack
   * reports its battery, lamps and settings to whoever has read it, subscribed or not. With
   * `pushToAll` false only subscribers hear it.
   */
  push(addr) {
    const value = this.props.get(addr);
    if (!value) return;
    for (const s of this.sessions.values()) {
      if (s.declared && (this.pushToAll || s.subscribed.has(addr))) this.sendDmp(s, [wire.dmpPdu(wire.DMP.EVENT, addr, value)]);
    }
  }

  // -- the wire ------------------------------------------------------------------------

  onControl(msg, rinfo) {
    if (this.silent) return;
    const root = wire.rootParse(msg);
    if (!root) return;
    const peerId = root.cid.toString('hex');
    for (const { vector, data } of wire.sdtPdus(root.sdt)) {
      switch (vector) {
        case wire.SDT_VEC.JOIN:
          this.onJoin(root.cid, data, rinfo);
          break;
        case wire.SDT_VEC.JOIN_ACCEPT:
          this.onJoinAccept(peerId, data);
          break;
        case wire.SDT_VEC.REL_WRAP:
        case wire.SDT_VEC.UNREL_WRAP:
          this.onWrapper(peerId, vector === wire.SDT_VEC.REL_WRAP, data);
          break;
        case ROOT_LEAVING: {
          // the member leaves our channel: our cid, our channel, its member number, our reliable seq, reason
          const s = this.sessions.get(peerId);
          if (!s) break;
          this.counters.leaves += 1;
          this.sessions.delete(peerId);
          this.emit('left', { peerId, channel: data.length >= 25 ? data.readUInt16BE(16) : null, member: data.length >= 25 ? data.readUInt16BE(18) : null });
          break;
        }
        default:
      }
    }
  }

  onJoin(peerCid, data, rinfo) {
    const join = wire.parseJoin(data);
    if (!join) return;
    // a JOIN for another component on this address is not this device's to answer
    if (!join.memberCid.equals(this.cid)) {
      this.emit('ignored-join', peerCid.toString('hex'));
      return;
    }
    this.counters.joins += 1;
    const devChan = 0x1000 | (randomBytes(1)[0] << 4);
    const s = {
      peerCid: Buffer.from(peerCid),
      peerChan: join.chan,
      peerRel: join.relSeq,
      address: rinfo.address,
      port: rinfo.port,
      devChan,
      memberId: 1,
      totalSeq: devChan + 1,
      relSeq: devChan,
      firstRel: null,
      firstSent: false,
      peerTotal: null,
      accepted: false,
      declared: false,
      associated: false,
      subscribed: new Set(),
    };
    this.sessions.set(peerCid.toString('hex'), s);
    this.send(s, wire.buildJoinAccept(this.cid, peerCid, join.chan, join.relSeq, devChan));
    // the device joins the controller back on its own channel
    this.send(s, wire.buildJoin(this.cid, peerCid, devChan, s.memberId));
    this.emit('join', s);
  }

  onJoinAccept(peerId, data) {
    const s = this.sessions.get(peerId);
    const accept = wire.parseJoinAccept(data);
    if (!s || !accept) return;
    s.accepted = true;
    // the device declares DMP too; the controller answers on the device's channel
    if (this.declares) this.sendReliable(s, [wire.clientBlock(1, wire.PROTO_SDT, s.peerChan, management(wire.MGMT.DECLARE))]);
  }

  onWrapper(peerId, reliable, data) {
    const s = this.sessions.get(peerId);
    const w = wire.parseWrapper(data);
    if (!s || !w) return;
    // 32-bit counters that only go up; anything older is from the past and dropped
    const newer = (a, b) => ((a - b) >>> 0) - 1 < 0x7fffffff;
    if (s.peerTotal !== null && !newer(w.total, s.peerTotal)) return;
    s.peerTotal = w.total;
    let proto = null;
    for (const block of w.blocks) {
      proto = block.proto ?? proto;
      if (proto === wire.PROTO_SDT) {
        const m = wire.parseMgmt(block.payload);
        if (m?.vec === wire.MGMT.DECLARE && m.proto === PLAIN) {
          s.declared = true;
          this.sendReliable(s, [wire.clientBlock(1, wire.PROTO_SDT, s.peerChan, management(wire.MGMT.ASSOCIATE))]);
        } else if (m?.vec === wire.MGMT.ASSOCIATE && m.proto === PLAIN) {
          s.associated = true;
        } else if (m?.vec === wire.MGMT.DISASSOCIATE) {
          s.declared = false;
        }
      } else if (proto === PLAIN && s.declared) {
        this.onDmp(s, block.payload);
      }
    }
    if (reliable) this.sendUnreliable(s, [wire.clientBlock(1, wire.PROTO_SDT, s.peerChan, wire.mgmtAck(w.rel))]);
  }

  onDmp(s, payload) {
    const replies = [];
    for (const { vector, addr, value } of wire.dmpProps(payload)) {
      const have = this.props.get(addr);
      if (vector === wire.DMP.GET) {
        this.counters.gets += 1;
        replies.push(have ? wire.dmpPdu(wire.DMP.GET_REPLY, addr, have) : wire.dmpPdu(wire.DMP.GET_FAIL, addr, Buffer.of(FAIL_NOT_A_PROPERTY)));
      } else if (vector === wire.DMP.SET) {
        this.counters.sets += 1;
        this.writes.push({ addr, value: Buffer.from(value) });
        const check = this.checks.get(addr);
        if (!have || this.rejectWrites || (check && !check(value))) {
          replies.push(wire.dmpPdu(wire.DMP.SET_FAIL, addr, Buffer.of(have ? FAIL_DATA_ERROR : FAIL_NOT_A_PROPERTY)));
          continue;
        }
        this.props.set(addr, Buffer.from(value));
        this.emit('set', { addr, value: Buffer.from(value) });
        if (this.echoSets) replies.push(wire.dmpPdu(wire.DMP.EVENT, addr, this.props.get(addr)));
        this.afterWrite?.(addr, value);
      } else if (vector === V.SUBSCRIBE) {
        this.counters.subscribes += 1;
        if (have) s.subscribed.add(addr);
        replies.push(have ? wire.dmpPdu(V.SUB_ACCEPT, addr) : wire.dmpPdu(V.SUB_REJECT, addr, Buffer.of(FAIL_NOT_A_PROPERTY)));
      } else if (vector === V.UNSUBSCRIBE) {
        s.subscribed.delete(addr);
      }
    }
    // each reply in its own wrapper, back to the controller that asked
    for (const pdu of replies) this.sendDmp(s, [pdu]);
  }

  send(s, pkt) {
    this.ctlSock?.send(pkt, s.port, s.address, noop);
  }

  sendReliable(s, blocks) {
    const total = s.totalSeq;
    s.totalSeq = (s.totalSeq + 1) >>> 0;
    s.relSeq = (s.relSeq + 1) >>> 0;
    s.firstRel ??= s.relSeq;
    const trailer = s.firstSent ? wire.TRAILER_PLAIN : wire.TRAILER_FIRST_RELIABLE;
    s.firstSent = true;
    this.send(s, wire.buildWrapper(this.cid, s.devChan, total, s.relSeq, s.firstRel, blocks, true, trailer));
  }

  sendUnreliable(s, blocks) {
    const total = s.totalSeq;
    s.totalSeq = (s.totalSeq + 1) >>> 0;
    this.send(s, wire.buildWrapper(this.cid, s.devChan, total, s.relSeq, s.relSeq, blocks, false));
  }

  sendDmp(s, pdus) {
    this.sendReliable(s, [wire.clientBlock(1, PLAIN, 0, Buffer.concat(pdus))]);
  }
}

/**
 * An AD610 access point: a plain device of its own, plus SLP for itself and for every portable
 * it proxies. A portable's record names the access point's address and the portable's own port.
 */
export class FakeGateway extends FakePlainDevice {
  constructor(options = {}) {
    super({ fctn: 'AD610', uacn: 'AD610', ...options });
    this.portables = new Map(); // cid hex -> FakePlainDevice
    this.slpSock = null;
    this.slpPort = 0;
    this.answerSlp = true;
  }

  async listen({ slpPort = 0, controlPort = 0 } = {}) {
    await super.listen({ controlPort });
    this.slpSock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.slpPort = await bind(this.slpSock, slpPort, this.host);
    this.slpSock.on('message', (msg, rinfo) => this.onSlp(msg, rinfo));
    this.slpSock.on('error', noop);
    return { slpPort: this.slpPort, controlPort: this.controlPort };
  }

  /** The records the advert carries: the access point first, then each portable. */
  records() {
    return [
      { cid: this.cid, fctn: this.fctn, uacn: this.uacn, ip: this.host, port: this.controlPort },
      ...[...this.portables.values()].map((p) => ({ cid: p.cid, fctn: p.fctn, uacn: p.uacn, ip: this.host, port: p.controlPort })),
    ];
  }

  advert() {
    return buildGatewayAdvert(this.records());
  }

  onSlp(msg, rinfo) {
    if (this.silent || !this.answerSlp || !isSrvRqst(msg)) return;
    // the real access point replies to the requester on 8427; a fake on an ephemeral port
    // replies to the socket that asked, which the driver listens on as well
    this.slpSock?.send(this.advert(), rinfo.port, rinfo.address, noop);
  }

  /** Puts a portable on this access point, listening if it is not yet. */
  async addPortable(device) {
    if (!device.ctlSock) await device.listen();
    this.portables.set(device.id, device);
    this.#count();
    return device;
  }

  async removePortable(id) {
    const device = this.portables.get(String(id).toLowerCase());
    if (!device) return;
    this.portables.delete(device.id);
    await device.stop();
    this.#count();
  }

  #count() {
    this.setRaw(ADXR_GATEWAY_COUNT_ADDR, Buffer.of(this.portables.size));
  }

  async stop() {
    for (const p of this.portables.values()) await p.stop();
    this.portables.clear();
    try {
      this.slpSock?.close();
    } catch {
      // closed already
    }
    this.slpSock = null;
    await super.stop();
  }
}
