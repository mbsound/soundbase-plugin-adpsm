// The AD8C antenna combiner: how it is recognised, the driver against the fake, and the adapter.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FakeAdtq } from '../driver/fake/fake-adtq.js';
import { Ad8cDevice } from '../driver/ad8c/device.js';
import { AD8C_DEVICE_CLASSES, PORT_MODE_IDS, UNIT_PROPS, isAd8c, portAddr } from '../driver/ad8c/properties.js';
import { COMBINER_KEY, COMBINER_UNIT_KEY, combinerAlerts, combinerProperties } from '../driver/ad8c/monitor.js';
import { buildDeviceAdvert, parseSlpReply } from '../driver/acn/slp.js';
import {
  NETWORK_KEY, PRODUCT, PRODUCT_AD8C, SIM_AD8C_ID, channelsOfProduct, createMonitoringAdapter, discoveredDevice, discoveredRacks,
  getCombinerSimulator, productFor, shutdownDiscovery,
} from '../adapter.js';

const FAST = { advertGapMs: 5, joinDelayMs: 50, writeGateMs: 50, connectTimeoutMs: 5000, requestTimeoutMs: 150 };
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (fn, ms, what) => {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
    await settle(40);
  }
};

async function connect(t) {
  const fake = new FakeAdtq({ fctn: 'AD8C', uacn: 'AD8C' });
  await fake.listen();
  t.after(() => fake.stop());
  const device = new Ad8cDevice({ host: '127.0.0.1', slpPort: fake.slpPort, multicast: false, unicastSlp: true, session: FAST });
  t.after(() => device.close());
  await device.connect();
  return { fake, device };
}

test('an AD8C is recognised by the device class it declares, or by its model name', () => {
  const [dcid] = AD8C_DEVICE_CLASSES;
  const advert = parseSlpReply(buildDeviceAdvert({ cid: Buffer.alloc(16, 3), fctn: 'SOMETHING', uacn: 'x', ip: '192.0.2.30', port: 57383, dcid }));
  assert.equal(advert.dcid, dcid);
  assert.equal(advert.extVersion, 1);
  assert.equal(isAd8c(advert), true, 'by device class, whatever the model field says');
  assert.equal(isAd8c({ fctn: 'ad8c' }), true);
  assert.equal(isAd8c({ fctn: 'ADTQ', dcid: '05B2AB78-FD5A-11E3-B473-0015C5F3F612' }), false);
  assert.equal(productFor(advert), PRODUCT_AD8C);
  assert.equal(productFor('AD8C'), PRODUCT_AD8C);
  assert.equal(productFor('ADTQ'), PRODUCT);
  assert.equal(channelsOfProduct(PRODUCT_AD8C), 1);
  const row = discoveredDevice({ ip: '192.0.2.30', port: 57383, fctn: 'AD8C', uacn: 'AD8C', cidText: 'x' });
  assert.deepEqual([row.product, row.name, row.config.host], [PRODUCT_AD8C, 'AD8C (192.0.2.30)', '192.0.2.30']);
  // a combiner and a transmitter on one segment are both offered
  const rows = discoveredRacks([
    { ip: '192.0.2.30', port: 57383, fctn: 'AD8C', uacn: 'AD8C', cidText: 'a' },
    { ip: '192.0.2.31', port: 57383, fctn: 'ADTQ', uacn: 'ADTQ G57', cidText: 'b' },
    { ip: '192.0.2.32', port: 57383, fctn: 'AD4Q', uacn: 'AD4Q A', cidText: 'c' },
  ]);
  assert.deepEqual(rows.map((r) => r.product), [PRODUCT_AD8C, PRODUCT]);
});

