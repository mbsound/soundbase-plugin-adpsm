// The Shure ADTQ as a SoundBase monitored device: discovery over SLP, one
// held-open ACN session per unit, every mapped property pushed as state, and
// the writable ones exposed through PropertyControl. Everything about the
// wire lives in driver/; this file maps the device onto the contract.
//
//   discoverDevices          a standing SLP browse of the segment (plus any
//                            addresses the plugin config lists)
//   createMonitoringAdapter  open -> connect, read everything, report it,
//                            then refresh on a timer and on device EVENTs,
//                            with the audio meters on their own faster timer;
//                            setProperty -> write, read back, report what
//                            the device now holds

import { HttpError } from '@soundbase/plugin-shell';
import { LinkedBatteries } from './driver/adtq/linked-batteries.js';
import { attachRackRecovery } from './driver/adtq/rack-recovery.js';
import { AdtqDevice } from './driver/adtq/device.js';
import {
  AUDIO_MODES,
  CHANNEL_NAME_MAX,
  MODELS,
  channelsFor,
  FREQ_MAX_KHZ,
  FREQ_MIN_KHZ,
  FREQ_RASTER_KHZ,
  TX_POWER_MODES,
} from './driver/adtq/properties.js';
import * as P from './driver/adtq/properties.js';
import * as N from './driver/adtq/network.js';
import { alertSettings, buildAlerts } from './driver/adtq/alerts.js';
import { PackMonitor } from './driver/adtq/packs.js';
import { SLP_PORT, SlpBrowser, describeUacn, slpDiscover } from './driver/acn/slp.js';
import { FakeAdtq } from './driver/fake/fake-adtq.js';
import { AD8C_MODEL, isAd8c } from './driver/ad8c/properties.js';
import { Ad8cMonitoringAdapter } from './driver/ad8c/monitor.js';
import { AdxrMonitoringAdapter } from './driver/adxr/monitor.js';
import { adxrDefaults, isAdxrAdvert } from './driver/adxr/properties.js';
import { FakeGateway, FakePlainDevice } from './driver/fake/fake-plain-device.js';
import { isIpv4, parseAddressList } from './driver/netutil.js';

export const PRODUCT = 'plugin:shure-adtq/adtq';
/** The two-channel ADTD, announced as its own product; the card is the ADTQ's. */
export const PRODUCT_ADTD = 'plugin:shure-adtq/adtd';
/** The AD8C antenna combiner: one card for the unit. */
export const PRODUCT_AD8C = 'plugin:shure-adtq/ad8c';
/** The ADXR in-ear receiver, reached through an AD610 access point: one card for the pack. */
export const PRODUCT_ADXR = 'plugin:shure-adtq/adxr';
/**
 * The product a unit is announced as: from its SLP reply (the device class it declares, then the
 * model in `acn-fctn`), or from the model name alone.
 */
export const productFor = (unit) => {
  const reply = typeof unit === 'string' || unit == null ? { fctn: unit } : unit;
  if (isAdxrAdvert(reply)) return PRODUCT_ADXR;
  if (isAd8c(reply)) return PRODUCT_AD8C;
  return channelsFor(reply.fctn) === MODELS.ADTD ? PRODUCT_ADTD : PRODUCT;
};
/** The channel count of a product; anything not recognised is the four-channel ADTQ. */
export const channelsOfProduct = (product) => (product === PRODUCT_AD8C || product === PRODUCT_ADXR ? 1 : product === PRODUCT_ADTD ? MODELS.ADTD : MODELS.ADTQ);
export const TX_POWER_KEY = 'x.shure-adtq.txPowerMode';
export const AF_DOTS_KEY = 'x.shure-adtq.afDots';
/** The unit as a whole: model, serial, band, uptime, Device ID, fan mode, locks. */
export const UNIT_KEY = 'x.shure-adtq.unit';
/** Per channel: the carrier channel its RF side lives on (itself in a narrowband preset) and that carrier's composite name. */
export const CARRIER_KEY = 'x.shure-adtq.carrier';
/** Per channel: `{ source, sensitivity }` — the input selection and the analog sensitivity. */
export const INPUT_KEY = 'x.shure-adtq.input';
/** The tone generator per channel: { level: 'Off' | dB, frequency: Hz }. */
export const TONE_KEY = 'x.shure-adtq.tone';
/** Per channel: true while that channel's identify flash is on. */
export const IDENTIFY_KEY = 'x.shure-adtq.identify';
// { channels: { n: { preferredId, accessMode } } }: only from a unit whose firmware holds them
export const SHOWLINK_KEY = 'x.shure-adtq.showLink';
export const NETWORK_KEY = N.NETWORK_KEY;
// the network block changes rarely and the unit pushes its changes: re-read it only every so
// many settings refreshes (a minute at the default interval)
const NETWORK_REFRESH_EVERY = 12;
export const FAN_MODES = Object.freeze(['Automatic', 'Always on']);
const fanModeOf = (alwaysOn) => (alwaysOn == null ? undefined : alwaysOn ? FAN_MODES[1] : FAN_MODES[0]);
/** The settings that live on the unit rather than on a channel. */
const DEVICE_PROPERTIES = new Set(['deviceName', 'fanMode', 'powerLock', 'panelLock', 'tpciServer', 'operationalPreset', 'rfEncryption', 'identify', ...N.NETWORK_PROP_BY_ID.keys()]);
export const NET_ID_PREFIX = 'net:';
export const SIM_DEVICE_ID = 'sim:adtq';
export const SIM_AD8C_ID = 'sim:ad8c';
export const SIM_ADXR_ID = 'sim:adxr';
/** A discovered receiver's id: its component id, which outlives the access point it is on. */
export const ADXR_ID_PREFIX = 'adxr:';

// every setting is pushed by the unit as an EVENT when it changes, so the refresh is a safety
// net, not the way changes arrive
const DEFAULT_POLL_MS = 5000;
const MIN_POLL_MS = 500;
const MAX_POLL_MS = 30000;
// the audio meters: the unit pushes them once subscribed and they are reported every tick. Only
// while it pushes none are they read by GET (sixteen requests, replies and acknowledgements a
// pass on an ADTQ), and then no faster than METER_POLL_FLOOR_MS: at 100 ms that polling was
// ~600 packets a second per unit, which is what loaded large networks.
const DEFAULT_METER_MS = 100;
const METER_POLL_FLOOR_MS = 500;
const MIN_METER_MS = 50;
const MAX_METER_MS = 1000;
// how long the SLP browse keeps running after the shell last asked
const BROWSE_IDLE_MS = 90_000;
// the fake needs no advert-to-JOIN pause
const SIMULATED_SESSION = { advertGapMs: 5, joinDelayMs: 50, writeGateMs: 50, connectTimeoutMs: 5000, requestTimeoutMs: 150 };

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const log = (level, message) => {
  process.stderr.write(`[shure-adtq] [${level}] ${message}\n`);
};

const env = (name) => process.env[name];
const envSlpPort = () => {
  const n = Number(env('SB_ADTQ_SLP_PORT'));
  return Number.isInteger(n) && n > 0 ? n : SLP_PORT;
};

// ---------------------------------------------------------------------------
// the simulator: a fake ADTQ on loopback, started on demand
// ---------------------------------------------------------------------------

let simulator = null;
let simulatorStarting = null;

const simulateWanted = (pluginConfig) =>
  pluginConfig?.simulate === true || env('SB_ADTQ_SIMULATE') === '1';

