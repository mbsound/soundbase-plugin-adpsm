// A session with a device that speaks standard DMP (ACN protocol 2) in the clear: an ADXR
// in-ear receiver reached through an AD610 access point. The rack session (`AcnSession`)
// speaks the transmitter's 0x102 variant, with a key and a stream position; this class keeps
// its SDT side (the channel, acks, NAK retransmit, keepalives, request matching) and replaces
// the DMP side.
//
// What is specific to a device behind an access point:
//
//   - every portable on an access point answers from the access point's address, so a
//     datagram from any other component there is not this session's
//   - a JOIN_ACCEPT or JOIN_REFUSE must name this controller and its channel
//   - wrappers are taken only after the reciprocal JOIN, and only on the device's channel
//   - the controller declares protocol 2 first; the device declares too, and wants its
//     declaration answered on its own channel or the push side stays half open
//   - the root-layer LEAVING names the device's channel and our member number in it. A fixed
//     example leave does not, and the access point then keeps the slot for minutes.

import { setTimeout as delay } from 'node:timers/promises';
import { AcnSession } from './session.js';
import * as wire from './pdu.js';
import { receiverLeave } from '../adtq/receiver-reports.js';

/** The protocol number of standard DMP in a client block. */
export const PLAIN_DMP = 2;
const management = (vector) => wire.pduEncode(vector, null, wire.u32(PLAIN_DMP), 1);

export class PlainSession extends AcnSession {
  constructor(options) {
    super({ unicastSlp: true, ...options });
    /** our member number on the device's channel, from its reciprocal JOIN */
    this.memberId = null;
    /** true once the advert went out: a JOIN may have followed even if every reply was lost */
    this.requested = false;
    /** the close in progress, so a second close waits on the first */
    this.closing = null;
  }

  async advertise() {
    await super.advertise();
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
      if (data.length < 18 || !data.subarray(0, 16).equals(this.cid) || data.readUInt16BE(16) !== this.ourChan) return;
      if (vector === v.JOIN_ACCEPT && this.sentAccept && wire.parseJoinAccept(data)?.recipChan !== this.devChan) return;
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
      if (proto === PLAIN_DMP) this.handleDmp(block.payload);
      if (proto !== wire.PROTO_SDT) continue;
      const message = wire.parseMgmt(block.payload);
      if (message?.vec === wire.MGMT.ACK) this.onOurAck(message.seq);
      if (message?.proto !== PLAIN_DMP) continue;
      if (message.vec === wire.MGMT.ASSOCIATE && this.joined) this.protoOk = true;
      if (message.vec === wire.MGMT.DECLARE && !this.recipAssocSent) {
        this.recipAssocSent = true;
        this.sendReliable([wire.clientBlock(1, wire.PROTO_SDT, this.devChan, management(wire.MGMT.ASSOCIATE))]);
      }
    }
  }

  /** One DMP PDU, in the clear, in a reliable wrapper. */
  sendDmp(payload) {
    this.sendReliable([wire.clientBlock(1, PLAIN_DMP, 0, payload)]);
  }

  teardown() {
    this.ready = false;
    return (this.closing ??= Promise.resolve().then(() => this.release()));
  }

  /**
   * Leaves the device's channel as a member should, then closes the sockets. With `sendLeave`
   * false the sockets close and nothing is said: for a session that was never this process's
   * to leave.
   */
  async release(sendLeave = true) {
    clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
    try {
      // A reciprocal JOIN gives us a real membership even if the association never completed.
      // Only that membership is left; a channel the device never opened has nothing to leave.
      const leave = sendLeave && this.sock && !this.closed && this.sentAccept ? receiverLeave(wire, this) : null;
      if (leave) {
        if (this.joined) {
          for (let n = 0; n < 2; n += 1) {
            this.sendReliable([wire.clientBlock(1, wire.PROTO_SDT, 0, management(wire.MGMT.DISASSOCIATE))]);
            this.sendReliable([wire.clientBlock(1, wire.PROTO_SDT, 0, wire.sdtLeaving())]);
            await delay(50);
          }
        }
        for (let n = 0; n < 2; n += 1) this.sock.send(leave, this.port, this.host, () => {});
        await delay(20);
      }
    } catch (err) {
      this.log('debug', `the leave could not be sent: ${err?.message ?? err}`);
    } finally {
      // the rack session's own leave (fixed example values) is not for this device
      this.joined = false;
      await super.teardown();
    }
  }
}
