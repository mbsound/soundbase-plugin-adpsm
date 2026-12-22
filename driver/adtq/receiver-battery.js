// ADXR battery monitoring through the AD610. Use the receiver's standard
// DMP service, as in ShowLink Tools. No transmitter or receiver writes.
import { setTimeout as delay } from 'node:timers/promises';
import { AcnSession } from '../acn/session.js';
import * as wire from '../acn/pdu.js';
import { endpoint, readSessions, receiverLeave, stillListed } from './receiver-reports.js';
import { PACK } from './alerts.js';

const standardDmp = 2;
const management = (vector) => wire.pduEncode(vector, null, wire.u32(standardDmp), 1);
const batteryFields = new Set([PACK.BATTERY_BARS, PACK.BATTERY_CHARGE, PACK.BATTERY_TYPE]);
const owners = new Map();
const pending = new Map();

export function isReceiver(route) {
  return /^(?:shure\s+)?ADXR(?=$|[\s_-])/i.test(route.fctn?.trim() ?? '');
}

// A socket closing on this computer does not prove its return channel
// disappeared from the receiver. Never release someone else's channel.
async function absent(target, read) {
  for (let n = 0; n < 2; n++) {
    const rows = await read(wire, target);
    if (!rows?.length || stillListed(rows, target)) return false;
  }
  return true;
}

export class ReceiverBattery extends AcnSession {
  constructor(options, log = () => {}, read = readSessions) {
    super({ unicastSlp: true, connectTimeoutMs: 1600, requestTimeoutMs: 900, ...options });
    this.receiver = this.deviceCid.toString('hex');
    this.report = read;
    this.notice = log;
  }

  async open() {
    const key = this.receiver;
    if (this.closed || this.closing || owners.has(key)) throw new Error('Receiver battery session busy');
    owners.set(key, this);
    try {
      const last = pending.get(key);
      if (last) {
        const target = { ...last, host: this.host, port: this.port };
        if (!(await absent(target, this.report)))
          throw new Error('Previous battery channel still unconfirmed. Waiting before retry.');
        pending.delete(key);
      }
      if (this.closed || this.closing) throw new Error('Battery monitoring stopped');
      await super.open();
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async bind(port) {
    const socket = await super.bind(port);
    if (!this.closed && !this.closing) return socket;
    socket.close();
    throw new Error('Battery monitoring stopped during bind');
  }

  async advertise() {
    await super.advertise();
    // The next step in open() sends JOIN. Even if every reply is lost,
    // remember the local endpoint until its absence can be verified.
    this.requested = !this.closed && !this.closing;
  }

  onDatagram(packet) {
    if (!this.closing && wire.rootParse(packet)?.cid.equals(this.deviceCid)) super.onDatagram(packet);
  }

  dispatch(vector, data) {
    const v = wire.SDT_VEC;
    if (vector === v.JOIN) {
      const join = wire.parseJoin(data);
      if (!join?.memberCid.equals(this.cid) || !join.mid || !join.chan) return;
      if (this.devChan && this.devChan !== join.chan) return;
      this.memberId = join.mid;
    }
    if (vector === v.JOIN_ACCEPT || vector === v.JOIN_REFUSE) {
      if (
        data.length < 18 ||
        !data.subarray(0, 16).equals(this.cid) ||
        data.readUInt16BE(16) !== this.ourChan
      )
        return;
      if (
        vector === v.JOIN_ACCEPT &&
        this.sentAccept &&
        wire.parseJoinAccept(data)?.recipChan !== this.devChan
      )
        return;
    }
    if (vector === v.REL_WRAP || vector === v.UNREL_WRAP) {
      if (!this.sentAccept || data.length < 2 || data.readUInt16BE(0) !== this.devChan) return;
    }
    super.dispatch(vector, data);
  }

  completeJoin() {
    this.joined = true;
    this.ackDevice();
    this.lastKeepalive = Date.now();
    this.sendReliable([wire.clientBlock(1, wire.PROTO_SDT, 0, management(wire.MGMT.DECLARE))]);
  }

  scanAssoc(blocks) {
    let proto;
    for (const block of blocks) {
      proto = block.proto ?? proto;
      if (proto === standardDmp) this.handleDmp(block.payload);
      if (proto !== wire.PROTO_SDT) continue;
      const message = wire.parseMgmt(block.payload);
      if (message?.vec === wire.MGMT.ACK) this.onOurAck(message.seq);
      if (message?.proto !== standardDmp) continue;
      if (message.vec === wire.MGMT.ASSOCIATE && this.joined) this.protoOk = true;
      if (message.vec === wire.MGMT.DECLARE && !this.recipAssocSent) {
        this.recipAssocSent = true;
        this.sendReliable([
          wire.clientBlock(1, wire.PROTO_SDT, this.devChan, management(wire.MGMT.ASSOCIATE)),
        ]);
      }
    }
  }

  sendDmp(payload) {
    const fields = wire.dmpProps(payload);
    const item = fields[0];
    if (
      fields.length !== 1 ||
      item.vector !== wire.DMP.GET ||
      item.value?.length !== 0 ||
      !batteryFields.has(item.addr)
    )
      throw new Error('Only battery reads are supported');
    this.sendReliable([wire.clientBlock(1, standardDmp, 0, payload)]);
  }

  teardown() {
    this.ready = false;
    return (this.closing ??= Promise.resolve().then(() => this.releaseBattery()));
  }

  async releaseBattery() {
    const key = this.receiver;
    const owned = owners.get(key) === this;
    clearInterval(this.keepaliveTimer);
    let target;
    try {
      if (!owned || !this.sock || this.closed || (!this.devChan && (this.refused || !this.requested))) return;
      target = endpoint(this);
      pending.set(key, target);
      // A reciprocal JOIN gives us a real membership even if association
      // never completes. Use only that membership for the root LEAVING.
      const leave = this.sentAccept && receiverLeave(wire, this);
      if (!leave) return;
      if (this.joined) {
        for (let n = 0; n < 2; n++) {
          this.sendReliable([wire.clientBlock(1, wire.PROTO_SDT, 0, management(wire.MGMT.DISASSOCIATE))]);
          this.sendReliable([wire.clientBlock(1, wire.PROTO_SDT, 0, wire.sdtLeaving())]);
          await delay(50);
        }
      }
      for (let n = 0; n < 2; n++) this.sock.send(leave, this.port, this.host, () => {});
      await delay(20);
    } catch {
      this.notice('warn', 'Battery channel release could not be sent.');
    } finally {
      // Suppress the base driver's rack-specific leave, even on errors.
      this.joined = false;
      try {
        await super.teardown();
        if (target) {
          if (await absent(target, this.report)) {
            pending.delete(key);
            this.notice('debug', 'ADXR battery channel released. Verified twice.');
          } else {
            this.notice('warn', 'ADXR battery channel release unconfirmed. Direct retries paused.');
          }
        }
      } finally {
        if (owned) owners.delete(key);
      }
    }
  }
}