/** The running fake, for tests and the smoke check; null until simulation is on. */
export function getSimulator() {
  return simulator;
}

async function ensureSimulator() {
  if (simulator) return simulator;
  if (!simulatorStarting) {
    simulatorStarting = (async () => {
      const fake = new FakeAdtq({ uacn: 'ADTQ (simulated)' });
      await fake.listen();
      // one linked pack, so the pack alerts can be tried with no hardware
      await fake.addPack({ channel: 1, slot: 0, name: 'Sim pack', bars: 4, percent: 80, minutes: 300 });
      log('info', `simulated ADTQ listening on 127.0.0.1 (SLP ${fake.slpPort}, control ${fake.controlPort})`);
      simulator = fake;
      return fake;
    })().finally(() => {
      simulatorStarting = null;
    });
  }
  return simulatorStarting;
}

// a simulated AD8C beside it, on its own ports
let combinerSimulator = null;
let combinerSimulatorStarting = null;

/** The running AD8C fake; null until simulation is on. */
export function getCombinerSimulator() {
  return combinerSimulator;
}

async function ensureCombinerSimulator() {
  if (combinerSimulator) return combinerSimulator;
  combinerSimulatorStarting ??= (async () => {
    const fake = new FakeAdtq({ fctn: AD8C_MODEL, uacn: 'AD8C (simulated)' });
    await fake.listen();
    log('info', `simulated AD8C listening on 127.0.0.1 (SLP ${fake.slpPort}, control ${fake.controlPort})`);
    combinerSimulator = fake;
    return fake;
  })().finally(() => {
    combinerSimulatorStarting = null;
  });
  return combinerSimulatorStarting;
}

// a simulated AD610 with one ADXR on it, so the receiver card can be tried with no hardware
let gatewaySimulator = null;
let gatewaySimulatorStarting = null;

/** The running AD610 fake (with `.pack`, its ADXR); null until simulation is on. */
export function getGatewaySimulator() {
  return gatewaySimulator;
}

async function ensureGatewaySimulator() {
  if (gatewaySimulator) return gatewaySimulator;
  gatewaySimulatorStarting ??= (async () => {
    const gateway = new FakeGateway({ uacn: 'AD610 (simulated)' });
    await gateway.listen();
    const pack = new FakePlainDevice({ fctn: 'ADXR', uacn: 'ADXR G57', props: adxrDefaults({ deviceId: 'Sim pack', channelName: 'Mix 1' }) });
    await gateway.addPortable(pack);
    // the pack's RF and audio move a little, as a live one's would
    const i16 = (n) => { const b = Buffer.alloc(2); b.writeInt16BE(n, 0); return b; };
    const i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n, 0); return b; };
    const timer = setInterval(() => {
      const t = Date.now() / 900;
      pack.setRaw(0x02000812, i16(-650 + Math.round(Math.sin(t) * 60)));
      pack.setRaw(0x02000813, i16(-700 + Math.round(Math.cos(t) * 60)));
      pack.setRaw(0x02000117, i32(-30 + Math.round(Math.sin(t * 2) * 12)));
      pack.setRaw(0x02000119, i32(-32 + Math.round(Math.cos(t * 2) * 12)));
    }, 250);
    timer.unref?.();
    gateway.pack = pack;
    gateway.meterTimer = timer;
    log('info', `simulated AD610 listening on 127.0.0.1 (SLP ${gateway.slpPort}, control ${gateway.controlPort}); ADXR on ${pack.controlPort}`);
    gatewaySimulator = gateway;
    return gateway;
  })().finally(() => {
    gatewaySimulatorStarting = null;
  });
  return gatewaySimulatorStarting;
}

async function stopSimulator() {
  const fakes = [simulator, combinerSimulator, gatewaySimulator];
  simulator = null;
  combinerSimulator = null;
  if (gatewaySimulator?.meterTimer) clearInterval(gatewaySimulator.meterTimer);
  gatewaySimulator = null;
  for (const fake of fakes) if (fake) await fake.stop();
}

const simulatedDevice = (fake) => ({
  id: SIM_DEVICE_ID,
  name: 'ADTQ (simulated)',
  product: PRODUCT,
  transport: { kind: 'simulated', host: '127.0.0.1', port: fake.controlPort },
  config: { host: '127.0.0.1', slpPort: fake.slpPort, simulated: true },
});

// ---------------------------------------------------------------------------
// discovery
// ---------------------------------------------------------------------------

let browser = null;
let lastDiscoverAt = 0;

// the ADTQ and the two-channel ADTD speak the same map
const isAdtq = (reply) => /^adt[qd]$/i.test(reply.fctn ?? '');
// every rack this plugin serves: the transmitters and the AD8C combiner
const isOurs = (reply) => isAdtq(reply) || isAd8c(reply);
// what the browse keeps: the racks, and the ADXR receivers the access points advertise
const isListed = (reply) => isOurs(reply) || isAdxrAdvert(reply);

function ensureBrowser(pluginConfig) {
  const targets = parseAddressList(pluginConfig?.addresses);
  if (!browser) {
    browser = new SlpBrowser({
      targets,
      multicast: env('SB_ADTQ_NO_MULTICAST') !== '1',
      port: envSlpPort(),
      log,
      filter: isListed,
    });
    browser.on('found', (r) => log('info', `found ${r.fctn} "${r.uacn}" at ${r.ip}:${r.port} (${r.cidText})`));
    browser.on('lost', (r) => log('info', `lost ${r.fctn} "${r.uacn}" at ${r.ip}`));
  } else {
    browser.setTargets(targets);
  }
  browser.start();
  return browser;
}

let idleTimer = null;
const armIdleCheck = () => {
  if (idleTimer) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (!browser) return;
    if (Date.now() - lastDiscoverAt > BROWSE_IDLE_MS) browser.stop();
    else if (browser.running) armIdleCheck();
  }, BROWSE_IDLE_MS + 1000);
  idleTimer.unref?.();
};

export const discoveredDevice = (reply) => ({
  id: `${NET_ID_PREFIX}${reply.ip}`,
  // the model and band the unit advertises; the variant tag after them is not shown
  name: `${isAd8c(reply) ? AD8C_MODEL : describeUacn(reply.uacn).label ?? reply.fctn ?? 'ADTQ'} (${reply.ip})`,
  product: productFor(reply),
  // SoundBase 2.29 compares the optional transport.host with its own discovery
  // results. Seeing this same rack there would block Connect. The actual
  // address stays in config and the stable net: id, including on reopen.
  transport: { kind: 'network', port: reply.port },
  config: { host: reply.ip },
});

/** Offer one row per rack. Never choose between different racks at one IP. */
export function discoveredRacks(replies) {
  const byIp = new Map();
  for (const reply of replies) {
    if (!isOurs(reply) || !isIpv4(reply.ip)) continue;
    const previous = byIp.get(reply.ip);
    if (previous === undefined) {
      byIp.set(reply.ip, reply);
    } else if (
      !previous?.cidText ||
      previous.cidText !== reply.cidText ||
      productFor(previous) !== productFor(reply)
    ) {
      // Keep a conflict suppressed for this poll even if more replies arrive.
      byIp.set(reply.ip, null);
    }
  }
  return [...byIp.values()].filter(Boolean).map(discoveredDevice);
}

