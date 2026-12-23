// The ADXR on the SoundBase contract: one card for the receiver with its RF and audio meters,
// quality, ShowLink level, battery and frequency, and every setting of the pack in the
// settings dialog. State is read in rotation over the access point's radio link and updated
// at once by what the receiver pushes.

import { HttpError } from '@soundbase/plugin-shell';
import { AdxrDevice } from './device.js';
import { ADXR_BY_ID, ADXR_GROUPS, ADXR_PROPS, ADXR_SETTING_IDS, valueDescriptor, valueError } from './properties.js';
import { accessModeValue, preferredIdValue } from '../adtq/properties.js';
import { receiverRegistry } from '../adtq/receiver-registry.js';
import { batteryAlert } from '../adtq/alerts.js';

/** Per card (channel 1): what the receiver shows about itself. */
export const ADXR_KEY = 'x.shure-adtq.adxr';
/** The receiver as a whole, where its settings are read: every property by id. */
export const ADXR_UNIT_KEY = 'x.shure-adtq.adxrUnit';
/** newer firmware: the receiver leaves its access point and chooses again */
export const LEAVE = Object.freeze({ ready: 'Ready', go: 'Leave and re-evaluate' });
export const RESET_EQ = Object.freeze({ ready: 'Ready', go: 'Reset all EQ bands' });
export const APPLY_ID = Object.freeze({ ready: 'Ready', go: 'Apply ID (the receiver may disconnect)', cancel: 'Cancel' });
const BATTERY_BARS = 5;
/** settings read between two meter passes */
const SETTINGS_PER_PASS = 6;
const MIN_METER_MS = 1000;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * The properties a host can set, as PropertyControl descriptors, and the read-only ones the
 * dialog shows. A pack is one channel, so every property is device-scoped and the dialog is one
 * tab: the host's own name command still arrives by property id, whatever the scope.
 */
export function adxrProperties(lacking = new Set()) {
  const unit = (prop, extra = {}) => ({
    id: prop.id,
    scope: 'device',
    access: prop.write ? 'readWrite' : 'readOnly',
    stateBinding: { key: ADXR_UNIT_KEY, path: [prop.id] },
    value: valueDescriptor(prop),
    label: prop.label,
    ...(prop.group ? { group: prop.group } : {}),
    ...extra,
  });
  const settings = ADXR_PROPS.filter((p) => p.write && !lacking.has(p.id) && !['flash', 'deviceId', 'channelName', 'networkId'].includes(p.id)).map((p) =>
    unit(p, p.fmOnly ? { visibleWhen: { property: 'transMode', in: ['FM'] } } : p.onlyWhen ? { visibleWhen: p.onlyWhen }
      // the pack leaves ShowLink briefly to apply either, so a change is confirmed; 255 reads as Open
      : p.newer ? { effects: ['communicationRestart'], ...(p.id === 'preferredId' ? { value: preferredIdValue() } : {}), ...(p.id === 'preferredAccessMode' ? { value: accessModeValue() } : {}) } : {})
  );
  return [
    { id: 'channelName', scope: 'device', access: 'readWrite', stateBinding: { key: ADXR_UNIT_KEY, path: ['channelName'] }, value: { type: 'string', maxLength: 31 }, label: 'Name' },
    unit(ADXR_BY_ID.get('deviceId'), { stateBinding: { key: 'deviceName' } }),
    // read-only, and what the squelch row follows
    unit(ADXR_BY_ID.get('transMode'), { group: 'rf' }),
    unit(ADXR_BY_ID.get('band'), { group: 'rf' }),
    ...settings,
    // newer firmware: the ShowLink channel the receiver is on, and the leave command that came with the preferred id
    ...(lacking.has('showLinkChannel') ? [] : [unit(ADXR_BY_ID.get('showLinkChannel'), { group: 'showlink' })]),
    ...(lacking.has('preferredId') ? [] : [{ id: 'leaveAndReevaluate', scope: 'device', access: 'readWrite', stateBinding: { key: ADXR_UNIT_KEY, path: ['leaveAndReevaluate'] }, value: { type: 'enum', options: Object.values(LEAVE) }, label: 'Leave and Re-evaluate', group: 'showlink' }]),
    { id: 'resetEq', scope: 'device', access: 'readWrite', stateBinding: { key: ADXR_UNIT_KEY, path: ['resetEq'] }, value: { type: 'enum', options: [RESET_EQ.ready, RESET_EQ.go] }, label: 'Reset EQ', group: 'eq' },
    // the network id is written in two steps: the receiver may leave this access point for another network
    unit({ ...ADXR_BY_ID.get('networkId'), write: false }, { label: 'ShowLink Network ID (Current)' }),
    { id: 'newNetworkId', scope: 'device', access: 'readWrite', stateBinding: { key: ADXR_UNIT_KEY, path: ['newNetworkId'] }, value: { type: 'string', maxLength: 7 }, label: 'New ShowLink Network ID', group: 'showlink' },
    { id: 'applyNetworkId', scope: 'device', access: 'readWrite', stateBinding: { key: ADXR_UNIT_KEY, path: ['applyNetworkId'] }, value: { type: 'enum', options: Object.values(APPLY_ID) }, label: 'Apply Network ID', group: 'showlink' },
    unit(ADXR_BY_ID.get('flash'), { role: 'identify' }),
  ];
}

