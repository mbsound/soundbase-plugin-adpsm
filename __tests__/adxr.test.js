// The ADXR in-ear receiver: how an access point's advert is read, the property map, the driver
// against the fake pack behind a fake access point, the card adapter, and the rack's pack
// monitor taking a monitored receiver's battery from the registry.

import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeGateway, FakePlainDevice } from '../driver/fake/fake-plain-device.js';
import { AdxrDevice } from '../driver/adxr/device.js';
import { ADXR_BY_ID, ADXR_PROPS, adxrDefaults, decodeValue, encodeValue, valueError } from '../driver/adxr/properties.js';
import { ADXR_KEY, ADXR_UNIT_KEY, APPLY_ID, RESET_EQ, AdxrMonitoringAdapter } from '../driver/adxr/monitor.js';
import { PackMonitor } from '../driver/adtq/packs.js';
import { receiverRegistry } from '../driver/adtq/receiver-registry.js';
import { buildGatewayAdvert, parseSlpReplies } from '../driver/acn/slp.js';
import {
  ADXR_ID_PREFIX, PRODUCT_ADXR, SIM_ADXR_ID, createMonitoringAdapter, discoveredRacks, discoveredReceivers, productFor, receiverCid, shutdownDiscovery,
} from '../adapter.js';

const FAST = { advertGapMs: 5, joinDelayMs: 50, writeGateMs: 50, connectTimeoutMs: 5000, requestTimeoutMs: 300 };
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

async function gateway(t) {
  const ap = new FakeGateway({ uacn: 'AD610 test' });
  await ap.listen();
  const pack = new FakePlainDevice({ fctn: 'ADXR', uacn: 'ADXR G57', props: adxrDefaults({ deviceId: 'Vox pack', channelName: 'Mix 3' }) });
  await ap.addPortable(pack);
  t.after(() => ap.stop());
  return { ap, pack };
}
const connect = (ap, pack) => new AdxrDevice({ host: '127.0.0.1', port: pack.controlPort, cid: pack.cid, slpPort: ap.slpPort, multicast: false, session: FAST });

test('an access point advertises itself and its portables in one reply; each receiver becomes a row', () => {
  const ap = Buffer.alloc(16, 0x61);
  const pack = Buffer.alloc(16, 0x62);
  const replies = parseSlpReplies(
    buildGatewayAdvert([
      { cid: ap, fctn: 'AD610', uacn: 'AD610', ip: '192.0.2.9', port: 57383 },
      { cid: pack, fctn: 'ADXR', uacn: 'ADXR G57', ip: '192.0.2.9', port: 57390 },
    ])
  );
  assert.deepEqual(replies.map((r) => [r.fctn, r.ip, r.port]), [['AD610', '192.0.2.9', 57383], ['ADXR', '192.0.2.9', 57390]]);
  assert.equal(productFor(replies[1]), PRODUCT_ADXR);
  const rows = discoveredReceivers(replies);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    id: `${ADXR_ID_PREFIX}${pack.toString('hex')}`,
    name: 'ADXR G57 (via 192.0.2.9)',
    product: PRODUCT_ADXR,
    transport: { kind: 'network', port: 57390 },
    config: { host: '192.0.2.9', cid: replies[1].cidText },
  });
  assert.deepEqual(discoveredRacks(replies), [], 'neither the access point nor the pack is a rack');
  assert.equal(receiverCid({ id: rows[0].id, config: {} }), pack.toString('hex'));
  assert.equal(receiverCid({ id: 'net:192.0.2.9', config: { cid: rows[0].config.cid } }), pack.toString('hex'));
  assert.equal(receiverCid({ id: 'net:192.0.2.9', config: {} }), null);
});

