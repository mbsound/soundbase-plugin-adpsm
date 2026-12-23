// The settings only newer firmware holds: the per-channel ShowLink preference and the
// command-string server switch on the transmitters, the preferred ID and access mode on the
// receiver. A unit that lacks them is asked once and then left alone.

import test from 'node:test';
import assert from 'node:assert/strict';
import { AdtqDevice } from '../driver/adtq/device.js';
import { AdxrDevice } from '../driver/adxr/device.js';
import { AdxrMonitoringAdapter, ADXR_UNIT_KEY } from '../driver/adxr/monitor.js';
import { ADXR_NEWER_IDS, adxrDefaults } from '../driver/adxr/properties.js';
import { FakeAdtq } from '../driver/fake/fake-adtq.js';
import { FakeGateway, FakePlainDevice } from '../driver/fake/fake-plain-device.js';
import { receiverRegistry } from '../driver/adtq/receiver-registry.js';
import { ACCESS_MODE_LABELS, DEV, OBJ, OPTIONAL_FEATURES, chanAddr } from '../driver/adtq/properties.js';
import { PRODUCT, PRODUCT_ADXR, SHOWLINK_KEY, SIM_DEVICE_ID, UNIT_KEY, createMonitoringAdapter, getSimulator, shutdownDiscovery } from '../adapter.js';

const FAST = { advertGapMs: 5, joinDelayMs: 50, writeGateMs: 50, connectTimeoutMs: 5000, requestTimeoutMs: 150 };
const NEWER = [OBJ.REMOTE_PREFERRED_ID, OBJ.REMOTE_ACCESS_MODE];

async function rack(t, options = {}) {
  const fake = new FakeAdtq(options);
  await fake.listen();
  t.after(() => fake.stop());
  // every address the unit is asked for
  const asked = [];
  const get = fake.get.bind(fake);
  fake.get = (addr) => {
    asked.push(addr >>> 0);
    return get(addr);
  };
  const device = new AdtqDevice({ host: '127.0.0.1', slpPort: fake.slpPort, multicast: false, unicastSlp: true, session: FAST });
  t.after(() => device.close());
  await device.connect();
  return { fake, device, asked };
}
const isNewer = (addr) => addr === DEV.TPCI_SERVER || ((addr >>> 24) === 0x02 && NEWER.includes(addr & 0xffff));

test('newer firmware: the ShowLink preference and the command-string switch are read and written', async (t) => {
  const { fake, device } = await rack(t);
  assert.deepEqual(await device.probeFeatures(), { showLinkPreference: true, tpciServer: true });
  const all = await device.readAll();
  assert.equal(all.unanswered, 0);
  assert.equal(all.channels[2].remotePreferredId, 255, 'the default');
  assert.equal(all.channels[2].remoteAccessMode, 'Priority');
  assert.equal(all.device.tpciServer, true, 'on by default');

  assert.deepEqual(await device.setRemotePreferredId(2, 7), { ok: true, value: 7 });
  assert.deepEqual(await device.setRemoteAccessMode(2, 'Strict'), { ok: true, value: 'Strict' });
  assert.deepEqual(await device.setTpciServer(false), { ok: true, value: false });
  assert.deepEqual(fake.get(chanAddr(2, OBJ.REMOTE_PREFERRED_ID)), Buffer.from([7]));
  assert.deepEqual(fake.get(chanAddr(2, OBJ.REMOTE_ACCESS_MODE)), Buffer.from([1]));
  assert.deepEqual(fake.get(chanAddr(1, OBJ.REMOTE_PREFERRED_ID)), Buffer.from([255]), 'channel 1 is untouched');
  assert.deepEqual(fake.get(DEV.TPCI_SERVER), Buffer.from([0]));
  await assert.rejects(device.setRemotePreferredId(1, 256), /0\.\.255/);
  await assert.rejects(device.setRemoteAccessMode(1, 'Loose'), /Priority, Strict/);
});

test('older firmware: the newer settings are asked for once, then never again', async (t) => {
  const { device, asked } = await rack(t, { newerSettings: false });
  assert.deepEqual(await device.probeFeatures(), { showLinkPreference: false, tpciServer: false });
  assert.deepEqual(asked.filter(isNewer).sort(), Object.values(OPTIONAL_FEATURES).sort(), 'one read per feature');
  asked.length = 0;
  for (let i = 0; i < 3; i += 1) {
    const all = await device.readAll();
    assert.equal(all.unanswered, 0, 'nothing goes unanswered, so no dropped-packet warning');
    assert.equal('remotePreferredId' in all.channels[1], false);
    assert.equal('tpciServer' in all.device, false);
  }
  assert.deepEqual(asked.filter(isNewer), [], 'no refresh asks for what the unit lacks');
});