/** The battery as the host's `battery` key wants it: a charge when the pack knows one, else its five bars. */
export function adxrBattery(s) {
  if (isNum(s.batteryCharge)) return { percent: s.batteryCharge, ...(isNum(s.batteryMinutes) ? { lifetimeInMinutes: s.batteryMinutes } : {}) };
  if (isNum(s.batteryBars)) return { bars: s.batteryBars, barCount: BATTERY_BARS, low: s.batteryBars <= 1 };
  return undefined;
}

export class AdxrMonitoringAdapter {
  /**
   * @param {object} device the host's device record
   * @param {object} options
   * @param {string} options.host the access point's address
   * @param {number|null} options.port the receiver's port on it (null: not known yet)
   * @param {string|null} options.cid the receiver's component id, hex
   * @param {(cid: string) => {ip: string, port: number}|null} [options.lookup] where the browse last heard the receiver
   */
  constructor(device, { host, port = null, cid = null, hostError = null, slpPort, simulated = false, session = {}, multicast = true, lookup = null, pollIntervalMs, meterIntervalMs, alerts, log }) {
    this.device = device;
    this.host = host;
    this.port = port;
    this.cid = cid ? String(cid).replace(/[^0-9a-f]/gi, '').toLowerCase() : null;
    this.hostError = hostError;
    this.slpPort = slpPort;
    this.simulated = simulated;
    this.sessionOptions = session;
    this.multicast = multicast;
    this.lookup = lookup;
    this.pollIntervalMs = pollIntervalMs;
    this.meterIntervalMs = Math.max(MIN_METER_MS, meterIntervalMs ?? MIN_METER_MS);
    this.alerts = alerts;
    this.log = log;
    this.channels = 1;
    this.unit = null;
    this.identity = null;
    this.state = {};
    this.nextSetting = 0;
    this.pendingNetworkId = null;
    this.meterTimer = null;
    this.metering = null;
    this.refreshing = null;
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
      await this.close();
      throw err;
    }
  }

  async openUnit() {
    if (this.hostError) throw this.hostError;
    if (!this.cid) throw new Error('an ADXR needs its component id: add it from discovery, or fill in the Component ID field');
    // the browse knows which port on the access point is the receiver's
    const heard = this.lookup?.(this.cid);
    if (heard) {
      this.host = heard.ip ?? this.host;
      this.port = heard.port ?? this.port;
    }
    if (!this.port) throw new Error(`the ADXR ${this.cid} is not being advertised by an access point right now; check that the pack is on and within range of an AD610 on this network`);
    const unit = new AdxrDevice({
      host: this.host,
      port: this.port,
      cid: this.cid,
      slpPort: this.slpPort,
      multicast: this.multicast,
      session: this.sessionOptions,
      log: (level, message) => this.log(level, message),
    });
    let why = null;
    unit.on('change', ({ id, value }) => this.applyChange(id, value));
    unit.on('dropped', () => this.fatal(new Error(`the session with the ADXR at ${this.host} dropped${why ? ` (${why})` : ''}`)));
    unit.on('leaving', () => this.fatal(new Error(`the ADXR at ${this.host} left the session`)));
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
    if (this.closed || !unit.connected) throw new Error('receiver disconnected during initial read');
    this.ready = true;
    this.meterTimer = setInterval(() => this.pollMeters().catch(() => {}), this.meterIntervalMs);
    this.meterTimer.unref?.();
    return {
      channelCount: 1,
      properties: adxrProperties(this.unit.lacking),
      propertyGroups: ADXR_GROUPS.map((g) => ({ ...g })),
      identity: { model: this.identity.model ?? 'ADXR', serial: this.identity.serial ?? undefined, firmware: null },
    };
  }

  async close() {
    this.closed = true;
    if (this.meterTimer) clearInterval(this.meterTimer);
    this.meterTimer = null;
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

  /** Reads everything once. */
  async refresh({ initial = false } = {}) {
    if (this.refreshing) return this.refreshing;
    if (!this.unit?.connected) return null;
    this.refreshing = (async () => {
      const all = await this.unit.readAll();
      if (this.closed) return;
      if (all.unanswered === all.asked) {
        this.fatal(new Error(`the ADXR at ${this.host} stopped answering`));
        return;
      }
      this.#take(all.values);
      this.emitAll();
      this.#warn(all);
      if (initial) this.log('info', `${this.state.deviceId ?? this.cid}: ${all.asked - all.unanswered}/${all.asked} properties read`);
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  /** One meter pass, and the next few settings in rotation. */
  async pollMeters() {
    if (this.metering || this.refreshing || !this.unit?.connected) return this.metering;
    this.metering = (async () => {
      const meters = await this.unit.readMeters();
      if (this.closed || !this.unit?.connected) return;
      const ids = [];
      for (let i = 0; i < SETTINGS_PER_PASS; i += 1) {
        ids.push(ADXR_SETTING_IDS[this.nextSetting]);
        this.nextSetting = (this.nextSetting + 1) % ADXR_SETTING_IDS.length;
      }
      const settings = await this.unit.read(ids, { retries: 0, timeoutMs: 900 });
      if (this.closed) return;
      if (meters.unanswered === meters.asked && settings.unanswered === settings.asked) {
        this.fatal(new Error(`the ADXR at ${this.host} stopped answering`));
        return;
      }
      this.#take(meters.values);
      this.#take(settings.values);
      this.emitAll();
      this.#warn({ asked: meters.asked + settings.asked, unanswered: meters.unanswered + settings.unanswered });
    })().finally(() => {
      this.metering = null;
    });
    return this.metering;
  }

  #take(values) {
    for (const [k, v] of Object.entries(values)) if (v !== null) this.state[k] = v;
    const s = this.state;
    if (isNum(s.batteryBars)) receiverRegistry.publish(this.cid, { bars: s.batteryBars, ...(isNum(s.batteryCharge) ? { percent: s.batteryCharge } : {}), ...(s.batteryType ? { type: s.batteryType } : {}) });
  }

  /** A change the receiver pushed: someone changed it on the pack. */
  applyChange(id, value) {
    if (this.closed) return;
    this.#take({ [id]: value });
    this.emitAll();
  }

  #warn(reads) {
    const s = this.state;
    const warnings = [];
    if (reads.unanswered > 0 && reads.unanswered > reads.asked / 4) {
      warnings.push({ id: 'unanswered-reads', severity: 'info', message: `${reads.unanswered} of ${reads.asked} property reads went unanswered on the last pass. The access point's radio link to this pack is dropping requests; values shown may be stale.` });
    }
    if (this.alerts?.packBattery) {
      const low = batteryAlert({ bars: s.batteryBars, percent: s.batteryCharge }, this.alerts.packBatteryBars);
      if (low) warnings.push({ id: 'battery', severity: low.severity, message: `The pack's battery is low (${low.text}).` });
    }
    if (s.encryptionError === true) warnings.push({ id: 'encryption-error', severity: 'warning', message: 'The pack reports an encryption mismatch with its transmitter. Sync the pack again.' });
    if (s.codecError === true) warnings.push({ id: 'codec-error', severity: 'warning', message: "The pack's audio codec does not match its transmitter's; one of them needs a firmware update." });
    if (s.batteryHighTemp === true) warnings.push({ id: 'battery-temperature', severity: 'warning', message: "The pack reports its battery's temperature is high." });
    const key = JSON.stringify(warnings);
    if (key !== this.lastWarnings) {
      this.lastWarnings = key;
      this.onWarnings?.(warnings);
    }
  }

  /** Every key, from the cache; the shell drops the ones that did not change. */
  emitAll() {
    const emit = (key, value) => this.onState?.(key, value);
    const s = this.state;
    const name = s.deviceId ?? this.identity?.name ?? 'ADXR';
    emit('deviceName', name);
    emit('channelName', { channels: { 1: s.channelName || name } });
    if (isNum(s.frequency)) emit('frequency', { channels: { 1: s.frequency } });
    const meters = {};
    if (isNum(s.rfA)) meters.rf1 = s.rfA;
    if (isNum(s.rfB)) meters.rf2 = s.rfB;
    if (isNum(s.afLeft)) meters.af = s.afLeft;
    if (isNum(s.afRight)) meters.afR = s.afRight;
    if (isNum(s.quality)) meters.lqi = s.quality * 20;
    if (Object.keys(meters).length) emit('meters', { timestamp: Date.now(), channels: { 1: meters } });
    const battery = adxrBattery(s);
    if (battery) emit('battery', { channels: { 1: battery } });
    const card = {
      showLink: isNum(s.linkBars) ? `SL ${s.linkBars}` : undefined,
      linkBars: s.linkBars,
      quality: s.quality,
      // the RF quality the pack reports, 0 to 5, worded as a cell beside the ShowLink level
      qualityText: isNum(s.quality) ? `Q ${s.quality}` : undefined,
      mode: s.audioMode,
      volume: isNum(s.volume) ? s.volume.toFixed(1) : undefined,
      rfLocked: s.rfLamp == null ? undefined : s.rfLamp === 'Blue',
      rfLamp: s.rfLamp,
      headphones: s.headphones,
      encryption: s.encryption == null ? undefined : s.encryption === 'On',
      encryptionError: s.encryptionError,
      radioMode: s.transMode,
      band: s.band,
      groupChannel: s.groupChannel,
      linkedOnline: s.linkOnline == null ? undefined : s.linkOnline === 'Online',
      squelch: s.squelch,
      gainTrim: isNum(s.gainTrim) ? `${s.gainTrim > 0 ? '+' : ''}${s.gainTrim} dB` : undefined,
      limiter: s.limiter,
      levelLeft: s.levelLeft,
      levelRight: s.levelRight,
      rfBarsA: s.rfBarsA,
      rfBarsB: s.rfBarsB,
      batteryBars: s.batteryBars,
      batteryType: s.batteryType,
    };
    for (const k of Object.keys(card)) if (card[k] === null || card[k] === undefined) delete card[k];
    emit(ADXR_KEY, { channels: { 1: card } });
    const unit = { ...s, channelName: s.channelName || name, resetEq: RESET_EQ.ready, newNetworkId: this.pendingNetworkId ?? '', applyNetworkId: APPLY_ID.ready, leaveAndReevaluate: LEAVE.ready };
    for (const k of Object.keys(unit)) if (unit[k] === null || unit[k] === undefined) delete unit[k];
    emit(ADXR_UNIT_KEY, unit);
  }

  async setProperty({ propertyId, value }) {
    const unit = this.unit;
    if (!unit?.connected) throw new HttpError(503, 'device_unavailable', `no live session with the ADXR at ${this.host}`);
    const bad = (expected) => new HttpError(400, 'bad_value', `${propertyId} expects ${expected}`);
    let result;
    if (propertyId === 'resetEq') {
      if (value === RESET_EQ.ready) return;
      if (value !== RESET_EQ.go) throw bad(`${RESET_EQ.ready} or ${RESET_EQ.go}`);
      const results = await unit.resetEq();
      for (const r of results) {
        if (r.value !== null) this.state[r.id] = r.value;
        if (r.refused || !r.ok) this.log('warn', `reset EQ: the receiver did not take ${r.id}${r.refused ? ` (SET_FAIL ${r.refused})` : ''}`);
      }
      this.emitAll();
      return;
    }
    if (propertyId === 'leaveAndReevaluate') {
      if (value === LEAVE.ready) return;
      if (value !== LEAVE.go) throw bad(Object.values(LEAVE).join(', '));
      if (unit.lacking.has('preferredId')) throw new HttpError(400, 'unknown_property', `No setting ${propertyId} on this ADXR`);
      this.log('warn', `${this.host}: the receiver is told to leave its access point and choose again; this session may drop`);
      const r = await unit.pulse('leaveAndReevaluate');
      if (r.refused) this.log('warn', `${propertyId}: the receiver refused the command (SET_FAIL ${r.refused})`);
      this.emitAll();
      return;
    }
    if (propertyId === 'newNetworkId') {
      const reason = value === '' ? null : valueError(ADXR_BY_ID.get('networkId'), value);
      if (reason) throw bad(reason);
      this.pendingNetworkId = value === '' ? null : String(value).replaceAll('.', '').toUpperCase();
      this.emitAll();
      return;
    }
    if (propertyId === 'applyNetworkId') {
      if (value === APPLY_ID.ready) return;
      if (value === APPLY_ID.cancel) {
        this.pendingNetworkId = null;
        this.emitAll();
        return;
      }
      if (value !== APPLY_ID.go) throw bad(Object.values(APPLY_ID).join(', '));
      if (!this.pendingNetworkId) throw new HttpError(400, 'bad_value', 'enter the new ShowLink network ID first');
      result = await unit.write('networkId', this.pendingNetworkId);
      this.pendingNetworkId = null;
      this.log('warn', `${this.host}: ShowLink network ID written; the receiver may now move to another access point and this session drop`);
    } else {
      const prop = ADXR_BY_ID.get(propertyId);
      if (!prop?.write || propertyId === 'networkId' || unit.lacking.has(propertyId)) throw new HttpError(400, 'unknown_property', `No setting ${propertyId} on the ADXR`);
      const reason = valueError(prop, value);
      if (reason) throw bad(reason);
      result = await unit.write(propertyId, value);
    }
    if (result.value !== null) this.state[result.id] = result.value;
    if (result.refused) this.log('warn', `${propertyId}: the receiver refused ${JSON.stringify(value)} (SET_FAIL ${result.refused})`);
    else if (result.value === null) this.log('warn', `${propertyId}: no read-back from the receiver; state unconfirmed`);
    else if (!result.ok) this.log('warn', `${propertyId}: the receiver did not take ${JSON.stringify(value)}; it reads ${JSON.stringify(result.value)}`);
    // the receiver is the truth: report what it holds, whether or not that is what was asked
    this.emitAll();
  }
}