test('the manifest carries the AD8C as a one-card product whose controls all exist', () => {
  const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
  const product = manifest.products.find((p) => p.deviceTypeId === PRODUCT_AD8C);
  assert.deepEqual(product.traits, { isRackDevice: true, channelCount: 1 });
  const ids = new Set(combinerProperties().map((p) => p.id));
  const controls = [];
  const walk = (nodes) => nodes.forEach((n) => (n.type === 'control' ? controls.push(n.propertyId) : n.children && walk(n.children)));
  walk(product.layout.device);
  walk(product.layout.channel);
  for (const id of controls) assert.ok(ids.has(id), `control ${id} has a property`);
  for (const id of ['combinerMode', ...PORT_MODE_IDS]) assert.ok(controls.includes(id), `${id} has a control`);
  // the card: the mode and three outputs as cells, then an indicator per input, faults in the footer
  // the card: no meters (a strip of eight leaves no room on a card); eight input lamps as the
  // cells, then one footer row of the mode, the outputs that mode uses, and one fault lamp
  assert.equal(product.layout.channel.some((n) => n.type === 'meter'), false);
  const cells = product.layout.channel.filter((n) => !n.region);
  assert.deepEqual(cells.map((n) => [n.type, n.bind.slice(COMBINER_KEY.length + 1), n.label, n.tone]), [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ['indicator', `in${n}`, `In ${n}`, 'success']));
  const footer = product.layout.channel.filter((n) => n.region === 'footer');
  assert.deepEqual(footer.map((n) => [n.bind.slice(COMBINER_KEY.length + 1), n.label, n.visibleWhen?.equals]), [
    ['rowMode', undefined, undefined], ['outA', 'A', '4 to 1'], ['outB', 'B', '4 to 1'], ['outAB', 'A+B', '8 to 1'], ['alarm', 'Fault', undefined],
  ]);
  assert.ok(manifest.stateKeys.some((k) => k.key === COMBINER_KEY && k.scope === 'channel'));
});

test('the whole unit reads back decoded: mode, outputs, eight ports, unit settings', async (t) => {
  const { fake, device } = await connect(t);
  const all = await device.readCombiner();
  assert.equal(all.unanswered, 0);
  assert.equal(all.asked, UNIT_PROPS.length + 8 * 3);
  assert.deepEqual(all.unit, {
    model: 'AD8C', serial: 'VT000000001', name: 'AD8C', identify: false, powerLock: false, temperature: 34, fanMode: 'Automatic',
    serviceFans: false, overTemperature: false, systemFault: 0, uptime: '0:07:08', bandLower: 470000, bandUpper: 608000, mode: '4 to 1',
    outA: true, outB: false, outAB: false, levelA: '4 to 1', levelB: 'Open', levelAB: 'Not applicable',
    brightness: 'Auto', orientation: 'Normal', displaySleep: 'Off', panelLock: false, externalDc: 0,
  });
  assert.deepEqual(all.ports[1], { mode: 'Auto', connected: true, cascade: '4 to 1' });
  assert.deepEqual(all.ports[8], { mode: 'Auto', connected: false, cascade: '4 to 1' });
  // model, serial and the band limits are read once
  const before = fake.counters.gets;
  await device.readCombiner();
  assert.equal(fake.counters.gets - before, UNIT_PROPS.length + 8 * 3 - 4);
  const { network } = await device.readControlNetwork();
  assert.equal(network.controlAddress, '127.0.0.1');
  assert.equal(Object.keys(network).some((k) => k.startsWith('dante')), false, 'only the control port is read');
});

test('writes are confirmed by read-back; read-only and bad values are refused', async (t) => {
  const { fake, device } = await connect(t);
  assert.deepEqual(await device.setUnitProperty('combinerMode', '8 to 1'), { ok: true, value: '8 to 1', key: 'mode' });
  assert.deepEqual([...fake.props.get(0x01070055)], [1]);
  assert.deepEqual(await device.setPortMode(7, 'Override'), { ok: true, value: 'Override', key: 'mode' });
  assert.deepEqual([...fake.props.get(portAddr(7, 0x0875))], [1]);
  assert.deepEqual(await device.setUnitProperty('deviceName', 'Stage Left'), { ok: true, value: 'Stage Left', key: 'name' });
  assert.deepEqual(await device.setUnitProperty('identify', true), { ok: true, value: true, key: 'identify' });
  assert.deepEqual(await device.setUnitProperty('frontPanelBrightness', 'Low'), { ok: true, value: 'Low', key: 'brightness' });
  assert.deepEqual(await device.setUnitProperty('displaySleep', 'After 30 s'), { ok: true, value: 'After 30 s', key: 'displaySleep' });
  assert.deepEqual(await device.setNetworkProperty('staticIpAddress', '192.0.2.44'), { ok: true, value: '192.0.2.44', key: 'controlStaticAddress' });
  const sets = fake.counters.sets;
  await assert.rejects(() => device.setUnitProperty('combinerMode', '16 to 1'), /one of 4 to 1, 8 to 1/);
  await assert.rejects(() => device.setPortMode(9, 'Auto'), /port must be 1\.\.8/);
  await assert.rejects(() => device.setUnitProperty('deviceName', 'Left {A}'), /none of \{ \} \|/);
  await assert.rejects(() => device.setUnitProperty('temperature', 20), /no AD8C setting/);
  assert.equal(fake.counters.sets, sets, 'nothing was sent');
  // the unit refuses a write to something it only reports
  const r = await device.session.set(0x01070056, Buffer.from([0]));
  assert.equal(r.refused, 4);
});