/**
 * An ADXR as discovery offers it: named by its component id, which stays with the pack when it
 * roams to another access point; the access point's address and the pack's port go in its
 * configuration. The portables share the access point's address, so none of them claims it as
 * its transport host.
 */
export const discoveredReceiver = (reply) => ({
  id: `${ADXR_ID_PREFIX}${reply.cid.toString('hex')}`,
  name: `${describeUacn(reply.uacn).label ?? 'ADXR'} (via ${reply.ip})`,
  product: PRODUCT_ADXR,
  transport: { kind: 'network', port: reply.port },
  config: { host: reply.ip, cid: reply.cidText },
});

/** One row per receiver heard, by component id. */
export function discoveredReceivers(replies) {
  const byCid = new Map();
  for (const reply of replies) {
    if (!isAdxrAdvert(reply) || !isIpv4(reply.ip) || !reply.cid) continue;
    byCid.set(reply.cid.toString('hex'), reply);
  }
  return [...byCid.values()].map(discoveredReceiver);
}

/**
 * What the SLP browse has heard from lately. Returns at once: the browse runs
 * in the background at its own cadence, and this is polled once a second.
 */
export async function discoverDevices(pluginConfig = {}) {
  lastDiscoverAt = Date.now();
  const found = [];
  if (simulateWanted(pluginConfig)) {
    found.push(simulatedDevice(await ensureSimulator()));
    const combiner = await ensureCombinerSimulator();
    found.push({
      id: SIM_AD8C_ID,
      name: 'AD8C (simulated)',
      product: PRODUCT_AD8C,
      transport: { kind: 'simulated', port: combiner.controlPort },
      config: { host: '127.0.0.1', slpPort: combiner.slpPort, simulated: true },
    });
    const gateway = await ensureGatewaySimulator();
    found.push({
      id: SIM_ADXR_ID,
      name: 'ADXR "Sim pack" (simulated)',
      product: PRODUCT_ADXR,
      transport: { kind: 'simulated', port: gateway.pack.controlPort },
      config: { host: '127.0.0.1', cid: gateway.pack.id, slpPort: gateway.slpPort, simulated: true },
    });
  } else if (simulator) {
    await stopSimulator();
  }
  if (env('SB_ADTQ_NO_DISCOVERY') === '1') return found;
  const b = ensureBrowser(pluginConfig);
  armIdleCheck();
  const heard = b.devices();
  return found.concat(discoveredRacks(heard), discoveredReceivers(heard));
}

/** Stops the background browse and the simulator (for tests and shutdown). */
export async function shutdownDiscovery() {
  browser?.stop();
  browser = null;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
  await stopSimulator();
}

// ---------------------------------------------------------------------------
// the monitoring adapter
// ---------------------------------------------------------------------------

/** The unit's address: `device.config.host`, else the `net:<ip>` id. */
export function resolveHost(device) {
  const configured = device?.config?.host;
  if (typeof configured === 'string' && configured.trim()) {
    const host = configured.trim();
    if (!isIpv4(host)) throw new Error(`"${host}" is not an IPv4 address; the ADTQ is addressed by IP`);
    return host;
  }
  const id = typeof device?.id === 'string' ? device.id : '';
  if (id.startsWith(NET_ID_PREFIX) && isIpv4(id.slice(NET_ID_PREFIX.length))) return id.slice(NET_ID_PREFIX.length);
  throw new Error('an ADTQ needs an IP address (the "IP address" field)');
}

// ChannelMonitoring 1.3: group is the RF object's index. The lead is the
// first audio mix on that carrier, which can be a different channel number.
// Require the preset and the driver's RF reads to agree. Equal frequencies
// alone do not mean that channels share a carrier.
export function carrierGroups(mode, channels, count) {
  if (!Number.isInteger(mode) || !Object.hasOwn(P.PRESET_NAMES, mode)) return null;
  const width = P.mixesPerCarrier(mode);
  const groups = {};
  for (let n = 1; n <= count; n++) {
    const group = P.carrierChannel(n, width);
    const lead = (group - 1) * width + 1;
    // A partial map could split an existing wideband assignment on a lost reply.
    if (channels[n]?.carrier !== group) return null;
    groups[n] = { group, lead };
  }
  return groups;
}

/** The sections of a transmitter's settings dialog, in order. */
const PROPERTY_GROUPS = Object.freeze([
  { id: 'rf', label: 'RF' },
  { id: 'audio', label: 'Audio' },
  { id: 'tone', label: 'Tone generator', collapsed: true },
  { id: 'showLink', label: 'ShowLink', collapsed: true },
  { id: 'unit', label: 'Unit' },
  ...N.NETWORK_GROUPS,
]);

const propertyDescriptors = (model, modeList, band, features = {}) => {
  // the band's span; holes and wideband limits are checked when a frequency is set
  const range = P.bandRangeKhz(band) ?? [FREQ_MIN_KHZ, FREQ_MAX_KHZ];
  const channel = (id, label, group, value, extra = {}) => ({
    id,
    scope: 'channel',
    access: 'readWrite',
    stateBinding: { key: id },
    value,
    label,
    ...(group ? { group } : {}),
    ...extra,
  });
  const unit = (id, label, path, value, extra = {}) => ({ id, scope: 'device', access: 'readWrite', stateBinding: { key: UNIT_KEY, path }, value, label, group: 'unit', ...extra });
  return [
    channel('channelName', 'Name', null, { type: 'string', maxLength: CHANNEL_NAME_MAX }),
    channel('frequency', 'Frequency', 'rf', {
      type: 'number',
      // the unit's own band
      min: range[0] / 1000,
      max: range[1] / 1000,
      step: FREQ_RASTER_KHZ / 1000,
      unit: 'MHz',
    }),
    channel('txPowerMode', 'RF power', 'rf', { type: 'enum', options: [...TX_POWER_MODES] }, { stateBinding: { key: TX_POWER_KEY } }),
    channel('mute', 'RF mute', 'rf', { type: 'boolean' }),
    // gain is the level in someone's ears, so the step is 1 dB and the limits are the unit's own
    channel('gain', 'Gain', 'audio', { type: 'number', min: P.GAIN_MIN_DB, max: P.GAIN_MAX_DB, step: 1, unit: 'dB' }),
    channel('audioMode', 'Audio mode', 'audio', { type: 'enum', options: [...AUDIO_MODES] }, { stateBinding: { key: 'audioModes', path: ['txMode'] } }),
    channel('inputSource', 'Input', 'audio', { type: 'enum', options: [...P.INPUT_SOURCES] }, { stateBinding: { key: INPUT_KEY, path: ['source'] } }),
    channel('analogSensitivity', 'Analog sensitivity', 'audio', { type: 'enum', options: [...P.ANALOG_SENSITIVITIES] }, { stateBinding: { key: INPUT_KEY, path: ['sensitivity'] } }),
    channel('toneLevel', 'Tone level', 'tone', { type: 'enum', options: ['Off', ...P.TONE_LEVELS_DB], unit: 'dB' }, { stateBinding: { key: TONE_KEY, path: ['level'] } }),
    channel('toneFrequency', 'Tone frequency', 'tone', { type: 'enum', options: [...P.TONE_FREQUENCIES_HZ], unit: 'Hz' }, { stateBinding: { key: TONE_KEY, path: ['frequency'] } }),
    // newer firmware only: left out for a unit that does not hold them
    ...(features.showLinkPreference ? [
      // which access points the channel's linked packs use: any (Open) or those with this ID, first
      // (Priority) or only (Strict). The packs leave ShowLink briefly to apply a change, so it is confirmed.
      channel('remotePreferredId', 'Preferred access point ID', 'showLink', P.preferredIdValue(), { stateBinding: { key: SHOWLINK_KEY, path: ['preferredId'] }, effects: ['communicationRestart'] }),
      channel('remoteAccessMode', 'Preferred access point mode', 'showLink', { type: 'enum', options: [...P.ACCESS_MODES] }, { stateBinding: { key: SHOWLINK_KEY, path: ['accessMode'] }, effects: ['communicationRestart'] }),
    ] : []),
    // identify: one channel flashes on the front panel; shown as the dialog's Identify button
    channel('identifyChannel', 'Identify', null, { type: 'boolean' }, { stateBinding: { key: IDENTIFY_KEY }, role: 'identify' }),
    // the unit's own settings
    { id: 'deviceName', scope: 'device', access: 'readWrite', stateBinding: { key: 'deviceName' }, value: { type: 'string', maxLength: P.DEVICE_NAME_MAX }, label: 'Device ID', group: 'unit' },
    // device-wide, written as the mode code; the unit restarts to apply a change and every
    // channel goes off air for the restart. The options are the presets this unit's band offers.
    unit('operationalPreset', 'Operational preset', ['operationalPreset'], { type: 'enum', options: P.presetMenu(model, modeList).map((p) => p.name) }, { effects: ['deviceRestart'] }),
    // device-wide: every receiver re-syncs
    { id: 'rfEncryption', scope: 'device', access: 'readWrite', stateBinding: { key: 'rfEncryption', path: ['enabled'] }, value: { type: 'boolean' }, label: 'Encryption', group: 'unit' },
    unit('fanMode', 'Fan', ['fanMode'], { type: 'enum', options: [...FAN_MODES] }),
    unit('panelLock', 'Panel lock', ['panelLock'], { type: 'boolean' }),
    unit('powerLock', 'Power lock', ['powerLock'], { type: 'boolean' }),
    ...(features.tpciServer ? [unit('tpciServer', 'Command strings (TPCI) server', ['tpciServer'], { type: 'boolean' })] : []),
    { id: 'identify', scope: 'device', access: 'readWrite', stateBinding: { key: UNIT_KEY, path: ['identify'] }, value: { type: 'boolean' }, label: 'Identify', role: 'identify' },
    // the network side: the control port, both Dante ports and the Dante device settings
    ...N.networkPropertyDescriptors(N.NETWORK_PROPS, NETWORK_KEY),
  ];
};

