import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { bindRackRecovery, createMonitoringAdapter, discoveredRacks, productFor } from '../adapter.js';

// The shell keeps its registry private. Resolve it relative to the installed entry point.
const shell = import.meta.resolve('@soundbase/plugin-shell');
const { DeviceRegistry } = await import(new URL('./deviceRegistry.js', shell));
const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url)));
const ip = '192.0.2.10';
const localIp = '192.0.2.20';
const id = 'net:' + ip;

async function rig(t, fctn = 'ADTD') {
  const state = { now: 10, available: true, other: true, ads: [], events: [], adapters: [] };
  const reply = { ip, fctn, cidText: 'rack-one', uacn: fctn + ' G57', port: 57383, lastSeen: 8 };
  state.advertise = (extra = {}) => (state.ads = [{ ...reply, lastSeen: ++state.now, ...extra }]);
  const events = {
    emit(type, value) {
      state.events.push({ type, value });
    },
  };
  const plugin = {
    log() {},
    async discoverDevices() {
      return discoveredRacks(state.ads);
    },
    createMonitoringAdapter(device) {
      const rack = createMonitoringAdapter(device);
      rack.log = () => {};
      rack.openRack = async () => {
        rack.identity = rack.recoveryLookup?.(ip) ?? reply;
        rack.unit = { session: { localIp }, async close() {} };
        rack.onState('connection', { connected: true });
        if (state.gate) await state.gate;
        if (state.fail) throw new Error('offline');
        rack.ready = true;
        return { channelCount: rack.channels };
      };
      state.adapters.push(rack);
      return rack;
    },
  };
  const registry = new DeviceRegistry({ manifest, plugin, events, log() {} });
  bindRackRecovery(
    { registry, events, plugin },
    {
      now: () => state.now,
      sightings: () => state.ads,
      browse: () => state.browser,
      interfaces: () => ({
        wired: state.available ? [{ address: localIp }] : [],
        other: state.other ? [{ address: '198.51.100.1' }] : [],
      }),
    }
  );
  t.after(() => registry.shutdown());
  state.registry = registry;
  state.emit = events.emit;
  state.step = async () => {
    await registry.pollDiscovery();
    await tick();
  };
  state.fallback = async () => {
    state.now += 2500;
    await state.step();
  };
  await registry.add({ id, product: productFor(fctn), config: { host: ip } });
  state.entry = registry.require(id);
  await registry.ensureOpen(state.entry);
  await state.step();
  state.events.length = 0;
  return state;
}

for (const model of ['ADTD', 'ADTQ']) {
  test(model + ' withdraws the live copy on interface loss and recovers the existing row once', async (t) => {
    const s = await rig(t, model);
    s.available = false;
    await s.step();
    const old = s.adapters[0];
    assert.equal(old.closed, true);
    assert.deepEqual(s.registry.list(), []);
    assert.equal(s.events.at(-1).type, 'device-removed');
    assert.equal(s.events.at(-2).value.status.status, 'disconnected');
    assert.equal(s.events.at(-3).value.patches[0].value.connected, false);
    const count = s.events.length;
    old.onState('connection', { connected: true });
    old.onFatal(new Error('late timeout'));
    assert.equal(s.events.length, count);
    s.available = true;
    s.advertise();
    await s.step();
    assert.equal(s.events.at(-2).value.patches[0].key, 'sessionHealth');
    assert.equal(s.events.at(-1).type, 'device-removed');
    await s.fallback();
    assert.equal(s.registry.require(id), s.entry);
    assert.equal(s.registry.list().length, 1);
    assert.equal(s.registry.list()[0].status.status, 'ok');
    assert.equal(s.adapters.length, 2);
    assert.equal(
      s.events.filter((e) => e.type === 'device-added' && e.value.device.status.status === 'ok').length,
      1
    );
    assert.equal(s.events[count].type, 'device-added');
    assert.equal(s.events[count + 4].value.patches[0].value.connected, true);
  });
}

test('late status and meter events cannot restore a rack before a new open attempt', async (t) => {
  const s = await rig(t);
  s.adapters[0].fatal(new Error('timeout'));
  const count = s.events.length;
  const stale = { deviceId: id, patches: [{ key: 'meters', value: { timestamp: 1 } }] };
  s.emit('device-state', stale);
  s.emit('device-status', { deviceId: id, status: { status: 'ok' } });
  assert.equal(s.events.length, count);
  assert.deepEqual(s.registry.list(), []);
  s.advertise();
  await s.step();
  await s.fallback();
  assert.equal(s.registry.list()[0].status.status, 'ok');
  assert.equal(
    s.events.some((event) => event.value === stale),
    false
  );
});

