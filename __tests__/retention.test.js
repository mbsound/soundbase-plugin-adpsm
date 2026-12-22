import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DMP, DmpDecoder, dmpPdu, encryptDmp } from '../driver/acn/pdu.js';
import { Keystream } from '../driver/acn/crypto.js';

const key = Buffer.alloc(16, 1);
const stream = Buffer.alloc(8, 2);

test('bounded and original reads agree at either edge of the cache and after a backwards read', () => {
  const reader = new Keystream(key, stream, DmpDecoder.cacheBytes);
  const original = new Keystream(key, stream);
  for (const pos of [0, 3, 15, 8096, 8191, 8192, 8193, 13031, 8188, 4, 20544]) {
    for (const length of [1, 12, 16, 33]) {
      const block = Buffer.alloc(length, 3);
      assert.deepEqual(reader.xorAt(pos, block), original.xorAt(pos, block));
      assert.ok(reader.buf.length <= 8192);
    }
  }
});

test('delayed replies, duplicates and fresh reads retain their values across eviction', () => {
  const decoder = new DmpDecoder(key);
  const recent = [];
  for (let i = 0; i < 12312; i++) {
    const body = dmpPdu(DMP.GET_REPLY, 0x02000804, Buffer.from([0, 7, i >> 8, i & 255]));
    const msg = encryptDmp(key, stream, i * body.length, body);
    assert.deepEqual(decoder.decode(msg), body);
    recent.push({ msg, body });
    if (recent.length > 4096) recent.shift();
    if (i % 1024 === 1023 || i === 12311) {
      const before = decoder.pos;
      for (const entry of [recent.at(-1), recent.at(-1024), recent[0]]) {
        assert.deepEqual(decoder.decode(entry.msg), entry.body);
      }
      assert.equal(decoder.pos, before);
      assert.equal(decoder.seen.size, Math.min(i + 1, 4096));
    }
  }
});

test('reusing a cold stream leaves the valid delayed reply unchanged', () => {
  const decoder = new DmpDecoder(key);
  const body = dmpPdu(DMP.GET_REPLY, 0x02000804, Buffer.from([0, 7, 9, 2]));
  let oldest;
  for (let i = 0; i < 24; i++) {
    const msg = encryptDmp(key, Buffer.alloc(8, i + 1), i * body.length, body);
    oldest ??= msg;
    assert.deepEqual(decoder.decode(msg), body);
    assert.ok(decoder.streams.size <= 8);
  }
  assert.deepEqual(decoder.decode(oldest), body);
  assert.equal(decoder.streams.size, 8);
  assert.equal(decoder.pos, 24 * body.length);
});
