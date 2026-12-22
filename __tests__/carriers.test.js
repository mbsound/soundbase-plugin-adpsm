import test from 'node:test';
import assert from 'node:assert/strict';
import { PRODUCT, PRODUCT_ADTD, createMonitoringAdapter } from '../adapter.js';

// Hold the tuning constant across mixes. Only the preset and RF channel
// readbacks should determine whether two of them share a frequency.
function transmitter(product = PRODUCT_ADTD) {
  const adapter = createMonitoringAdapter({ id: 'net:192.0.2.10', product });
  const state = new Map();
  const writes = [];
  adapter.onState = (key, value) => state.set(key, value.channels);
  adapter.refreshAlerts = async () => {};
  adapter.unit = {
    connected: true,
    readNetwork: async () => ({ network: {} }),
    untunableReason: () => null,
    async setFrequencyMhz(channel, value) {
      writes.push([channel, value]);
      return { ok: true, value };
    },
  };

  function refresh(mode, carriers) {
    const channels = {};
    carriers.forEach((carrier, index) => {
      channels[index + 1] = { carrier, frequencyMhz: 500 };
    });
    adapter.unit.readAll = async () => ({ device: { rfModeCode: mode }, channels, asked: 28, unanswered: 0 });
    return adapter.refresh();
  }

  const tune = (channelIndex) => adapter.setProperty({ propertyId: 'frequency', channelIndex, value: 550 });
  const preset = (value) => adapter.applyChange({ channel: null, key: 'rfModeCode', value });
  return { refresh, tune, preset, writes, state };
}

test('only the lead mix can tune a wideband carrier and all mixes follow it', async () => {
  const { refresh, tune, writes, state } = transmitter();
  await refresh(32, [1, 1]);
  assert.deepEqual(state.get('carrierGroup'), { 1: { group: 1, lead: 1 }, 2: { group: 1, lead: 1 } });
  await assert.rejects(tune(2), /channel 1/);
  assert.deepEqual(writes, []);
  await tune(1);
  assert.deepEqual(writes, [[1, 550]]);
  assert.deepEqual(state.get('frequency'), { 1: 550, 2: 550 });
});

test('FM and narrowband mixes can be tuned separately even when their frequencies match', async () => {
  for (const mode of [0, 3, 45]) {
    const { refresh, tune, writes, state } = transmitter();
    await refresh(mode, [1, 2]);
    assert.deepEqual(state.get('carrierGroup'), { 1: { group: 1, lead: 1 }, 2: { group: 2, lead: 2 } });
    await tune(2);
    assert.deepEqual(writes, [[2, 550]]);
  }
});

test('four-channel wideband has a single editable frequency', async () => {
  const { refresh, tune, writes } = transmitter(PRODUCT);
  await refresh(18, [1, 1, 1, 1]);
  for (const n of [2, 3, 4]) await assert.rejects(tune(n), /channel 1/);
  assert.deepEqual(writes, []);
});

test('mix 3 controls RF channel 2 in a two-carrier wideband preset', async () => {
  const { refresh, tune, writes, state } = transmitter(PRODUCT);
  await refresh(33, [1, 1, 2, 2]);
  await assert.rejects(tune(4), /channel 3/);
  await tune(3);
  assert.deepEqual(writes, [[2, 550]]);
  assert.deepEqual(state.get('frequency'), { 1: 500, 2: 500, 3: 550, 4: 550 });
});

test('missing, unknown or inconsistent carrier data blocks tuning', async () => {
  const { refresh, tune, writes, state } = transmitter();
  for (const [mode, channels] of [
    [null, [1, 1]],
    [255, [1, 2]],
    [31, [1, null]],
    [31, [1, 2]],
  ]) {
    await refresh(mode, channels);
    await assert.rejects(tune(1), /operating mode/);
  }
  assert.equal(state.has('carrierGroup'), false);
  assert.deepEqual(writes, []);
});

test('a preset change invalidates any read already in progress', async () => {
  const { refresh, tune, preset, state } = transmitter();
  await refresh(31, [1, 1]);
  const previous = refresh(31, [1, 1]);
  preset(3);
  await previous;
  assert.deepEqual(state.get('carrierGroup'), {});
  await assert.rejects(tune(1), /operating mode/);
  await refresh(3, [1, 2]);
  await tune(2);
});