test('an ADTD on older firmware reads as before', async (t) => {
  const { device } = await rack(t, { fctn: 'ADTD', uacn: 'ADTD G57', newerSettings: false });
  await device.probeFeatures();
  const all = await device.readAll();
  assert.equal(all.unanswered, 0);
  assert.equal(all.channels[1].name, 'Channel1');
});

test('the dialog offers the newer settings only on a unit that holds them', async (t) => {
  const open = async () => {
    const adapter = createMonitoringAdapter({ id: SIM_DEVICE_ID, product: PRODUCT, config: {} }, { pollIntervalMs: 500, alertPackBattery: false });
    const state = {};
    const warnings = [];
    adapter.onState = (k, v) => { state[k] = v; };
    adapter.onWarnings = (w) => warnings.push(w);
    const opened = await adapter.open();
    return { adapter, state, warnings, opened };
  };
  t.after(() => shutdownDiscovery());

  // the simulated unit is on newer firmware
  const newer = await open();
  const byId = new Map(newer.opened.properties.map((p) => [p.id, p]));
  assert.deepEqual(byId.get('remotePreferredId').value, { type: 'enum', options: [255, ...Array.from({ length: 255 }, (_, i) => i)], labels: { 255: 'Open' } });
  assert.equal(byId.get('remotePreferredId').scope, 'channel');
  assert.deepEqual(byId.get('remotePreferredId').stateBinding, { key: SHOWLINK_KEY, path: ['preferredId'] });
  assert.deepEqual(byId.get('remoteAccessMode').value, { type: 'enum', options: ['Priority', 'Strict'], labels: { ...ACCESS_MODE_LABELS } });
  assert.equal(byId.get('remoteAccessMode').group, 'showLink');
  assert.deepEqual([byId.get('remotePreferredId').label, byId.get('remoteAccessMode').label], ['Preferred access point ID', 'Preferred access point mode']);
  for (const id of ['remotePreferredId', 'remoteAccessMode']) assert.deepEqual(byId.get(id).effects, ['communicationRestart'], 'the packs leave ShowLink briefly: confirmed');
  assert.deepEqual(byId.get('tpciServer').stateBinding, { key: UNIT_KEY, path: ['tpciServer'] });
  assert.ok(newer.opened.propertyGroups.some((g) => g.id === 'showLink'));
  assert.deepEqual(newer.state[SHOWLINK_KEY].channels[3], { preferredId: 255, accessMode: 'Priority' });
  assert.equal(newer.state[UNIT_KEY].tpciServer, true);

  await newer.adapter.setProperty({ propertyId: 'remotePreferredId', channelIndex: 3, value: 12 });
  await newer.adapter.setProperty({ propertyId: 'remoteAccessMode', channelIndex: 3, value: 'Strict' });
  await newer.adapter.setProperty({ propertyId: 'tpciServer', value: false });
  assert.deepEqual(newer.state[SHOWLINK_KEY].channels[3], { preferredId: 12, accessMode: 'Strict' });
  assert.deepEqual(newer.state[SHOWLINK_KEY].channels[1], { preferredId: 255, accessMode: 'Priority' });
  assert.equal(newer.state[UNIT_KEY].tpciServer, false);
  await assert.rejects(newer.adapter.setProperty({ propertyId: 'remotePreferredId', channelIndex: 3, value: 300 }), /0\.\.255/);
  await assert.rejects(newer.adapter.setProperty({ propertyId: 'remoteAccessMode', channelIndex: 3, value: 'Loose' }), /Priority, Strict/);
  await assert.rejects(newer.adapter.setProperty({ propertyId: 'remotePreferredId', value: 3 }), /per channel/);
  await newer.adapter.close();

  // the same unit as older firmware has it: those addresses are not properties
  const sim = getSimulator();
  sim.props.delete(DEV.TPCI_SERVER);
  for (let ch = 1; ch <= 4; ch += 1) for (const obj of NEWER) sim.props.delete(chanAddr(ch, obj));
  const older = await open();
  t.after(() => older.adapter.close());
  const ids = older.opened.properties.map((p) => p.id);
  for (const id of ['remotePreferredId', 'remoteAccessMode', 'tpciServer']) assert.equal(ids.includes(id), false, `${id} is not offered`);
  assert.equal(older.opened.propertyGroups.some((g) => g.id === 'showLink'), false, 'no empty ShowLink section');
  assert.ok(ids.includes('frequency') && ids.includes('powerLock'), 'everything else is as before');
  assert.equal(older.state[SHOWLINK_KEY], undefined);
  assert.equal(older.state[UNIT_KEY].tpciServer, undefined);
  assert.deepEqual(older.warnings.at(-1), [], 'no warning for the settings it lacks');
  await assert.rejects(older.adapter.setProperty({ propertyId: 'remotePreferredId', channelIndex: 1, value: 3 }), /firmware has no/);
  await assert.rejects(older.adapter.setProperty({ propertyId: 'tpciServer', value: false }), /firmware has no/);
});