test('a change at the unit arrives as an event, for the unit and for a port', async (t) => {
  const { fake, device } = await connect(t);
  const changes = [];
  device.on('combiner', (c) => changes.push(c));
  fake.setRaw(portAddr(6, 0x0876), Buffer.from([1]));
  fake.setRaw(0x01070055, Buffer.from([1]));
  fake.setRaw(0x01000028, Buffer.from([1]));
  await settle(150);
  assert.deepEqual(changes, [{ port: 6, key: 'connected', value: true }, { port: null, key: 'mode', value: '8 to 1' }, { port: null, key: 'overTemperature', value: true }]);
});

test('alerts: a fault, over temperature, fans and lost DC power, each behind its setting', () => {
  const on = { unitFault: true, externalPower: true };
  assert.deepEqual(combinerAlerts({ systemFault: 0, overTemperature: false, serviceFans: false, externalDc: 0 }, on, 'Rack 1'), []);
  const raised = combinerAlerts({ systemFault: 3, overTemperature: true, serviceFans: true, externalDc: 1 }, on, 'Rack 1');
  assert.deepEqual(raised.map((w) => [w.id, w.severity]), [['fault-system', 'critical'], ['fault-over-temperature', 'critical'], ['fault-fans', 'warning'], ['external-power', 'warning']]);
  assert.match(raised[0].message, /"Rack 1" reports a system fault \(code 3\)/);
  assert.deepEqual(combinerAlerts({ systemFault: 3, externalDc: 1 }, { unitFault: false, externalPower: false }, 'Rack 1'), []);
});

