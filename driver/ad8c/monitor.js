// The AD8C on the SoundBase contract: one card for the unit, showing its eight inputs, its
// outputs and its faults, with the combiner mode, the port modes and the unit's settings
// writable. State is rebuilt from the unit on a timer and updated at once by what it pushes.

import { HttpError } from '@soundbase/plugin-shell';
import { Ad8cDevice, CONTROL_NETWORK_PROPS } from './device.js';
import {
  PORT_COUNT, PORT_MODES, PORT_MODE_IDS, UNIT_PROPS, UNIT_PROP_BY_ID, portModeId, valueDescriptor, valueError,
} from './properties.js';
import * as N from '../adtq/network.js';

/** Per card (channel 1): the inputs, outputs, mode and fault flags. */
export const COMBINER_KEY = 'x.shure-adtq.combiner';
/** The unit as a whole: model, serial, uptime and its panel settings. */
export const COMBINER_UNIT_KEY = 'x.shure-adtq.unit';
const NETWORK_REFRESH_EVERY = 12;

/** How the card names the two combiner modes. */
const CARD_MODES = Object.freeze({ '4 to 1': '2\u00d74:1', '8 to 1': '8:1' });

/** The sections of the settings dialog, in order. */
export const COMBINER_GROUPS = Object.freeze([
  { id: 'combiner', label: 'Combiner' },
  { id: 'unit', label: 'Unit' },
  N.NETWORK_GROUPS[0],
  // shown only with advanced settings on: the unit offers Auto and Override per input and
  // nothing more is known about them
  { id: 'inputModes', label: 'Input modes', advanced: true, collapsed: true },
]);

const LABELS = Object.freeze({
  deviceName: 'Device ID', fanMode: 'Fan', powerLock: 'Power lock', panelLock: 'Panel lock',
  frontPanelBrightness: 'Display brightness', frontPanelOrientation: 'Display orientation', displaySleep: 'Display sleep',
});

/**
 * The properties a host can set, as PropertyControl descriptors. Everything but the card's name
 * is a setting of the unit, bound to device-scoped state: a device property bound to the card's
 * channel-scoped key has no value the host can find.
 */
export function combinerProperties() {
  const device = (id, key, path, value, extra = {}) => ({ id, scope: 'device', access: 'readWrite', stateBinding: { key, path }, value, ...extra });
  return [
    // the card's own name is the unit's name
    { id: 'channelName', scope: 'channel', access: 'readWrite', stateBinding: { key: 'channelName' }, value: { type: 'string', maxLength: 31 }, label: 'Name' },
    device('combinerMode', COMBINER_UNIT_KEY, ['combinerMode'], valueDescriptor(UNIT_PROP_BY_ID.get('combinerMode')), { label: 'Combiner mode', group: 'combiner' }),
    ...PORT_MODE_IDS.map((id, i) => device(id, COMBINER_UNIT_KEY, [id], { type: 'enum', options: Object.values(PORT_MODES) }, { label: `Input ${i + 1} mode`, group: 'inputModes' })),
    { id: 'deviceName', scope: 'device', access: 'readWrite', stateBinding: { key: 'deviceName' }, value: { type: 'string', maxLength: 31 }, label: LABELS.deviceName, group: 'unit' },
    // shown as the dialog's Identify button, not as a row
    device('identify', COMBINER_UNIT_KEY, ['identify'], { type: 'boolean' }, { label: 'Identify', role: 'identify' }),
    ...['fanMode', 'powerLock', 'panelLock', 'frontPanelBrightness', 'frontPanelOrientation', 'displaySleep'].map((id) => {
      const prop = UNIT_PROP_BY_ID.get(id);
      return device(id, COMBINER_UNIT_KEY, [prop.key], valueDescriptor(prop), { label: LABELS[id], group: 'unit' });
    }),
    ...N.networkPropertyDescriptors(CONTROL_NETWORK_PROPS),
  ];
}

