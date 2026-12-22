// What this process knows about ADXR receivers beyond the rack: which ones another part of the
// plugin holds a session with (an access point gives a receiver to one controller at a time),
// and the battery each has last reported, so the rack's pack alert needs no second connection
// to a receiver that is already being monitored.

const FRESH_MS = 8000;
const key = (cidHex) => String(cidHex).toLowerCase();
const held = new Map(); // cid hex -> the owner token
const readings = new Map(); // cid hex -> { bars, percent, minutes, type, at }

export const receiverRegistry = Object.freeze({
  /** This owner holds the receiver's session; the rack's battery reader leaves it alone. */
  hold(cidHex, owner) {
    held.set(key(cidHex), owner);
  },
  release(cidHex, owner) {
    if (held.get(key(cidHex)) === owner) held.delete(key(cidHex));
  },
  held(cidHex) {
    return held.has(key(cidHex));
  },
  /** The battery a receiver's own monitor just read, for the rack to use instead of asking. */
  publish(cidHex, battery) {
    if (battery) readings.set(key(cidHex), { ...battery, at: Date.now() });
    else readings.delete(key(cidHex));
  },
  reading(cidHex, now = Date.now()) {
    const r = readings.get(key(cidHex));
    return r && now - r.at <= FRESH_MS ? r : null;
  },
  /** For tests. */
  clear() {
    held.clear();
    readings.clear();
  },
});
