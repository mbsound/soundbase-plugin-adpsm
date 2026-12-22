import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LinkedBatteries } from '../driver/adtq/linked-batteries.js';

const first = 'ab'.repeat(16);
const second = 'cd'.repeat(16);
const online = [
  { cid: first, name: 'Lead' },
  { cid: second, name: 'Lead' },
];

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'adtq-battery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'snapshot.json');
  const save = (data) => writeFileSync(file, JSON.stringify(data));
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const native = {
    links: [],
    async sync(links) {
      this.links = links;
    },
    batteries() {
      return new Map(this.links.map(({ cid }) => [cid, { bars: 4 }]));
    },
    async close() {
      this.links = [];
    },
  };
  const reader = new LinkedBatteries({}, file, native);
  return {
    reader,
    native,
    file,
    save,
    advance: (ms) => {
      now += ms;
    },
  };
}

test('zero charge is a valid reading and duplicate display names never share a battery', async (t) => {
  const { reader, native, save } = setup(t);
  save({ [first]: { at: Date.now(), bars: 0, percent: 0 } });
  await reader.sync(online);
  assert.deepEqual(native.links, [online[1]]);
  assert.deepEqual(reader.batteries().get(first), { bars: 0, percent: 0 });
  assert.deepEqual(reader.batteries().get(second), { bars: 4 });
  await reader.close();
  assert.equal(reader.batteries().size, 0);
});

test('missing, corrupt, expired and future readings leave direct monitoring available', async (t) => {
  const { reader, native, file, save } = setup(t);
  await reader.sync(online);
  assert.deepEqual(native.links, online);
  writeFileSync(file, '{');
  await reader.sync(online);
  assert.deepEqual(native.links, online);
  for (const reading of [
    { bars: 5, at: Date.now() - 8001 },
    { bars: 1, at: Date.now() + 1 },
    { bars: 6, at: Date.now() },
    { connectingAt: Date.now() - 8001 },
  ]) {
    save({ [first]: reading });
    await reader.sync(online);
    assert.deepEqual(native.links, online);
  }
});

test('a reconnect claim suppresses only its own direct read and cannot invent a battery value', async (t) => {
  const { reader, native, save, advance } = setup(t);
  save({ [first]: { connectingAt: Date.now() } });
  await reader.sync(online);
  assert.deepEqual(native.links, [online[1]]);
  assert.equal(reader.batteries().has(first), false);
  advance(8001);
  await reader.sync(online);
  assert.deepEqual(native.links, online);
});

test('the restart grace period survives CID casing changes without extending the deadline', async (t) => {
  const { reader, native, save, advance } = setup(t);
  save({ [first]: { at: Date.now(), bars: 3, percent: 101 } });
  const upper = first.toUpperCase();
  await reader.sync([{ cid: upper }]);
  assert.deepEqual(reader.batteries().get(upper), { bars: 3 });
  save({});
  await reader.sync(online);
  assert.deepEqual(native.links, [online[1]]);
  assert.equal(reader.batteries().has(first), false);
  advance(3999);
  await reader.sync(online);
  assert.deepEqual(native.links, [online[1]]);
  advance(1);
  await reader.sync(online);
  assert.deepEqual(native.links, online);
});

test('a new claim during address lookup cancels only the matching direct connection', async (t) => {
  const { file, save } = setup(t);
  const route = { ip: '192.0.2.1' };
  const reader = new LinkedBatteries(
    {
      find: async () => {
        save({ [first]: { at: Date.now(), bars: 3 } });
        return route;
      },
    },
    file
  );
  assert.equal(await reader.native.find(first), null);
  assert.equal(await reader.native.find(second), route);
  await reader.close();
});
