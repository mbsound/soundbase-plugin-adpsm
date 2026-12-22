import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ReceiverBattery, isReceiver } from '../driver/adtq/receiver-battery.js';
import { PackMonitor } from '../driver/adtq/packs.js';
import { PACK } from '../driver/adtq/alerts.js';
import * as p from '../driver/acn/pdu.js';

let sequence = 0;
function fake({ mode = 'ready', cid = Buffer.alloc(16, ++sequence), occupied = false } = {}) {
  const seen = { leaves: [], checks: 0, writes: 0, joins: 0, closed: 0, occupied };
  const chan = 42,
    member = 7;
  const session = new ReceiverBattery(
    {
      deviceCid: cid,
      host: '127.0.0.1',
      port: 51000,
      localIp: '127.0.0.1',
      advertPulses: 0,
      joinDelayMs: 0,
      writeGateMs: 0,
      requestTimeoutMs: 80,
      connectTimeoutMs: 65,
      multicast: false,
    },
    () => {},
    async (_, target) => {
      seen.checks++;
      return seen.occupied
        ? [{ channel: chan, destination: { ip: target.ip, port: target.localPort } }]
        : [{ channel: 30 }];
    }
  );
  let seq = chan;
  function deliver(proto, payload) {
    ++seq;
    queueMicrotask(() =>
      session.onDatagram(
        p.buildWrapper(cid, chan, seq, seq, 1, [p.clientBlock(1, proto, session.ourChan, payload)])
      )
    );
  }
  session.bind = async () =>
    Object.assign(new EventEmitter(), {
      close() {
        seen.closed++;
      },
      address() {
        return { port: 53000 };
      },
      send(packet) {
        const root = p.rootParse(packet);
        for (const { vector, data } of p.sdtPdus(root.sdt)) {
          if (vector === p.SDT_VEC.JOIN) {
            seen.joins++;
            if (mode === 'silent') continue;
            if (mode !== 'partial')
              queueMicrotask(() =>
                session.onDatagram(p.buildJoinAccept(cid, root.cid, session.ourChan, 1, chan))
              );
            queueMicrotask(() => session.onDatagram(p.buildJoin(cid, root.cid, chan, member)));
          } else if (vector === 8 && data.length === 25) {
            seen.leaves.push([data.readUInt16BE(16), data.readUInt16BE(18)]);
          } else if (vector === p.SDT_VEC.REL_WRAP) {
            for (const block of p.parseWrapper(data).blocks) {
              if (block.proto === p.PROTO_SDT) {
                const msg = p.parseMgmt(block.payload);
                if (msg?.vec === p.MGMT.DECLARE && msg.proto === 2 && mode === 'ready')
                  deliver(p.PROTO_SDT, p.pduEncode(p.MGMT.ASSOCIATE, null, p.u32(2), 1));
              } else if (block.proto === 2) {
                for (const item of p.dmpProps(block.payload)) {
                  if (item.vector !== p.DMP.GET) seen.writes++;
                  else
                    deliver(
                      2,
                      p.dmpPdu(
                        p.DMP.GET_REPLY,
                        item.addr,
                        Buffer.of(item.addr === PACK.BATTERY_BARS ? 5 : 93)
                      )
                    );
                }
              }
            }
          }
        }
      },
    });
  return { seen, session, cid };
}

test('recognize the advertised model, never the editable name', () => {
  assert.equal(isReceiver({ fctn: 'Shure ADXR-A' }), true);
  assert.equal(isReceiver({ fctn: 'ADXR' }), true);
  assert.equal(isReceiver({ fctn: 'ADXROTHER', uacn: 'ADXR' }), false);
  assert.equal(isReceiver({ fctn: 'ADTD' }), false);
});
test('read only battery fields, close once, verify both release reports', async () => {
  const { session: s, seen } = fake();
  await s.open();
  const r = await s.get(PACK.BATTERY_CHARGE);
  assert.equal(r.value[0], 93);
  assert.throws(() => s.sendDmp(p.dmpPdu(p.DMP.SET, PACK.BATTERY_CHARGE, Buffer.of(1))));
  assert.throws(() => s.sendDmp(p.dmpPdu(p.DMP.GET, 0x12345678)));
  await Promise.all([s.close(), s.close()]);
  assert.equal(seen.writes, 0);
  assert.deepEqual(seen.leaves, [
    [42, 7],
    [42, 7],
  ]);
  assert.equal(seen.closed, 2);
  assert.equal(seen.checks, 2);
});
for (const mode of ['silent', 'partial', 'timeout'])
  test(mode + ' open only releases verified membership and blocks leftover retries', async () => {
    const { session, seen, cid } = fake({ mode, occupied: true });
    await assert.rejects(session.open(), /Could not associate/);
    assert.equal(seen.closed, 2);
    assert.deepEqual(
      seen.leaves,
      mode === 'silent'
        ? []
        : [
            [42, 7],
            [42, 7],
          ]
    );
    const blocked = fake({ cid, occupied: true });
    await assert.rejects(blocked.session.open(), /unconfirmed/);
    assert.equal(blocked.seen.joins, 0);
    const next = fake({ cid });
    await next.session.open();
    assert.equal(next.seen.checks, 2);
    await next.session.close();
  });
test('one owner for a receiver and no release for another member', async () => {
  const { session, cid } = fake();
  await session.open();
  const second = fake({ cid });
  await assert.rejects(second.session.open(), /busy/);
  await second.session.close();
  assert.equal(second.seen.leaves.length, 0);
  assert.equal(session.ready, true);
  await session.close();
});
test('dropping an entry while resolving its route does not start a session', async () => {
  let go;
  const link = { cid: '01'.repeat(16) };
  const monitor = new PackMonitor({
    find: () =>
      new Promise((r) => {
        go = r;
      }),
  });
  const pending = monitor.sync([link]);
  await monitor.sync([]);
  go({ cid: Buffer.from(link.cid, 'hex'), fctn: 'ADXR' });
  await pending;
  assert.equal(monitor.packs.size, 0);
  await monitor.close();
});