const badValue = (propertyId, expected) =>
  new HttpError(400, 'bad_value', `${propertyId} expects ${expected}`);

class AdtqMonitoringAdapter {
  constructor(device, pluginConfig = {}) {
    this.device = device;
    this.host = null;
    this.hostError = null;
    // the simulated unit is addressed by its id alone, so a host that re-adds
    // it with an empty config (as it does for any discovered device) still
    // lands on the fake rather than on a real SLP port
    this.simulated = device?.id === SIM_DEVICE_ID || device?.config?.simulated === true;
    if (this.simulated) {
      this.host = '127.0.0.1';
    } else {
      try {
        this.host = resolveHost(device);
      } catch (err) {
        this.hostError = err;
      }
    }
    this.slpPort = Number.isInteger(device?.config?.slpPort) ? device.config.slpPort : envSlpPort();
    // the product fixes the channel count the host expects; the unit's advert confirms it at open
    this.channels = channelsOfProduct(device?.product);
    const poll = Number(pluginConfig.pollIntervalMs);
    this.pollIntervalMs = isNum(poll) ? clamp(poll, MIN_POLL_MS, MAX_POLL_MS) : DEFAULT_POLL_MS;
    const meter = Number(pluginConfig.meterIntervalMs);
    this.meterIntervalMs = isNum(meter) ? clamp(meter, MIN_METER_MS, MAX_METER_MS) : DEFAULT_METER_MS;
    this.unit = null;
    this.identity = null;
    this.state = { channels: {}, device: {} };
    this.carrierGroups = null;
    this.reportedGroups = false;
    this.pollTimer = null;
    this.polling = null;
    this.meterTimer = null;
    this.metering = null;
    this.pushedMeters = {};
    this.meterLatest = {};
    this.metersArePushed = null;
    this.refreshCount = 0;
    // address settings edited in the dialog and not yet sent; see N.NetworkEdits
    this.networkEdits = new N.NetworkEdits();
    this.presetRevision = 0;
    this.ready = false;
    this.openError = null;
    // which kinds of alert are wanted, what they were last built from, and the linked packs
    this.alerts = alertSettings(pluginConfig);
    this.alertSources = null;
    this.packMonitor = null;
    this.lastWarnings = '';
    this.lastMeterPollAt = 0;
    this.closed = false;
    this.lastRefreshAt = 0;
    // assigned by the shell before open()
    this.onState = null;
    this.onWarnings = null;
    this.onFatal = null;
  }

  log(level, message) {
    log(level, `[${this.device.id}] ${message}`);
  }

  async open() {
    try {
      const info = await this.openRack();
      if (this.ready && !this.closed && !this.simulated) {
        this.onState?.('sessionHealth', {
          status: 'healthy', reason: 'Rack session established', lastInboundAt: Date.now(),
        });
      }
      return info;
    } catch (err) {
      // A failed handshake can still leave a timer or socket open.
      await this.close();
      throw err;
    }
  }

  async openRack() {
    if (this.hostError) throw this.hostError;
    if (this.simulated) this.slpPort = (await ensureSimulator()).slpPort;
    const unit = new AdtqDevice({
      host: this.host,
      slpPort: this.slpPort,
      multicast: !this.simulated && env('SB_ADTQ_NO_MULTICAST') !== '1',
      unicastSlp: this.simulated,
      session: this.simulated ? SIMULATED_SESSION : {},
      channels: this.channels,
      // the browse that found the unit knows its port and CID; no second SLP round per device
      lookup: this.simulated
        ? null
        : this.recoveryLookup ?? ((host) => (browser?.running ? browser.lookup(host) : null)),
      log: (level, message) => this.log(level, message),
    });
    unit.on('change', (change) => this.applyChange(change));
    unit.on('meter', ({ channel, key, value }) => {
      if (channel > this.channels) return;
      // the unit sends a side only when it has something to say; a channel that moved is
      // reported whole, from the last value of each side
      const latest = (this.meterLatest[channel] ??= {});
      latest[key] = value;
      this.pushedMeters[channel] = latest;
    });
    let why = null;
    unit.on('dropped', () => this.fatal(new Error(`the control session with the ADTQ at ${this.host} dropped${why ? ` (${why})` : ''}`)));
    unit.on('leaving', () => this.fatal(new Error(`the ADTQ at ${this.host} left the session`)));
    unit.on('error', (err) => {
      why = err?.message || String(err);
      this.log('warn', `session: ${why}`);
    });
    this.unit = unit;
    this.identity = await unit.connect();
    if (this.openError) throw this.openError;
    if (channelsFor(this.identity.model) !== this.channels) {
      this.log('warn', `${this.host} advertises as ${this.identity.model} (${channelsFor(this.identity.model)} channels) but was added as a ${this.channels}-channel product; remove it and add it again`);
    }
    if (this.closed) {
      await unit.close();
      throw new Error('closed while connecting');
    }
    this.onState?.('deviceName', this.identity.label ?? this.identity.model ?? 'ADTQ');
    this.onState?.('connection', { connected: true, since: new Date().toISOString() });
    // before the first refresh: the newer settings are read only from a unit that holds them
    const features = await unit.probeFeatures();
    const held = Object.keys(features).filter((k) => features[k]);
    this.log('info', `${this.host}: ${held.length ? `newer settings held: ${held.join(', ')}` : 'none of the newer settings (ShowLink preference, TPCI switch) on this firmware'}`);
    unit.subscribeMeters();
    await this.refresh({ initial: true });
    if (this.openError) throw this.openError;
    if (this.closed || !unit.connected) throw new Error('rack disconnected during initial refresh');
    this.ready = true;
    this.pollTimer = setInterval(() => this.refresh().catch(() => {}), this.pollIntervalMs);
    this.pollTimer.unref?.();
    this.meterTimer = setInterval(() => this.pollMeters().catch(() => {}), this.meterIntervalMs);
    this.meterTimer.unref?.();
    return {
      channelCount: this.channels,
      properties: propertyDescriptors(this.identity.model, this.state.device.rfModeList, this.unit?.band, this.unit?.features),
      // the ShowLink section only where it has something in it
      propertyGroups: PROPERTY_GROUPS.filter((g) => g.id !== 'showLink' || this.unit?.features?.showLinkPreference).map((g) => ({ ...g })),
      identity: { model: this.identity.model ?? 'ADTQ', firmware: null },
    };
  }