test('the property map round-trips the receiver\'s values and refuses what it would', () => {
  const squelch = ADXR_BY_ID.get('squelch');
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((c) => decodeValue(squelch, Buffer.of(c))), ['High', 'Mid', 'Low', 'Very low', 'Pilot only', 'No squelch']);
  assert.deepEqual(encodeValue(squelch, 'Pilot only'), Buffer.of(4));
  assert.deepEqual(encodeValue(ADXR_BY_ID.get('gainTrim'), -7), Buffer.of(0xf9));
  assert.equal(decodeValue(ADXR_BY_ID.get('gainTrim'), Buffer.of(0xf9)), -7);
  assert.deepEqual(encodeValue(ADXR_BY_ID.get('eqLowShelf'), -12), Buffer.of(0xf4));
  assert.match(valueError(ADXR_BY_ID.get('eqLowShelf'), 3), /steps of 2/);
  assert.deepEqual(encodeValue(ADXR_BY_ID.get('volumeLimit'), '7'), Buffer.of(70));
  assert.equal(decodeValue(ADXR_BY_ID.get('limiter'), Buffer.of(16)), '-48 dBFS');
  assert.equal(decodeValue(ADXR_BY_ID.get('limiter'), Buffer.of(254)), 'Off');
  assert.deepEqual(encodeValue(ADXR_BY_ID.get('mixBalance'), '3 R'), Buffer.of(23));
  assert.deepEqual(encodeValue(ADXR_BY_ID.get('networkId'), 'a.b.c.d'), Buffer.from('abcd', 'hex'));
  assert.match(valueError(ADXR_BY_ID.get('batteryType'), 'Unknown'), /one of/);
  assert.equal(decodeValue(ADXR_BY_ID.get('rfA'), Buffer.from([0xfd, 0x76])), -65);
  const freq = Buffer.alloc(5);
  freq.writeUInt32BE(500_125, 0);
  assert.equal(decodeValue(ADXR_BY_ID.get('frequency'), freq), 500.125);
  assert.equal(decodeValue(ADXR_BY_ID.get('rfBarsA'), Buffer.of(0x1f)), 5);
  assert.equal(decodeValue(ADXR_BY_ID.get('rfBarsA'), Buffer.of(0x3f)), 5);
  assert.equal(decodeValue(ADXR_BY_ID.get('rfBarsA'), Buffer.of(0x07)), 3);
  assert.equal(decodeValue(ADXR_BY_ID.get('rfBarsA'), Buffer.of(0x15)), null);
  assert.equal(decodeValue(ADXR_BY_ID.get('batteryBars'), Buffer.of(255)), null);
  assert.equal(decodeValue(ADXR_BY_ID.get('volume'), Buffer.of(45)), 4.5);
  assert.throws(() => encodeValue(ADXR_BY_ID.get('frequency'), 500), /not a setting/);
  for (const p of ADXR_PROPS) assert.ok(p.label && Number.isInteger(p.addr), p.id);
  assert.equal(new Set(ADXR_PROPS.map((p) => p.addr)).size, ADXR_PROPS.length, 'one row per address');
});

test('the driver joins through the access point, reads the pack, writes with read-back and leaves its channel', async (t) => {
  const { ap, pack } = await gateway(t);
  const device = connect(ap, pack);
  t.after(() => device.close());
  const changes = [];
  device.on('change', (c) => changes.push(c));
  const identity = await device.connect();
  assert.deepEqual(identity, { model: 'ADXR', serial: 'ADXR000001', name: 'Vox pack', band: 'G57', transMode: 'Single digital' });
  const session = [...pack.sessions.values()][0];
  assert.equal(session.declared, true);
  assert.equal(session.associated, true, "the pack's own declaration is answered on its channel");
  const all = await device.readAll();
  assert.equal(all.unanswered, 0);
  assert.deepEqual(
    [all.values.squelch, all.values.limiter, all.values.rfA, all.values.frequency, all.values.mixBalance, all.values.channelName, all.values.linkBars, all.values.rfBarsA, all.values.gateway],
    ['High', 'Off', -65, 500.125, 'Centre', 'Mix 3', 5, 5, null]
  );
  const written = await device.write('audioMode', 'Mix');
  assert.deepEqual([written.ok, written.value], [true, 'Mix']);
  assert.deepEqual(pack.writes.at(-1), { addr: 0x02000194, value: Buffer.of(3) });
  await assert.rejects(device.write('audioMode', 'Quad'), /one of Stereo/);
  pack.checks.set(0x020008fc, () => false);
  const refused = await device.write('rfPad', '9 dB');
  assert.equal(refused.ok, false);
  assert.equal(refused.refused, 'DATA_ERROR');
  // a change on the pack is pushed to whoever has associated
  pack.setRaw(0x010f0003, Buffer.of(2));
  await waitFor(() => changes.find((c) => c.id === 'batteryBars' && c.value === 2), 1000, 'a pushed battery level');
  // Reset EQ restores the eight bands and leaves the EQ switch alone
  pack.setRaw(0x02000202, Buffer.of(0xf8), { notify: false });
  pack.setRaw(0x02000200, Buffer.of(1), { notify: false });
  const results = await device.resetEq();
  assert.equal(results.length, 8);
  assert.ok(results.every((r) => r.ok));
  assert.equal(pack.props.get(0x02000202)[0], 0);
  assert.equal(pack.props.get(0x02000200)[0], 1);
  const left = new Promise((resolve) => pack.once('left', resolve));
  await device.close();
  const leave = await left;
  assert.equal(leave.channel, session.devChan, 'the leave names the pack\'s channel');
  assert.equal(leave.member, session.memberId, 'and our member number in it');
  assert.equal(pack.counters.leaves, 1);
});