/** The warnings an AD8C raises, as the host's `{ id, severity, message }` list. */
export function combinerAlerts(unit, settings, name) {
  const out = [];
  const who = name ? `"${name}"` : 'The AD8C';
  if (settings.unitFault) {
    if (unit.systemFault) out.push({ id: 'fault-system', severity: 'critical', message: `${who} reports a system fault (code ${unit.systemFault}). Check the unit's front panel; if it persists after a restart, the unit needs service.` });
    if (unit.overTemperature === true) out.push({ id: 'fault-over-temperature', severity: 'critical', message: `${who} is over temperature. Check its ventilation and fans.` });
    if (unit.serviceFans === true) out.push({ id: 'fault-fans', severity: 'warning', message: `${who} reports that its fans need service.` });
  }
  if (settings.externalPower && unit.externalDc === 1) out.push({ id: 'external-power', severity: 'warning', message: `${who} has a DC module fitted but it is not supplying power. Check the DC supply and its cable.` });
  return out;
}

export class Ad8cMonitoringAdapter {
  /**
   * @param {object} device the host's device record
   * @param {object} options
   * @param {string} options.host the unit's address
   * @param {number} options.slpPort
   * @param {boolean} options.simulated the unit is the plugin's own simulator
   * @param {object} options.session AcnSession options
   * @param {boolean} options.multicast
   * @param {(host: string) => object|null} [options.lookup] a recent SLP reply for the host
   * @param {number} options.pollIntervalMs
   * @param {object} options.alerts which kinds of alert are on
   * @param {(level: string, message: string) => void} options.log
   */
  constructor(device, { host, hostError = null, slpPort, simulated = false, session = {}, multicast = true, lookup = null, pollIntervalMs, alerts, log }) {
    this.device = device;
    this.host = host;
    this.hostError = hostError;
    this.slpPort = slpPort;
    this.simulated = simulated;
    this.sessionOptions = session;
    this.multicast = multicast;
    this.lookup = lookup;
    this.pollIntervalMs = pollIntervalMs;
    this.alerts = alerts;
    this.log = log;
    this.channels = 1;
    this.unit = null;
    this.identity = null;
    this.state = { unit: {}, ports: {}, network: {} };
    this.pollTimer = null;
    this.polling = null;
    this.refreshCount = 0;
    // address settings edited in the dialog and not yet sent
    this.networkEdits = new N.NetworkEdits(CONTROL_NETWORK_PROPS);
    this.lastWarnings = '';
    this.ready = false;
    this.openError = null;
    this.closed = false;
    this.onState = null;
    this.onWarnings = null;
    this.onFatal = null;
  }

  async open() {
    try {
      const info = await this.openUnit();
      if (this.ready && !this.closed && !this.simulated) {
        this.onState?.('sessionHealth', { status: 'healthy', reason: 'Session established', lastInboundAt: Date.now() });
      }
      return info;
    } catch (err) {
      // a failed handshake can still leave a timer or socket open
      await this.close();
      throw err;
    }
  }

  async openUnit() {
    if (this.hostError) throw this.hostError;
    const unit = new Ad8cDevice({
      host: this.host,
      slpPort: this.slpPort,
      multicast: this.multicast,
      unicastSlp: this.simulated,
      session: this.sessionOptions,
      lookup: this.recoveryLookup ?? this.lookup,
      log: (level, message) => this.log(level, message),
    });
    let why = null;
    unit.on('combiner', (change) => this.applyChange(change));
    unit.on('change', ({ channel, key, value }) => {
      // the control port's settings arrive on the shared change feed
      if (channel === null && value !== null && CONTROL_NETWORK_PROPS.some((p) => p.key === key)) {
        this.state.network[key] = value;
        this.emitAll();
      }
    });
    unit.on('dropped', () => this.fatal(new Error(`the control session with the AD8C at ${this.host} dropped${why ? ` (${why})` : ''}`)));
    unit.on('leaving', () => this.fatal(new Error(`the AD8C at ${this.host} left the session`)));
    unit.on('error', (err) => {
      why = err?.message || String(err);
      this.log('warn', `session: ${why}`);
    });
    this.unit = unit;
    this.identity = await unit.connect();
    if (this.openError) throw this.openError;
    if (this.closed) throw new Error('closed while connecting');
    this.onState?.('connection', { connected: true, since: new Date().toISOString() });
    await this.refresh({ initial: true });
    if (this.openError) throw this.openError;
    if (this.closed || !unit.connected) throw new Error('unit disconnected during initial refresh');
    this.ready = true;
    this.pollTimer = setInterval(() => this.refresh().catch(() => {}), this.pollIntervalMs);
    this.pollTimer.unref?.();
    return { channelCount: 1, properties: combinerProperties(), propertyGroups: COMBINER_GROUPS.map((g) => ({ ...g })), identity: { model: this.state.unit.model ?? 'AD8C', firmware: null } };
  }