  async close() {
    this.closed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.meterTimer) clearInterval(this.meterTimer);
    this.meterTimer = null;
    const unit = this.unit;
    this.unit = null;
    const packs = this.packMonitor;
    this.packMonitor = null;
    if (packs) await packs.close();
    if (unit) await unit.close();
  }

  fatal(err) {
    if (this.closed) return;
    if (!this.ready) {
      this.openError = err;
      return;
    }
    this.log('error', err.message);
    this.onFatal?.(err);
  }

  // -- state --------------------------------------------------------------------------------

  /**
   * Reads what the enabled alerts are built from, and keeps the pack monitor told which packs
   * are linked and online. The pack monitor works in the background: a pack over ShowLink can
   * take seconds to join, and the settings refresh does not wait for it.
   */
  async refreshAlerts() {
    if (!Object.values(this.alerts).some(Boolean)) return;
    const { sources } = await this.unit.readAlertSources(this.alerts, { scanLinks: this.refreshCount % NETWORK_REFRESH_EVERY === 1 });
    if (this.closed) return;
    this.alertSources = sources;
    if (!this.alerts.packBattery) return;
    const online = [];
    for (const ch of Object.values(sources.channels)) for (const link of ch.links) if (link.online === true) online.push({ cid: link.cid, name: link.name });
    if (!online.length && !this.packMonitor) return;
    const Reader = this.simulated ? PackMonitor : LinkedBatteries;
    this.packMonitor ??= new Reader({
      find: (cid) => this.findPack(cid),
      session: this.simulated ? { ...SIMULATED_SESSION, slpPort: this.slpPort, multicast: false, unicastSlp: true } : { slpPort: this.slpPort },
      log: (level, message) => this.log(level, message),
    });
    this.packMonitor.sync(online).catch(() => {});
  }

  /**
   * Sends a port's edited address settings: the static fields, then the mode. Reads the network
   * block again afterwards, when the unit is still there to ask.
   */
  async applyNetworkEdits(port) {
    const unit = this.unit;
    const { sent, failed } = await this.networkEdits.apply(port, (id, value) => unit.setNetworkProperty(id, value));
    if (failed) this.log('warn', `${this.host}: the unit did not take ${failed}; the remaining ${port} network changes were not sent`);
    else if (sent.length) this.log('info', `${this.host}: ${port} network settings applied (${sent.map((s) => s.id).join(', ')})${port === 'control' ? '; if the unit moved to another address this session drops and discovery finds it again' : ''}`);
    if (!unit.connected) return;
    const { network } = await unit.readNetwork().catch(() => ({ network: {} }));
    for (const [k, v] of Object.entries(network)) if (v !== null) this.state.device[k] = v;
  }

  /** Where a linked pack answers: the standing browse if it has heard it, else one SLP round. */
  async findPack(cidHex) {
    if (this.simulated) return getSimulator()?.packEndpoint?.(cidHex) ?? null;
    const known = browser?.running ? browser.lookupCid(cidHex) : null;
    if (known) return known;
    const found = await slpDiscover({ multicast: env('SB_ADTQ_NO_MULTICAST') !== '1', port: this.slpPort, timeoutMs: 1500, log: () => {} });
    return found.find((r) => r.cid?.toString('hex') === cidHex) ?? null;
  }

  /** Re-reads every channel and the device; reports what changed. */
  async refresh({ initial = false } = {}) {
    if (this.polling) return this.polling;
    if (!this.unit?.connected) return null;
    this.polling = (async () => {
      const revision = this.presetRevision;
      const all = await this.unit.readAll();
      if (this.closed) return;
      // the network block: at open, then only now and then (its changes arrive as EVENTs)
      if (this.refreshCount % NETWORK_REFRESH_EVERY === 0 && all.unanswered < all.asked) {
        const { network } = await this.unit.readNetwork();
        if (this.closed) return;
        for (const [k, v] of Object.entries(network)) if (v !== null) this.state.device[k] = v;
      }
      this.refreshCount += 1;
      if (all.unanswered === all.asked) {
        // nothing at all came back: one more cheap probe, then call it dead
        const probe = await this.unit.readChannels([1]);
        if (probe.unanswered === probe.asked) {
          this.fatal(new Error(`the ADTQ at ${this.host} stopped answering`));
          return;
        }
      }
      await this.refreshAlerts().catch((err) => this.log('debug', `alerts: ${err?.message || err}`));
      // A preset event can arrive while the old channel map is still in flight.
      if (this.closed || revision !== this.presetRevision) return;
      this.lastRefreshAt = Date.now();
      for (const [n, props] of Object.entries(all.channels)) this.mergeChannel(Number(n), props);
      for (const [k, v] of Object.entries(all.device)) if (v !== null) this.state.device[k] = v;
      const mode = all.device.rfModeCode ?? this.unit?.rfModeCode;
      this.carrierGroups = carrierGroups(mode, all.channels, this.channels);
      this.emitAll();
      const warnings = [];
      if (all.unanswered > 0) {
        warnings.push({
          id: 'unanswered-reads',
          severity: all.unanswered > all.asked / 4 ? 'warning' : 'info',
          message:
            `${all.unanswered} of ${all.asked} property reads went unanswered on the last refresh. ` +
            'The network between this machine and the ADTQ is dropping packets; values shown may be stale.',
        });
      }
      const carried = P.mixesInPreset(all.device.rfModeCode ?? this.unit?.rfModeCode);
      if (carried && carried > this.channels) {
        warnings.push({
          id: 'hidden-mixes',
          severity: 'info',
          message:
            `The unit's preset carries ${carried} mixes; only mixes 1-${this.channels} (the first carrier) are shown and controllable here.`,
        });
      }
      warnings.push(...buildAlerts({
        sources: this.alertSources,
        state: this.state,
        batteries: this.packMonitor?.batteries(),
        settings: this.alerts,
        unit: this.state.device.name ? `"${this.state.device.name}"` : `The ${this.identity?.model ?? 'transmitter'}`,
      }));
      // the complete current set, and only when it changes
      const key = JSON.stringify(warnings);
      if (key !== this.lastWarnings) {
        this.lastWarnings = key;
        this.onWarnings?.(warnings);
      }
      if (initial) this.log('info', `${this.identity.name ?? this.host}: ${all.asked - all.unanswered}/${all.asked} properties read`);
    })().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  /**
   * One meter tick: the left/right audio level of every channel as the
   * contract's `meters` reading (`af`, `afR`, in dB), and the panel's 7-dot
   * meters as the extension key `x.shure-adtq.afDots` (`{ left, right }`, each
   * `{ bar, peak }` in dots). Channels that did not answer this tick are left
   * out rather than repeated stale. A tick still in flight when the next is
   * due is left to finish; the next fires on the timer after it.
   */
  async pollMeters() {
    if (this.metering || this.closed || !this.unit?.connected) return this.metering;
    const pushed = this.unit.metersPushed();
    if (pushed !== this.metersArePushed) {
      this.metersArePushed = pushed;
      this.log('info', pushed
        ? `${this.host}: audio meters are pushed by the unit; not polling them`
        : `${this.host}: the unit is pushing no audio meters; reading them every ${Math.max(this.meterIntervalMs, METER_POLL_FLOOR_MS)} ms`);
    }
    if (pushed) {
      // what the unit sent since the last tick; nothing was asked for
      const channels = this.pushedMeters;
      this.pushedMeters = {};
      this.reportMeters(channels);
      return null;
    }
    if (Date.now() - this.lastMeterPollAt < Math.max(this.meterIntervalMs, METER_POLL_FLOOR_MS)) return null;
    this.lastMeterPollAt = Date.now();
    this.metering = (async () => {
      const { channels } = await this.unit.readMeters();
      if (this.closed) return;
      this.reportMeters(channels);
    })().finally(() => {
      this.metering = null;
    });
    return this.metering;
  }

  /** Reports `{ n: { afDb, afRDb, afDots, afRDots } }`; a field that is null or absent is left out. */
  reportMeters(channels) {
    const out = {};
    const dots = {};
    for (const [n, m] of Object.entries(channels)) {
      const reading = {};
      if (m.afDb != null) reading.af = m.afDb;
      if (m.afRDb != null) reading.afR = m.afRDb;
      if (Object.keys(reading).length) out[n] = reading;
      const d = {};
      if (m.afDots) d.left = m.afDots;
      if (m.afRDots) d.right = m.afRDots;
      if (Object.keys(d).length) dots[n] = d;
    }
    if (Object.keys(out).length) this.onState?.('meters', { timestamp: Date.now(), channels: out });
    if (Object.keys(dots).length) this.onState?.(AF_DOTS_KEY, { channels: dots });
  }

  mergeChannel(n, props) {
    const ch = (this.state.channels[n] ??= { index: n });
    for (const [key, value] of Object.entries(props)) if (value !== null) ch[key] = value;
  }

  invalidateCarriers() {
    this.presetRevision++;
    this.carrierGroups = null;
  }

  /** An EVENT the unit pushed: someone changed it on the panel or from another controller. */
  applyChange({ channel, key, value }) {
    if (this.closed) return;
    if (channel === null) {
      if (key === 'rfModeCode' && value != null && value !== this.state.device.rfModeCode) {
        this.invalidateCarriers();
      }
      if (value !== null) this.state.device[key] = value;
    } else {
      this.mergeChannel(channel, { [key]: value });
    }
    this.emitAll();
  }

  channelMap(pick) {
    const channels = {};
    for (const [n, ch] of Object.entries(this.state.channels)) {
      const v = pick(ch);
      if (v !== undefined && v !== null) channels[n] = v;
    }
    return { channels };
  }

  /** Every key, from the cache; the shell drops the ones that did not change. */
  emitAll() {
    const emit = (key, value) => this.onState?.(key, value);
    if (this.carrierGroups || this.reportedGroups) {
      emit('carrierGroup', { channels: this.carrierGroups ?? {} });
      this.reportedGroups = true;
    }
    emit('channelName', this.channelMap((ch) => ch.name));
    emit(CARRIER_KEY, this.channelMap((ch) => (ch.carrier == null ? undefined : { channel: ch.carrier, name: ch.carrierName ?? undefined, shared: ch.carrier !== ch.index })));
    emit('frequency', this.channelMap((ch) => ch.frequencyMhz));
    emit('groupChannel', this.channelMap((ch) => ch.groupChannel));
    emit('mute', this.channelMap((ch) => ch.muted));
    emit('rfState', this.channelMap((ch) => (typeof ch.muted === 'boolean' ? !ch.muted : undefined)));
    emit('gain', this.channelMap((ch) => ch.gainDb));
    emit('audioModes', this.channelMap((ch) => (ch.audioMode ? { txMode: ch.audioMode } : undefined)));
    emit(TX_POWER_KEY, this.channelMap((ch) => ch.txPowerMode));
    const enc = this.state.device.encryption;
    if (enc) emit('rfEncryption', { mode: enc, enabled: enc === 'On' });
    emit(INPUT_KEY, this.channelMap((ch) => (ch.inputSource == null && ch.analogSensitivity == null ? undefined : { source: ch.inputSource ?? undefined, sensitivity: ch.analogSensitivity ?? undefined })));
    emit(TONE_KEY, this.channelMap((ch) => (ch.toneLevelDb == null && ch.toneFreqHz == null ? undefined : { level: P.toneLevelLabel(ch.toneLevelDb) ?? undefined, frequency: ch.toneFreqHz ?? undefined })));
    emit(IDENTIFY_KEY, this.channelMap((ch) => ch.identify));
    if (this.unit?.features?.showLinkPreference) emit(SHOWLINK_KEY, this.channelMap((ch) => (ch.remotePreferredId == null && ch.remoteAccessMode == null ? undefined : { preferredId: ch.remotePreferredId ?? undefined, accessMode: ch.remoteAccessMode ?? undefined })));
    const dev = this.state.device;
    const network = N.networkState(dev);
    if (network) emit(NETWORK_KEY, this.networkEdits.decorate(network));
    if (dev.name) emit('deviceName', dev.name);
    if (dev.model || dev.band || dev.fanAlwaysOn != null) {
      emit(UNIT_KEY, {
        model: dev.model, serial: dev.serial, band: dev.band, uptime: dev.uptime, deviceId: dev.name,
        fanMode: fanModeOf(dev.fanAlwaysOn), powerLock: dev.powerLock, panelLock: dev.panelLock, identify: dev.identify ?? undefined,
        tpciServer: dev.tpciServer ?? undefined,
        operationalPreset: P.presetName(dev.model, dev.rfModeList, dev.rfModeCode) ?? undefined,
        rfPower: dev.rfPowerTable && dev.rfModeCode != null ? dev.rfPowerTable[String(dev.rfModeCode)] : undefined,
      });
    }
  }

  // -- PropertyControl ------------------------------------------------------------------------

  async setProperty({ propertyId, channelIndex, value }) {
    const unit = this.unit;
    if (!unit?.connected)
      throw new HttpError(503, 'device_unavailable', `no live session with the ADTQ at ${this.host}`);
    const perChannel = ['mute', 'txPowerMode', 'audioMode', 'frequency', 'channelName', 'toneLevel', 'toneFrequency', 'gain', 'inputSource', 'analogSensitivity', 'remotePreferredId', 'remoteAccessMode'];
    if (perChannel.includes(propertyId)) {
      if (!Number.isInteger(channelIndex) || channelIndex < 1 || channelIndex > this.channels) {
        throw new HttpError(400, 'unknown_channel', `${propertyId} is per channel; channelIndex must be 1..${this.channels}`);
      }
    }
    // in a wideband preset the RF side of a mix is its carrier channel's
    const rfChannel = this.state.channels[channelIndex]?.carrier ?? channelIndex;
    let result;
    let key;
    switch (propertyId) {
      case 'mute':
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        result = await unit.setMute(rfChannel, value);
        key = 'muted';
        break;
      case 'txPowerMode':
        if (typeof value !== 'string' || !TX_POWER_MODES.some((m) => m.toLowerCase() === value.toLowerCase()))
          throw badValue(propertyId, `one of ${TX_POWER_MODES.join(', ')}`);
        result = await unit.setTxPowerMode(rfChannel, value);
        key = 'txPowerMode';
        break;
      case 'audioMode':
        if (typeof value !== 'string' || !AUDIO_MODES.some((m) => m === value.toLowerCase().split(/\s+/)[0]))
          throw badValue(propertyId, `one of ${AUDIO_MODES.join(', ')}`);
        result = await unit.setAudioMode(channelIndex, value);
        key = 'audioMode';
        break;
      case 'frequency': {
        if (!isNum(value)) throw badValue(propertyId, 'a number in MHz');
        const carrier = this.carrierGroups?.[channelIndex];
        if (!carrier || carrier.group !== rfChannel)
          throw new HttpError(409, 'carrier_unknown', 'Wait for the transmitter to report its operating mode and carrier.');
        if (channelIndex !== carrier.lead)
          throw new HttpError(409, 'shared_carrier', `Set this shared frequency on channel ${carrier.lead}.`);
        const reason = unit.untunableReason(value);
        if (reason) throw new HttpError(400, 'bad_value', reason);
        result = await unit.setFrequencyMhz(rfChannel, value);
        key = 'frequencyMhz';
        break;
      }
      case 'channelName':
        // said back to the caller rather than quietly changed: the name that lands is the name asked for
        if (typeof value !== 'string' || !value.trim() || value.length > CHANNEL_NAME_MAX || /[^\x20-\x7e]/.test(value) || /[{}|]/.test(value))
          throw badValue(propertyId, `1-${CHANNEL_NAME_MAX} printable ASCII characters, none of { } |`);
        result = await unit.setChannelName(channelIndex, value);
        key = 'name';
        break;
      case 'toneLevel':
        if (!(value === 'Off' || P.TONE_LEVELS_DB.includes(Number(value)))) throw badValue(propertyId, `Off or one of ${P.TONE_LEVELS_DB.join(', ')} dB`);
        result = await unit.setToneLevel(channelIndex, value);
        key = 'toneLevelDb';
        result = { ...result, value: result.value === 'Off' ? P.TONE_OFF_DB : result.value };
        break;
      case 'toneFrequency':
        if (!P.TONE_FREQUENCIES_HZ.includes(Number(value))) throw badValue(propertyId, `${P.TONE_FREQUENCIES_HZ.join(' or ')} Hz`);
        value = Number(value);
        result = await unit.setToneFrequencyHz(channelIndex, value);
        key = 'toneFreqHz';
        break;
      case 'deviceName':
        if (typeof value !== 'string' || !P.DEVICE_NAME_PATTERN.test(value)) throw badValue(propertyId, `1-${P.DEVICE_NAME_MAX} printable ASCII characters, none of { } |`);
        result = await unit.setDeviceName(value);
        key = 'name';
        break;
      case 'fanMode':
        if (!FAN_MODES.includes(value)) throw badValue(propertyId, `one of ${FAN_MODES.join(', ')}`);
        result = await unit.setFanAlwaysOn(value === FAN_MODES[1]);
        key = 'fanAlwaysOn';
        break;
      case 'powerLock':
      case 'panelLock':
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        result = propertyId === 'powerLock' ? await unit.setPowerLock(value) : await unit.setPanelLock(value);
        key = propertyId;
        break;
      case 'operationalPreset': {
        const menu = P.presetMenu(this.identity?.model, this.state.device.rfModeList);
        const code = P.presetCode(this.identity?.model, this.state.device.rfModeList, value);
        if (code === null) throw badValue(propertyId, `one of ${menu.map((p) => p.name).join(' | ')}`);
        result = await unit.setOperationalPreset(code);
        if (result.restarting || (result.value != null && result.value !== this.state.device.rfModeCode)) {
          this.invalidateCarriers();
        }
        if (result.restarting) this.log('info', `${this.host}: operational preset set to ${JSON.stringify(value)}; the unit is restarting to apply it and the session will drop until it is back`);
        key = 'rfModeCode';
        break;
      }
      case 'inputSource':
        if (!P.INPUT_SOURCES.includes(value)) throw badValue(propertyId, `one of ${P.INPUT_SOURCES.join(', ')}`);
        result = await unit.setInputSource(channelIndex, value);
        key = 'inputSource';
        break;
      case 'analogSensitivity':
        if (!P.ANALOG_SENSITIVITIES.includes(value)) throw badValue(propertyId, `one of ${P.ANALOG_SENSITIVITIES.join(', ')}`);
        result = await unit.setAnalogSensitivity(channelIndex, value);
        key = 'analogSensitivity';
        break;
      case 'gain':
        if (!isNum(value) || value < P.GAIN_MIN_DB || value > P.GAIN_MAX_DB) throw badValue(propertyId, `${P.GAIN_MIN_DB}..${P.GAIN_MAX_DB} dB`);
        result = await unit.setGainDb(channelIndex, value);
        key = 'gainDb';
        break;
      case 'remotePreferredId':
      case 'remoteAccessMode':
        if (!unit.features?.showLinkPreference) throw new HttpError(400, 'unknown_property', `this unit's firmware has no ${propertyId}`);
        if (propertyId === 'remotePreferredId') {
          if (!Number.isInteger(value) || value < 0 || value > P.PREFERRED_ID_MAX) throw badValue(propertyId, `a whole number 0..${P.PREFERRED_ID_MAX}`);
          result = await unit.setRemotePreferredId(channelIndex, value);
        } else {
          if (!P.ACCESS_MODES.includes(value)) throw badValue(propertyId, `one of ${P.ACCESS_MODES.join(', ')}`);
          result = await unit.setRemoteAccessMode(channelIndex, value);
        }
        key = propertyId;
        break;
      case 'tpciServer':
        if (!unit.features?.tpciServer) throw new HttpError(400, 'unknown_property', `this unit's firmware has no ${propertyId}`);
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        result = await unit.setTpciServer(value);
        key = 'tpciServer';
        break;
      case 'rfEncryption':
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        result = await unit.setEncryption(value);
        key = 'encryption';
        break;
      case 'identify':
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        result = await unit.setIdentify(value);
        key = 'identify';
        break;
      case 'identifyChannel':
        if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
        result = await unit.setChannelIdentify(channelIndex, value);
        key = 'identify';
        break;
      default: {
        if (this.networkEdits.stages(propertyId)) {
          // held until the port's Apply: nothing is sent to the unit yet
          const reason = this.networkEdits.error(propertyId, value);
          if (reason) throw badValue(propertyId, reason);
          this.networkEdits.stage(propertyId, value);
          this.emitAll();
          return;
        }
        const applyPort = this.networkEdits.applyPort(propertyId);
        if (applyPort) {
          if (typeof value !== 'boolean') throw badValue(propertyId, 'true or false');
          if (value) await this.applyNetworkEdits(applyPort);
          this.emitAll();
          return;
        }
        const net = N.NETWORK_PROP_BY_ID.get(propertyId);
        if (!net) throw new HttpError(400, 'unknown_property', `No property ${propertyId} on ${PRODUCT}`);
        const bad = N.networkValueError(net, value);
        if (bad) throw badValue(propertyId, bad);
        result = await unit.setNetworkProperty(propertyId, value);
        key = net.key;
        if (result.value === null && net.path[0] === 'control') this.log('info', `${this.host}: ${propertyId} set to ${JSON.stringify(value)}; the unit may have moved to another address, in which case this session drops and the unit is found again by discovery`);
      }
    }
    if (result.refused) {
      this.log('warn', `${propertyId} on channel ${channelIndex}: the unit refused ${JSON.stringify(value)} (SET_FAIL ${result.refused})`);
    }
    if (result.value === null) {
      this.log('warn', `${propertyId} on channel ${channelIndex}: no read-back from the unit; state unconfirmed`);
      return;
    }
    if (!result.ok && !result.refused) {
      this.log('warn', `${propertyId} on channel ${channelIndex}: the unit did not take ${JSON.stringify(value)}; it reads ${JSON.stringify(result.value)}`);
    }
    // the device is the truth: report what it holds, whether or not that is what was asked
    if (DEVICE_PROPERTIES.has(propertyId)) this.state.device[key] = result.value;
    else if (['muted', 'txPowerMode', 'frequencyMhz'].includes(key)) {
      // every mix on that carrier shares the value
      for (const [n, ch] of Object.entries(this.state.channels)) if ((ch.carrier ?? Number(n)) === rfChannel) this.mergeChannel(Number(n), { [key]: result.value });
    } else this.mergeChannel(channelIndex, { [key]: result.value });
    this.emitAll();
  }
}