test('the adapter: one card with meters, battery, ShowLink and every setting; writes read back', async (t) => {
  receiverRegistry.clear();
  const { ap, pack } = await gateway(t);
  const adapter = new AdxrMonitoringAdapter(
    { id: `adxr:${pack.id}`, product: PRODUCT_ADXR },
    { host: '127.0.0.1', port: pack.controlPort, cid: pack.id, slpPort: ap.slpPort, multicast: false, session: FAST, pollIntervalMs: 5000, meterIntervalMs: 100, alerts: { packBattery: true, packBatteryBars: 1 }, log: () => {} }
  );
  const state = {};
  const warnings = [];
  adapter.onState = (k, v) => {
    state[k] = v;
  };
  adapter.onWarnings = (w) => warnings.push(w);
  t.after(() => adapter.close());
  const opened = await adapter.open();
  assert.equal(opened.channelCount, 1);
  assert.deepEqual(opened.identity, { model: 'ADXR', serial: 'ADXR000001', firmware: null });
  assert.deepEqual(opened.propertyGroups.map((g) => g.label), ['Audio', 'EQ', 'RF', 'ShowLink', 'Power', 'Display and Locks', 'Unit']);
  assert.ok(opened.propertyGroups.every((g) => g.collapsed === true), 'every section starts folded');
  const ids = opened.properties.map((p) => p.id);
  for (const id of ['channelName', 'deviceId', 'squelch', 'audioMode', 'gainTrim', 'limiter', 'impedance', 'eqOn', 'eqHighMidQ', 'resetEq', 'antenna', 'rfPad', 'encryption', 'showLinkPower', 'networkId', 'newNetworkId', 'applyNetworkId', 'batteryType', 'autoOff', 'powerSave', 'brightness', 'locks', 'displayTimeout', 'cueMode', 'flash'])
    assert.ok(ids.includes(id), id);
  assert.equal(opened.properties.find((p) => p.id === 'networkId').access, 'readOnly', 'the network id is written in two steps');
  assert.ok(!ids.includes('frequency'), 'the transmitter tunes the pack');
  assert.deepEqual(opened.properties.find((p) => p.id === 'squelch').visibleWhen, { property: 'transMode', in: ['FM'] });
  assert.deepEqual(opened.properties.find((p) => p.id === 'gainTrim').value, { type: 'number', min: -20, max: 20, step: 1, unit: 'dB' });
  assert.deepEqual(opened.properties.find((p) => p.id === 'deviceId').stateBinding, { key: 'deviceName' });
  // one pack, one tab: nothing is channel-scoped, and the name reads from the unit state
  assert.ok(opened.properties.every((p) => p.scope === 'device'), 'every property is device-scoped');
  assert.deepEqual(opened.properties.find((p) => p.id === 'channelName').stateBinding, { key: ADXR_UNIT_KEY, path: ['channelName'] });
  // the volume limit belongs to the volume limiter; the audio limiter is its own setting
  assert.deepEqual(opened.properties.find((p) => p.id === 'volumeLimit').visibleWhen, { property: 'volumeLimitOn', in: [true] });
  assert.equal(opened.properties.find((p) => p.id === 'limiter').visibleWhen, undefined);
  assert.equal(opened.properties.find((p) => p.id === 'limiter').label, 'Audio Limiter Threshold');
  assert.equal(state[ADXR_UNIT_KEY].channelName, state.channelName.channels[1]);
  assert.deepEqual(opened.properties.filter((p) => p.role === 'identify').map((p) => p.id), ['flash']);
  for (const p of opened.properties) {
    assert.ok(p.label, `${p.id} has a label`);
    if (p.id !== 'channelName' && p.role !== 'identify') assert.ok(p.group, `${p.id} has a section`);
  }
  assert.equal(state.deviceName, 'Vox pack');
  assert.deepEqual(state.channelName, { channels: { 1: 'Mix 3' } });
  assert.deepEqual(state.frequency, { channels: { 1: 500.125 } });
  assert.deepEqual(state.battery, { channels: { 1: { percent: 80, lifetimeInMinutes: 300 } } });
  const card = state[ADXR_KEY].channels[1];
  assert.deepEqual(
    [card.showLink, card.qualityText, card.mode, card.volume, card.rfLocked, card.headphones, card.encryption, card.linkedOnline, card.radioMode, card.band],
    ['SL 5', 'Q 5', 'Stereo', '4.5', true, true, false, true, 'Single digital', 'G57']
  );
  assert.deepEqual([state.meters.channels[1].rf1, state.meters.channels[1].rf2, state.meters.channels[1].af, state.meters.channels[1].lqi], [-65, -70, -30, 100]);
  assert.equal(typeof state.meters.timestamp, 'number');
  assert.deepEqual([state[ADXR_UNIT_KEY].squelch, state[ADXR_UNIT_KEY].limiter, state[ADXR_UNIT_KEY].resetEq, state[ADXR_UNIT_KEY].applyNetworkId], ['High', 'Off', 'Ready', 'Ready']);
  assert.deepEqual(warnings.at(-1), []);

  await adapter.setProperty({ propertyId: 'audioMode', value: 'Left' });
  assert.equal(state[ADXR_UNIT_KEY].audioMode, 'Left');
  assert.equal(state[ADXR_KEY].channels[1].mode, 'Left');
  await adapter.setProperty({ propertyId: 'channelName', channelIndex: 1, value: 'Drums' });
  assert.deepEqual(state.channelName, { channels: { 1: 'Drums' } });
  await adapter.setProperty({ propertyId: 'deviceId', value: 'Drummer' });
  assert.equal(state.deviceName, 'Drummer');
  await assert.rejects(adapter.setProperty({ propertyId: 'gainTrim', value: 25 }), /from -20 to 20/);
  await assert.rejects(adapter.setProperty({ propertyId: 'frequency', value: 500 }), /No setting/);
  await assert.rejects(adapter.setProperty({ propertyId: 'networkId', value: 'ABCD' }), /No setting/);
  // the network id goes in two steps: stage it, then apply
  await assert.rejects(adapter.setProperty({ propertyId: 'applyNetworkId', value: APPLY_ID.go }), /enter the new/);
  await adapter.setProperty({ propertyId: 'newNetworkId', value: '1.2.3.4' });
  assert.equal(state[ADXR_UNIT_KEY].newNetworkId, '1234');
  await adapter.setProperty({ propertyId: 'applyNetworkId', value: APPLY_ID.cancel });
  assert.equal(state[ADXR_UNIT_KEY].newNetworkId, '');
  await adapter.setProperty({ propertyId: 'newNetworkId', value: 'BEEF' });
  await adapter.setProperty({ propertyId: 'applyNetworkId', value: APPLY_ID.go });
  assert.equal(state[ADXR_UNIT_KEY].networkId, 'BEEF');
  assert.equal(state[ADXR_UNIT_KEY].newNetworkId, '');
  assert.deepEqual(pack.writes.at(-1), { addr: 0x01021026, value: Buffer.from('beef', 'hex') });
  // newer firmware: the ShowLink channel row, the leave command (an empty SET), and the battery temperature alert
  const newerIds = opened.properties.map((p) => p.id);
  assert.ok(newerIds.includes('showLinkChannel') && newerIds.includes('leaveAndReevaluate') && newerIds.includes('preferredId'));
  assert.equal(opened.properties.find((p) => p.id === 'showLinkChannel').access, 'readOnly');
  assert.deepEqual(opened.properties.find((p) => p.id === 'preferredAccessMode').value.labels, { Priority: 'Priority — Linked portables prioritize connection to Access Points with matching ID', Strict: 'Strict — Linked portables only connect to Access Points with matching ID' });
  assert.deepEqual([state[ADXR_UNIT_KEY].showLinkChannel, state[ADXR_UNIT_KEY].leaveAndReevaluate], [25, 'Ready']);
  await adapter.setProperty({ propertyId: 'leaveAndReevaluate', value: 'Leave and re-evaluate' });
  assert.deepEqual(pack.writes.at(-1), { addr: 0x01021050, value: Buffer.alloc(0) });
  pack.setRaw(0x010f0025, Buffer.of(1));
  await waitFor(() => warnings.at(-1)?.some((w) => w.id === 'battery-temperature'), 4000, 'the temperature alert');
  pack.setRaw(0x010f0025, Buffer.of(0));
  // Reset EQ
  await adapter.setProperty({ propertyId: 'eqLowMidFreq', value: '630 Hz' });
  assert.equal(state[ADXR_UNIT_KEY].eqLowMidFreq, '630 Hz');
  await adapter.setProperty({ propertyId: 'resetEq', value: RESET_EQ.go });
  assert.equal(state[ADXR_UNIT_KEY].eqLowMidFreq, '400 Hz');
  assert.equal(state[ADXR_UNIT_KEY].resetEq, RESET_EQ.ready);
  // the battery it reads is shared with the rack's pack alert, and a low one is a warning
  assert.equal(receiverRegistry.reading(pack.id)?.bars, 4);
  pack.setRaw(0x010f0003, Buffer.of(1));
  pack.setRaw(0x010f000d, Buffer.of(9));
  await waitFor(() => warnings.at(-1)?.some((w) => w.id === 'battery'), 3000, 'a battery warning');
  assert.match(warnings.at(-1).find((w) => w.id === 'battery').message, /1 bar of 5, 9%/);
  assert.deepEqual(state.battery.channels[1], { percent: 9, lifetimeInMinutes: 300 });
  assert.equal(receiverRegistry.reading(pack.id)?.bars, 1);
  receiverRegistry.clear();
});

