import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { SLP_GROUP, slpDiscover } from '../driver/acn/slp.js';
import { PRODUCT, PRODUCT_ADTD, discoveredRacks, resolveHost } from '../adapter.js';

const rack = { ip: '192.0.2.10', port: 57383, fctn: 'ADTD', cidText: 'rack-a' };

for (const [model, product] of [
  ['ADTD', PRODUCT_ADTD],
  ['ADTQ', PRODUCT],
]) {
  test(`${model} keeps its reconnect address without duplicating the host discovery entry`, () => {
    const advert = { ...rack, fctn: model, uacn: `${model} G57` };
    const rows = discoveredRacks([advert, { ...advert }]);
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.equal(row.product, product);
    assert.equal(row.id, `net:${rack.ip}`);
    assert.deepEqual(row.transport, { kind: 'network', port: rack.port });
    assert.equal(row.config.host, rack.ip);
    assert.equal(resolveHost({ id: row.id, config: {} }), rack.ip);
  });
}

test('an address conflict hides only that address for the current poll', () => {
  const other = { ...rack, cidText: 'rack-b' };
  const moved = { ...other, ip: '192.0.2.11' };
  for (const conflict of [other, { ...rack, fctn: 'ADTQ' }, { ...rack, cidText: null }]) {
    const rows = discoveredRacks([rack, conflict, rack, moved]);
    assert.deepEqual(
      rows.map((row) => row.config.host),
      [moved.ip]
    );
  }
  assert.equal(discoveredRacks([rack, moved]).length, 2);
});

test('discovery excludes unrelated equipment and invalid addresses', () => {
  assert.deepEqual(
    discoveredRacks([
      { ...rack, fctn: 'AD610' },
      { ...rack, ip: 'invalid' },
    ]),
    []
  );
});

test('deferred discovery sends retain their own interface and release all sockets', async (t) => {
  const interfaces = ['192.0.2.1', '198.51.100.1'];
  const sockets = new Set();
  const requests = [];
  class DiscoverySocket extends EventEmitter {
    bind(_port, _address, ready) {
      sockets.add(this);
      queueMicrotask(ready);
    }
    setMulticastTTL() {}
    setMulticastInterface(ip) {
      this.address = ip;
    }
    addMembership() {}
    send(_data, _port, destination, sent) {
      // Node resolves the outgoing interface after send() returns.
      queueMicrotask(() => {
        requests.push({ socket: this, address: this.address, destination });
        sent();
      });
    }
    close() {
      sockets.delete(this);
    }
  }
  t.mock.method(dgram, 'createSocket', () => new DiscoverySocket());
  await slpDiscover({ localIp: interfaces, targets: [rack.ip], timeoutMs: 10 });
  const multicast = requests.filter((r) => r.destination === SLP_GROUP);
  assert.deepEqual(new Set(multicast.map((r) => r.address)), new Set(interfaces));
  assert.equal(new Set(multicast.map((r) => r.socket)).size, 2);
  const direct = requests.find((r) => r.destination === rack.ip);
  assert.ok(direct);
  assert.ok(multicast.every((r) => r.socket !== direct.socket));
  assert.equal(sockets.size, 0);
});