/** The AD8C's adapter, with the same addressing, simulator and discovery plumbing as the transmitters'. */
function createCombinerAdapter(device, pluginConfig = {}) {
  const simulated = device?.id === SIM_AD8C_ID || device?.config?.simulated === true;
  let host = '127.0.0.1';
  let hostError = null;
  if (!simulated) {
    try {
      host = resolveHost(device);
    } catch (err) {
      hostError = err;
    }
  }
  const poll = Number(pluginConfig.pollIntervalMs);
  const adapter = new Ad8cMonitoringAdapter(device, {
    host,
    hostError,
    slpPort: Number.isInteger(device?.config?.slpPort) ? device.config.slpPort : envSlpPort(),
    simulated,
    session: simulated ? SIMULATED_SESSION : {},
    multicast: !simulated && env('SB_ADTQ_NO_MULTICAST') !== '1',
    lookup: simulated ? null : (h) => (browser?.running ? browser.lookup(h) : null),
    pollIntervalMs: isNum(poll) ? clamp(poll, MIN_POLL_MS, MAX_POLL_MS) : DEFAULT_POLL_MS,
    alerts: alertSettings(pluginConfig),
    log: (level, message) => log(level, `[${device?.id ?? 'ad8c'}] ${message}`),
  });
  if (simulated) {
    // the simulator starts on demand, and its SLP port is only known then
    const openUnit = adapter.openUnit.bind(adapter);
    adapter.openUnit = async () => {
      adapter.slpPort = (await ensureCombinerSimulator()).slpPort;
      return openUnit();
    };
  }
  return adapter;
}