test('rediscovery and late online events cannot turn a rack green during its handshake', async (t) => {
  const s = await rig(t);
  s.adapters[0].fatal(new Error('timeout'));
  let finishOpen;
  s.gate = new Promise((resolve) => {
    finishOpen = resolve;
  });
  s.advertise();
  await s.step();
  await s.fallback();
  assert.equal(s.adapters.length, 2);
  const count = s.events.length;
  try {
    s.emit('device-status', { deviceId: id, status: { status: 'ok' } });
    s.emit('device-added', { device: { id, status: { status: 'ok' } } });
    assert.equal(s.events.length, count);
    assert.equal(s.registry.list().length, 0);
  } finally {
    finishOpen();
    await tick();
  }
  assert.equal(s.registry.list()[0].status.status, 'ok');
  const restored = s.events.slice(count).filter((e) => e.type === 'device-added');
  assert.equal(restored.length, 1);
  assert.equal(restored[0].value.device.status.status, 'ok');
});

test('each verified rack return starts a distinct recording cycle', async (t) => {
  const s = await rig(t);
  for (let attempt = 0; attempt < 2; attempt++) {
    await s.step(); // observe the working route of the current adapter
    s.available = false;
    await s.step();
    s.available = true;
    s.advertise();
    await s.step();
    await s.fallback();
    const health = s.events
      .flatMap((e) => e.value.patches ?? [])
      .filter((p) => p.key === 'sessionHealth')
      .map((p) => p.value.status);
    assert.deepEqual(health, ['degraded', 'disconnected', 'healthy']);
    assert.equal(s.registry.list()[0].status.status, 'ok');
    s.events.length = 0;
  }
});

test('old, wrong-model, wrong-ID, wrong-address or conflicting adverts cannot restart a saved rack', async (t) => {
  const s = await rig(t);
  s.adapters[0].fatal(new Error('transport lost'));
  for (const extra of [{ lastSeen: 1 }, { fctn: 'ADTQ' }, { cidText: 'rack-two' }, { ip: '192.0.2.99' }]) {
    s.advertise(extra);
    await s.step();
  }
  s.advertise();
  s.ads.push({ ...s.ads[0], cidText: 'rack-two' });
  await s.step();
  assert.equal(s.adapters.length, 1);
  assert.ok(!s.registry.list().some((row) => row.id === id));
  s.advertise();
  await s.step();
  await s.fallback();
  assert.equal(s.adapters.length, 2);
});

test('a failed open is closed, backs off and cannot relight the row', async (t) => {
  const s = await rig(t);
  s.adapters[0].fatal(new Error('timeout'));
  s.fail = true;
  s.advertise();
  await s.step();
  await s.fallback();
  assert.equal(s.adapters[1].closed, true);
  assert.equal(s.events.at(-1).type, 'device-removed');
  await s.step();
  assert.equal(s.adapters.length, 2);
  s.now += 1000;
  s.fail = false;
  await s.step();
  assert.equal(s.adapters.length, 3);
  assert.equal(s.events.at(-1).value.status.status, 'ok');
});

test('a host re-add and multiple discovery passes share one open, removal ends the retry', async (t) => {
  const s = await rig(t);
  s.adapters[0].fatal(new Error('timeout'));
  let finishOpen;
  s.gate = new Promise((resolve) => {
    finishOpen = resolve;
  });
  s.advertise();
  await s.step();
  await s.registry.add({ id, product: productFor('ADTD'), config: { host: ip } });
  await s.step();
  assert.equal(s.adapters.length, 2);
  await s.registry.remove(id);
  finishOpen();
  await tick();
  assert.equal(s.adapters[1].closed, true);
  assert.equal(s.registry.devices.has(id), false);
  assert.equal(s.events.at(-1).type, 'device-removed');
});

test('the loss of a different interface leaves the active rack alone', async (t) => {
  const s = await rig(t);
  s.other = false;
  s.advertise();
  await s.step();
  assert.equal(s.adapters.length, 1);
  assert.equal(s.registry.list()[0].status.status, 'ok');
});

test('a returning interface skipped by Windows gets a fresh browse and a directed rack check', async (t) => {
  const s = await rig(t);
  const configured = '192.0.2.2';
  s.browser = {
    running: true,
    multicast: true,
    ticking: false,
    targets: [configured],
    set: { ifaces: [{ localIp: '198.51.100.1' }] },
    resets: 0,
    closeSockets() {
      this.resets++;
    },
    setTargets(next) {
      this.targets = [...next];
    },
  };
  s.available = false;
  await s.step();
  assert.deepEqual(s.browser.targets, [configured]);
  s.available = true;
  await s.step();
  await s.step();
  assert.equal(s.browser.resets, 1);
  assert.deepEqual(s.browser.targets, [configured, ip]);
  assert.equal(s.adapters.length, 1);
  for (const [elapsed, resets] of [
    [2999, 1],
    [1, 2],
    [5999, 2],
    [1, 3],
    [12000, 4],
    [15000, 5],
  ]) {
    s.now += elapsed;
    await s.step();
    assert.equal(s.browser.resets, resets);
  }
  s.browser.set.ifaces.push({ localIp });
  s.now += 20000;
  await s.step();
  assert.equal(s.browser.resets, 5);
  s.advertise();
  await s.step();
  await s.fallback();
  assert.equal(s.adapters.length, 2);
  assert.equal(s.events.at(-1).value.status.status, 'ok');
});