test('through the adapter: one card with the inputs and outputs, a write, a pushed change and a warning', async (t) => {
  const adapter = createMonitoringAdapter({ id: SIM_AD8C_ID, product: PRODUCT_AD8C, config: {} }, { pollIntervalMs: 500 });
  const state = {};
  const warnings = [];
  adapter.onState = (key, value) => { state[key] = value; };
  adapter.onWarnings = (w) => warnings.push(w);
  t.after(async () => { await adapter.close(); await shutdownDiscovery(); });
  const opened = await adapter.open();
  assert.equal(opened.channelCount, 1);
  assert.deepEqual(opened.identity, { model: 'AD8C', firmware: null });
  assert.deepEqual(opened.properties.map((p) => p.id).slice(0, 10), ['channelName', 'combinerMode', ...PORT_MODE_IDS]);
  // every unit-wide control reads its value from device-scoped state, and has a label and a section
  for (const p of opened.properties.filter((d) => d.scope === 'device')) {
    assert.notEqual(p.stateBinding.key, COMBINER_KEY, `${p.id} is not bound to the card's channel state`);
    assert.ok(p.label, `${p.id} has a label`);
    assert.ok(p.group || p.role === 'identify', `${p.id} has a section`);
  }
  assert.deepEqual(opened.propertyGroups.map((g) => g.label), ['Combiner', 'Unit', 'Control network', 'Input modes']);
  // the per-input modes sit in an advanced section, apart from the everyday settings
  assert.equal(opened.propertyGroups.find((g) => g.id === 'inputModes').advanced, true);
  assert.deepEqual(opened.properties.filter((p) => p.group === 'inputModes').map((p) => p.id), PORT_MODE_IDS);
  assert.deepEqual(opened.properties.filter((p) => p.group === 'combiner').map((p) => p.id), ['combinerMode']);
  assert.deepEqual(opened.properties.find((p) => p.id === 'port3Mode').stateBinding, { key: COMBINER_UNIT_KEY, path: ['port3Mode'] });
  assert.deepEqual(opened.properties.find((p) => p.id === 'staticIpAddress').visibleWhen, { property: 'ipMode', in: ['Static'] });
  assert.equal(state.deviceName, 'AD8C');
  assert.deepEqual(state.channelName, { channels: { 1: 'AD8C' } });
  const card = state[COMBINER_KEY].channels[1];
  assert.deepEqual(
    [card.mode, card.outA, card.outB, card.outAB, card.in1, card.in4, card.in5, card.in8, card.inputsConnected, card.fault, card.levelA, card.in1Mode],
    ['4 to 1', true, false, false, true, true, false, false, 4, false, '4 to 1', 'Auto']
  );
  assert.equal(state[COMBINER_UNIT_KEY].serial, 'VT000000001');
  assert.equal(state[NETWORK_KEY].control.address, '127.0.0.1');
  assert.deepEqual(warnings.at(-1), []);

  await adapter.setProperty({ propertyId: 'combinerMode', value: '8 to 1' });
  // the simulated unit: 4 to 1, inputs 1 to 4 connected
  assert.deepEqual([card.rowMode, card.alarm], ['2\u00d74:1', false]);
  assert.equal(state.meters, undefined);
  assert.equal(state[COMBINER_KEY].channels[1].mode, '8 to 1');
  assert.equal(state[COMBINER_KEY].channels[1].rowMode, '8:1');
  await adapter.setProperty({ propertyId: 'port5Mode', value: 'Override' });
  assert.equal(state[COMBINER_KEY].channels[1].in5Mode, 'Override');
  assert.deepEqual([state[COMBINER_UNIT_KEY].combinerMode, state[COMBINER_UNIT_KEY].port5Mode, state[COMBINER_UNIT_KEY].port1Mode], ['8 to 1', 'Override', 'Auto']);
  await adapter.setProperty({ propertyId: 'channelName', channelIndex: 1, value: 'Mons Combiner' });
  assert.equal(state.deviceName, 'Mons Combiner');
  // address settings are held until Apply, then sent together with the mode last
  assert.equal(opened.properties.find((p) => p.id === 'ipAddress').access, 'readOnly');
  await adapter.setProperty({ propertyId: 'ipMode', value: 'Static' });
  await adapter.setProperty({ propertyId: 'staticSubnetMask', value: '255.252.0.0' });
  assert.equal(state[NETWORK_KEY].control.staticSubnet, '255.255.255.0', 'nothing sent yet');
  assert.deepEqual([state[NETWORK_KEY].control.edit.mode, state[NETWORK_KEY].control.edit.staticSubnet, state[NETWORK_KEY].control.pending], ['Static', '255.252.0.0', true]);
  await adapter.setProperty({ propertyId: 'applyNetwork', value: true });
  assert.deepEqual([state[NETWORK_KEY].control.mode, state[NETWORK_KEY].control.staticSubnet, state[NETWORK_KEY].control.pending, state[NETWORK_KEY].control.apply], ['Static', '255.252.0.0', false, false]);
  await assert.rejects(() => adapter.setProperty({ propertyId: 'combinerMode', value: 'both' }), (err) => err.status === 400);
  await assert.rejects(() => adapter.setProperty({ propertyId: 'frequency', value: 500 }), (err) => err.status === 400);

  const sim = getCombinerSimulator();
  sim.setRaw(portAddr(5, 0x0876), Buffer.from([1]));
  await waitFor(() => state[COMBINER_KEY].channels[1].in5 === true, 2000, 'the pushed port status');
  assert.equal(state[COMBINER_KEY].channels[1].inputsConnected, 5);
  sim.setRaw(0x01000028, Buffer.from([1]));
  const raised = await waitFor(() => (warnings.at(-1)?.length ? warnings.at(-1) : null), 3000, 'the over-temperature warning');
  assert.deepEqual(raised.map((w) => w.id), ['fault-over-temperature']);
  assert.equal(state[COMBINER_KEY].channels[1].overTemperature, true);
});
