import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { PackMonitor } from './packs.js';

// ShowLink Tools publishes a snapshot keyed by receiver CID. The rack
// remains responsible for every receiver without a fresh reading or claim.
function batteryFile() {
  const base =
    process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support') : process.env.APPDATA;
  const data = process.env.SB_PLUGIN_DATA_DIR;
  const root = data ? join(data, '..') : base && join(base, 'SoundBase Desktop', 'plugin-data');
  return root && join(root, 'showlink-tools', 'adxr-batteries.json');
}

const sharedAgeMs = 8000;
const restartGraceMs = 4000;

function freshTimestamp(at, now) {
  return Number.isSafeInteger(at) && at <= now && now - at <= sharedAgeMs;
}

function readBatteries(file) {
  try {
    if (file) return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // ShowLink is optional. A missing or unreadable file cannot reserve a pack.
  }
}

function validBattery(value, now) {
  return freshTimestamp(value?.at, now) && Number.isInteger(value.bars) && value.bars >= 0 && value.bars <= 5;
}

export class LinkedBatteries {
  constructor(options, file = batteryFile(), native) {
    this.file = file;
    this.log = options.log;
    this.shared = new Map();
    this.waiting = new Map();
    this.native =
      native ??
      new PackMonitor({
        ...options,
        find: async (cid) => {
          const route = await options.find(cid);
          if (!route) return null;
          // Discovery can take longer than a ShowLink handoff. Recheck the
          // same receiver immediately before the driver opens its session.
          const key = cid.toLowerCase();
          const value = /^[0-9a-f]{32}$/.test(key) && readBatteries(this.file)?.[key];
          const now = Date.now();
          if (validBattery(value, now) || freshTimestamp(value?.connectingAt, now)) {
            this.log?.('info', 'ShowLink acquired the pack during lookup. Skipping direct battery read.');
            return null;
          }
          this.log?.('info', 'Starting direct pack battery connection.');
          return route;
        },
      });
  }

  sync(online) {
    const snapshot = online.length ? readBatteries(this.file) : null;
    const now = Date.now();
    const shared = new Map();
    const waiting = new Map();
    const direct = [];
    const previous = new Set(Array.from(this.shared.keys(), (id) => id.toLowerCase()));
    for (const link of online) {
      const cid = link.cid?.toLowerCase();
      const value = cid && /^[0-9a-f]{32}$/.test(cid) ? snapshot?.[cid] : null;
      if (!validBattery(value, now)) {
        // A restart can briefly remove the snapshot. After that gap only
        // a fresh request for this exact receiver can hold off a direct read.
        const pending = freshTimestamp(value?.connectingAt, now);
        const last = previous.has(cid) ? now : this.waiting.get(cid);
        if (pending || (last != null && now >= last && now - last < restartGraceMs)) {
          waiting.set(cid, pending ? value.connectingAt : last);
          if (!this.waiting.has(cid))
            this.log?.('info', 'Waiting for ShowLink to reconnect. Battery reading unavailable.');
          continue;
        }
        if (this.waiting.has(cid))
          this.log?.('info', 'ShowLink handoff ended. Resuming direct battery polling.');
        direct.push(link);
        continue;
      }
      const reading = { bars: value.bars };
      if (Number.isInteger(value.percent) && value.percent >= 0 && value.percent <= 100)
        reading.percent = value.percent;
      shared.set(link.cid, reading);
      if (!previous.has(cid)) this.log?.('debug', 'Using a shared ADXR battery reading.');
    }
    this.waiting = waiting;
    this.shared = shared;
    return this.native.sync(direct);
  }

  batteries() {
    return new Map([...this.native.batteries(), ...this.shared]);
  }

  close() {
    this.waiting.clear();
    this.shared.clear();
    return this.native.close();
  }
}