async function pack(t, overrides) {
  receiverRegistry.clear();
  const ap = new FakeGateway({ uacn: 'AD610 test' });
  await ap.listen();
  const portable = new FakePlainDevice({ fctn: 'ADXR', uacn: 'ADXR G57', props: adxrDefaults({ deviceId: 'Vox pack', ...overrides }) });
  await ap.addPortable(portable);
  t.after(() => ap.stop());
  const asked = [];
  const get = portable.props.get.bind(portable.props);
  portable.props.get = (addr) => {
    asked.push(addr);
    return get(addr);
  };
  const adapter = new AdxrMonitoringAdapter(
    { id: `adxr:${portable.id}`, product: PRODUCT_ADXR },
    { host: '127.0.0.1', port: portable.controlPort, cid: portable.id, slpPort: ap.slpPort, multicast: false, session: FAST, pollIntervalMs: 300, meterIntervalMs: 60, log: () => {} }
  );
  const state = {};
  const warnings = [];
  adapter.onState = (k, v) => { state[k] = v; };
  adapter.onWarnings = (w) => warnings.push(w);
  t.after(() => adapter.close());
  const opened = await adapter.open();
  return { portable, adapter, state, warnings, opened, asked };
}
test('an ADXR on newer firmware: the preferred ID and access mode are settings', async (t) => {
  const { portable, adapter, state, opened } = await pack(t);
  const byId = new Map(opened.properties.map((p) => [p.id, p]));
  assert.deepEqual(byId.get('preferredId').value, { type: 'enum', options: [255, ...Array.from({ length: 255 }, (_, i) => i)], labels: { 255: 'Open' } });
  assert.equal(byId.get('preferredId').group, 'showlink');
  assert.deepEqual([byId.get('preferredId').label, byId.get('preferredAccessMode').label], ['Preferred Access Point ID', 'Preferred Access Point Mode']);
  for (const id of ['preferredId', 'preferredAccessMode']) assert.deepEqual(byId.get(id).effects, ['communicationRestart']);
  assert.deepEqual(byId.get('preferredAccessMode').value, { type: 'enum', options: ['Priority', 'Strict'], labels: { ...ACCESS_MODE_LABELS } });
  assert.equal(state[ADXR_UNIT_KEY].preferredId, 255);
  assert.equal(state[ADXR_UNIT_KEY].preferredAccessMode, 'Priority');
  await adapter.setProperty({ propertyId: 'preferredId', value: 4 });
  await adapter.setProperty({ propertyId: 'preferredAccessMode', value: 'Strict' });
  assert.deepEqual(portable.props.get(0x01021041), Buffer.from([4]));
  assert.deepEqual(portable.props.get(0x01021042), Buffer.from([1]));
  assert.equal(state[ADXR_UNIT_KEY].preferredId, 4);
  assert.equal(state[ADXR_UNIT_KEY].preferredAccessMode, 'Strict');
  await assert.rejects(adapter.setProperty({ propertyId: 'preferredId', value: 256 }), /bad_value|expects/);
});

test('an ADXR on older firmware: neither is offered, read again or written', async (t) => {
  const { adapter, state, warnings, opened, asked } = await pack(t, { preferredId: undefined, preferredAccessMode: undefined, showLinkChannel: undefined, batteryHighTemp: undefined, leaveAndReevaluate: undefined });
  const ids = opened.properties.map((p) => p.id);
  for (const id of ADXR_NEWER_IDS) assert.equal(ids.includes(id), false, `${id} is not offered`);
  assert.ok(ids.includes('showLinkPower') && ids.includes('newNetworkId'), 'the rest of the ShowLink section stands');
  const newer = (a) => a === 0x01021041 || a === 0x01021042 || a === 0x01020109 || a === 0x010f0025;
  assert.equal(asked.filter(newer).length <= 4, true, 'asked at connection only');
  asked.length = 0;
  await adapter.refresh();
  await adapter.pollMeters();
  assert.ok(asked.length > 20, `the pack is still being read (${asked.length} reads)`);
  assert.deepEqual(asked.filter(newer), [], 'never asked again');
  assert.equal(state[ADXR_UNIT_KEY].preferredId ?? null, null);
  assert.ok(warnings.every((w) => w.every((x) => x.id !== 'unanswered-reads')), 'no warning for what it lacks');
  await assert.rejects(adapter.setProperty({ propertyId: 'preferredId', value: 4 }), /No setting/);
  await assert.rejects(adapter.setProperty({ propertyId: 'leaveAndReevaluate', value: 'Leave and re-evaluate' }), /No setting/);
});