test("the rack's pack monitor takes a monitored receiver's battery from the registry and opens no session", async () => {
  receiverRegistry.clear();
  const shared = 'ab'.repeat(16);
  const held = 'cd'.repeat(16);
  let finds = 0;
  const monitor = new PackMonitor({
    find: async () => {
      finds += 1;
      return null;
    },
  });
  receiverRegistry.publish(shared, { bars: 3, percent: 55 });
  receiverRegistry.hold(held, 'a receiver adapter');
  await monitor.sync([
    { cid: shared, name: 'Vox' },
    { cid: held, name: 'Drums' },
  ]);
  assert.deepEqual(monitor.batteries().get(shared), { bars: 3, percent: 55 });
  assert.equal(monitor.status(held), 'monitored as a device; waiting for its reading');
  assert.equal(finds, 0, 'neither pack was looked up on the network');
  receiverRegistry.clear();
  await monitor.close();
});

test('the simulated receiver opens through the adapter factory', async (t) => {
  t.after(() => shutdownDiscovery());
  const adapter = createMonitoringAdapter({ id: SIM_ADXR_ID, product: PRODUCT_ADXR, config: {} }, {});
  const state = {};
  adapter.onState = (k, v) => {
    state[k] = v;
  };
  t.after(() => adapter.close());
  const opened = await adapter.open();
  assert.equal(opened.channelCount, 1);
  assert.equal(state.deviceName, 'Sim pack');
  assert.equal(state[ADXR_KEY].channels[1].showLink, 'SL 5');
  assert.deepEqual(state.channelName, { channels: { 1: 'Mix 1' } });
});