/** The receiver's component id: from its configuration, else from the `adxr:<id>` discovery id. */
export function receiverCid(device) {
  const configured = String(device?.config?.cid ?? '').replace(/[^0-9a-f]/gi, '').toLowerCase();
  if (configured.length === 32) return configured;
  const id = typeof device?.id === 'string' ? device.id : '';
  if (id.startsWith(ADXR_ID_PREFIX) && /^[0-9a-f]{32}$/.test(id.slice(ADXR_ID_PREFIX.length))) return id.slice(ADXR_ID_PREFIX.length);
  return null;
}

/** Where the browse last heard a receiver, waiting a little for a browse that is only starting. */
async function receiverRoute(cidHex, pluginConfig) {
  const b = ensureBrowser(pluginConfig);
  for (let i = 0; i < 30; i += 1) {
    const hit = b.lookupCid(cidHex, 60_000);
    if (hit) return hit;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return null;
}

function createReceiverAdapter(device, pluginConfig = {}) {
  const simulated = device?.id === SIM_ADXR_ID || device?.config?.simulated === true;
  let host = '127.0.0.1';
  let hostError = null;
  if (!simulated) {
    const configured = String(device?.config?.host ?? '').trim();
    if (!configured) hostError = new Error('an ADXR needs the address of its access point (the "IP address" field); discovery fills it in');
    else if (!isIpv4(configured)) hostError = new Error(`"${configured}" is not an IPv4 address; the access point is addressed by IP`);
    else host = configured;
  }
  const poll = Number(pluginConfig.pollIntervalMs);
  const meter = Number(pluginConfig.meterIntervalMs);
  const adapter = new AdxrMonitoringAdapter(device, {
    host,
    hostError,
    port: Number.isInteger(device?.transport?.port) ? device.transport.port : null,
    cid: receiverCid(device),
    slpPort: Number.isInteger(device?.config?.slpPort) ? device.config.slpPort : envSlpPort(),
    simulated,
    session: simulated ? SIMULATED_SESSION : {},
    multicast: !simulated && env('SB_ADTQ_NO_MULTICAST') !== '1',
    lookup: simulated ? null : (cid) => receiverRoute(cid, pluginConfig),
    pollIntervalMs: isNum(poll) ? clamp(poll, MIN_POLL_MS, MAX_POLL_MS) : DEFAULT_POLL_MS,
    meterIntervalMs: isNum(meter) ? clamp(meter, MIN_METER_MS, MAX_METER_MS) : DEFAULT_METER_MS,
    alerts: alertSettings(pluginConfig),
    log: (level, message) => log(level, `[${device?.id ?? 'adxr'}] ${message}`),
  });
  if (simulated) {
    // the simulator starts on demand, and the pack's port is only known then
    const openUnit = adapter.openUnit.bind(adapter);
    adapter.openUnit = async () => {
      const gateway = await ensureGatewaySimulator();
      adapter.slpPort = gateway.slpPort;
      adapter.port = gateway.pack.controlPort;
      adapter.cid = gateway.pack.id;
      return openUnit();
    };
  }
  return adapter;
}

export function createMonitoringAdapter(device, pluginConfig) {
  if (device?.product === PRODUCT_ADXR) return createReceiverAdapter(device, pluginConfig);
  if (device?.product === PRODUCT_AD8C) return createCombinerAdapter(device, pluginConfig);
  return new AdtqMonitoringAdapter(device, pluginConfig);
}

export function bindRackRecovery(runtime, options) {
  return attachRackRecovery(runtime, { isAdtq: isOurs, productFor, getBrowser: () => browser }, options);
}
