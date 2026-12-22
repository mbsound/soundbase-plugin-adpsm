// Read the receiver connection report before releasing a temporary battery session.
// Only inspect the endpoint of a connection this battery reader created.
import { createSocket } from 'node:dgram';
import { randomBytes } from 'node:crypto';

// SDT LEAVING is a root-layer message, separate from the wrapped LEAVE.
// The rack driver uses fixed example values for the last nine bytes. For an
// ADXR they must describe the receiver's channel and our membership in it.
const leaving = 8;
const leaveReason = 6; // Preserve the rack driver's reason code.

export function receiverLeave(pdu, { cid, deviceCid, devChan, memberId, devRel }) {
  if (!devChan || !memberId || !Number.isInteger(devRel)) return null;
  const payload = Buffer.concat([
    deviceCid,
    pdu.u16(devChan),
    pdu.u16(memberId),
    pdu.u32(devRel),
    Buffer.of(leaveReason),
  ]);
  return pdu.rootWrap(cid, pdu.pduEncode(leaving, null, payload, 1));
}

// E1.17 SDT GET_SESSIONS and SESSIONS. The rack driver's names for these
// vectors refer to different operations on the standard receiver protocol.
const getSessions = 16;
const sessions = 17;

// Each datagram can contain several owner and reciprocal member records.
// A malformed block invalidates the report. Never treat it as an empty list.
export function sessionRecords(data) {
  const records = [];
  let i = 0;
  const next = (size) => {
    const start = i;
    i += size;
    if (i > data.length) throw new Error('Truncated SDT session record');
    return start;
  };
  const word = () => data.readUInt16BE(next(2));
  const address = () => {
    const kind = data[next(1)];
    if (!kind) return null;
    if (kind !== 1) throw new Error('Unsupported SDT address');
    const port = word();
    const start = next(4);
    return { port, ip: data.subarray(start, start + 4).join('.') };
  };
  while (i < data.length) {
    const member = word();
    const start = member ? next(16) : null;
    const controller = member ? data.subarray(start, start + 16).toString('hex') : null;
    const channel = word();
    const destination = address();
    address(); // source
    const reciprocal = member ? word() : null;
    const count = word();
    let dmp = false;
    for (let j = 0; j < count; ++j) {
      if (data.readUInt32BE(next(4)) === 2) dmp = true;
    }
    records.push({ controller, channel, destination, reciprocal, dmp });
  }
  return records;
}

// This request has no JOIN, SLP announcement or DMP command. A separate
// short-lived socket keeps diagnostic replies out of the meter stream.
export function readSessions(pdu, target) {
  return new Promise((resolve) => {
    const packet = pdu.rootWrap(randomBytes(16), pdu.pduEncode(getSessions, null, target.deviceCid, 1));
    const socket = createSocket('udp4');
    const records = [];
    let quiet,
      done = false;
    const deadline = setTimeout(() => finish(null), 250);
    function finish(value) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearTimeout(quiet);
      socket.close();
      resolve(value);
    }
    socket.on('error', () => finish(null));
    socket.on('message', (packet, peer) => {
      if (done || peer.address !== target.host || peer.port !== target.port) return;
      try {
        const root = pdu.rootParse(packet);
        if (!root?.cid.equals(target.deviceCid)) return;
        let offset = 0;
        while (offset < root.sdt.length) {
          const frame = pdu.pduDecode(root.sdt, offset);
          if (!frame || frame.dataStart >= frame.end) return finish(null);
          const vector = root.sdt[frame.dataStart];
          const data = root.sdt.subarray(frame.dataStart + 1, frame.end);
          offset = frame.end;
          if (vector !== sessions) continue;
          const block = sessionRecords(data);
          if (!block.length || records.length + block.length > 1024) return finish(null);
          records.push(...block);
          clearTimeout(quiet);
          quiet = setTimeout(() => finish(records), 45);
        }
      } catch {
        finish(null);
      }
    });
    socket.send(packet, target.port, target.host, (error) => {
      if (error) finish(null);
    });
  });
}

export function endpoint(session) {
  return {
    host: session.host,
    port: session.port,
    deviceCid: session.deviceCid,
    ip: session.localIp,
    localPort: session.sock.address().port,
    channel: session.devChan,
    controller: session.cid.toString('hex'),
    ourChan: session.ourChan,
  };
}

function matchesOwner(row, target) {
  return (
    !row.controller &&
    (target.channel == null || row.channel === target.channel) &&
    row.destination?.ip === target.ip &&
    row.destination.port === target.localPort
  );
}

export function stillListed(rows, target) {
  return rows.some(
    (row) =>
      matchesOwner(row, target) || (row.controller === target.controller && row.channel === target.ourChan)
  );
}
