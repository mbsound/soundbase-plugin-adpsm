// ADXR battery monitoring through the AD610, on the receiver's standard DMP service. No
// transmitter or receiver writes: this session reads three battery fields and nothing else.
import { PlainSession } from '../acn/plain-session.js';
import * as wire from '../acn/pdu.js';
import { endpoint, readSessions, stillListed } from './receiver-reports.js';
import { receiverRegistry } from './receiver-registry.js';
import { PACK } from './alerts.js';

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

export class ReceiverBattery extends PlainSession {
  constructor(options, log = () => {}, read = readSessions) {
    super({ connectTimeoutMs: 1600, requestTimeoutMs: 900, ...options });
    this.receiver = this.deviceCid.toString('hex');
    this.report = read;
    this.notice = log;
  }

  async open() {
    const key = this.receiver;
    if (this.closed || this.closing || owners.has(key) || receiverRegistry.held(key))
      throw new Error('Receiver battery session busy');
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

  sendDmp(payload) {
    const fields = wire.dmpProps(payload);
    const item = fields[0];
    if (fields.length !== 1 || item.vector !== wire.DMP.GET || item.value?.length !== 0 || !batteryFields.has(item.addr))
      throw new Error('Only battery reads are supported');
    super.sendDmp(payload);
  }

  /** The leave, then the release check against the receiver's own session report, then the owner slot. */
  async release() {
    const key = this.receiver;
    const owned = owners.get(key) === this;
    let target = null;
    try {
      if (owned && this.sock && !this.closed && (this.devChan || (!this.refused && this.requested))) {
        target = endpoint(this);
        pending.set(key, target);
      }
    } catch {
      this.notice('warn', 'Battery channel release could not be sent.');
    }
    try {
      await super.release(Boolean(target));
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