  async close() {
    this.closed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    const unit = this.unit;
    this.unit = null;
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

  /** Re-reads the unit; reports what changed. */
  async refresh({ initial = false } = {}) {
    if (this.polling) return this.polling;
    if (!this.unit?.connected) return null;
    this.polling = (async () => {
      const all = await this.unit.readCombiner();
      if (this.closed) return;
      if (all.unanswered === all.asked) {
        this.fatal(new Error(`the AD8C at ${this.host} stopped answering`));
        return;
      }
      if (this.refreshCount % NETWORK_REFRESH_EVERY === 0) {
        const { network } = await this.unit.readControlNetwork();
        if (this.closed) return;
        for (const [k, v] of Object.entries(network)) if (v !== null) this.state.network[k] = v;
      }
      this.refreshCount += 1;
      for (const [k, v] of Object.entries(all.unit)) if (v !== null) this.state.unit[k] = v;
      for (const [n, port] of Object.entries(all.ports)) {
        const slot = (this.state.ports[n] ??= {});
        for (const [k, v] of Object.entries(port)) if (v !== null) slot[k] = v;
      }
      this.emitAll();
      const warnings = [];
      if (all.unanswered > 0) {
        warnings.push({
          id: 'unanswered-reads',
          severity: all.unanswered > all.asked / 4 ? 'warning' : 'info',
          message: `${all.unanswered} of ${all.asked} property reads went unanswered on the last refresh. The network between this machine and the AD8C is dropping packets; values shown may be stale.`,
        });
      }
      warnings.push(...combinerAlerts(this.state.unit, this.alerts, this.state.unit.name));
      const key = JSON.stringify(warnings);
      if (key !== this.lastWarnings) {
        this.lastWarnings = key;
        this.onWarnings?.(warnings);
      }
      if (initial) this.log('info', `${this.state.unit.name ?? this.host}: ${all.asked - all.unanswered}/${all.asked} properties read`);
    })().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  /** A change the unit pushed: someone changed it on the panel or from another controller. */
  applyChange({ port, key, value }) {
    if (this.closed) return;
    if (port === null) this.state.unit[key] = value;
    else (this.state.ports[port] ??= {})[key] = value;
    this.emitAll();
  }

  /** Every key, from the cache; the shell drops the ones that did not change. */
  emitAll() {
    const emit = (key, value) => this.onState?.(key, value);
    const u = this.state.unit;
    const name = u.name ?? this.identity?.label ?? 'AD8C';
    emit('deviceName', name);
    emit('channelName', { channels: { 1: name } });
    const card = { mode: u.mode, outA: u.outA, outB: u.outB, outAB: u.outAB, levelA: u.levelA, levelB: u.levelB, levelAB: u.levelAB, temperature: u.temperature };
    // one lamp each for the three things that mean "look at this unit"
    card.fault = u.systemFault == null ? undefined : u.systemFault !== 0;
    card.overTemperature = u.overTemperature;
    card.serviceFans = u.serviceFans;
    // the card's one fault lamp: any of the three
    card.alarm = card.fault === true || u.overTemperature === true || u.serviceFans === true;
    let connected = 0;
    for (let n = 1; n <= PORT_COUNT; n += 1) {
      const p = this.state.ports[n] ?? {};
      card[`in${n}`] = p.connected;
      card[`in${n}Mode`] = p.mode;
      card[`in${n}Cascade`] = p.cascade;
      if (p.connected === true) connected += 1;
    }
    card.inputsConnected = connected;
    card.rowMode = CARD_MODES[u.mode] ?? u.mode;
    for (const k of Object.keys(card)) if (card[k] === null || card[k] === undefined) delete card[k];
    emit(COMBINER_KEY, { channels: { 1: card } });
    if (u.model || u.serial) {
      emit(COMBINER_UNIT_KEY, {
        model: u.model, serial: u.serial, uptime: u.uptime, deviceId: u.name, identify: u.identify,
        fanMode: u.fanMode, powerLock: u.powerLock, panelLock: u.panelLock,
        brightness: u.brightness, orientation: u.orientation, displaySleep: u.displaySleep,
        temperature: u.temperature, bandLower: u.bandLower, bandUpper: u.bandUpper,
        // the combiner's settings, where the device-scoped controls read them
        combinerMode: u.mode,
        ...Object.fromEntries(PORT_MODE_IDS.map((id, i) => [id, this.state.ports[i + 1]?.mode])),
      });
    }
    const network = N.networkState(this.state.network);
    if (network) emit(N.NETWORK_KEY, this.networkEdits.decorate(network));
  }

  async setProperty({ propertyId, value }) {
    const unit = this.unit;
    if (!unit?.connected) throw new HttpError(503, 'device_unavailable', `no live session with the AD8C at ${this.host}`);
    const bad = (expected) => new HttpError(400, 'bad_value', `${propertyId} expects ${expected}`);
    let result;
    const port = PORT_MODE_IDS.indexOf(propertyId) + 1;
    const id = propertyId === 'channelName' ? 'deviceName' : propertyId;
    if (port) {
      if (!Object.values(PORT_MODES).includes(value)) throw bad(`one of ${Object.values(PORT_MODES).join(', ')}`);
      result = await unit.setPortMode(port, value);
      if (result.value !== null) (this.state.ports[port] ??= {}).mode = result.value;
    } else if (UNIT_PROP_BY_ID.has(id)) {
      const reason = valueError(UNIT_PROP_BY_ID.get(id), value);
      if (reason) throw bad(reason);
      result = await unit.setUnitProperty(id, value);
      if (result.value !== null) this.state.unit[result.key] = result.value;
    } else if (this.networkEdits.stages(propertyId)) {
      // held until Apply: nothing is sent to the unit yet
      const reason = this.networkEdits.error(propertyId, value);
      if (reason) throw bad(reason);
      this.networkEdits.stage(propertyId, value);
      this.emitAll();
      return;
    } else if (this.networkEdits.applyPort(propertyId)) {
      if (typeof value !== 'boolean') throw bad('true or false');
      if (value) {
        const port = this.networkEdits.applyPort(propertyId);
        const { sent, failed } = await this.networkEdits.apply(port, (id, v) => unit.setNetworkProperty(id, v));
        if (failed) this.log('warn', `${this.host}: the unit did not take ${failed}; the remaining network changes were not sent`);
        else if (sent.length) this.log('info', `${this.host}: network settings applied (${sent.map((x) => x.id).join(', ')}); if the unit moved to another address this session drops and discovery finds it again`);
        if (unit.connected) {
          const { network } = await unit.readControlNetwork().catch(() => ({ network: {} }));
          for (const [k, v] of Object.entries(network)) if (v !== null) this.state.network[k] = v;
        }
      }
      this.emitAll();
      return;
    } else {
      throw new HttpError(400, 'unknown_property', `No property ${propertyId} on the AD8C`);
    }
    if (result.refused) this.log('warn', `${propertyId}: the unit refused ${JSON.stringify(value)} (SET_FAIL ${result.refused})`);
    else if (result.value === null) this.log('warn', `${propertyId}: no read-back from the unit; state unconfirmed`);
    else if (!result.ok) this.log('warn', `${propertyId}: the unit did not take ${JSON.stringify(value)}; it reads ${JSON.stringify(result.value)}`);
    // the device is the truth: report what it holds, whether or not that is what was asked
    this.emitAll();
  }
}

export { UNIT_PROPS, portModeId };
