import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssembler, frameCount } from '../isotp.js';

const frame = (bytes, rest = {}) => ({ channel: 0, dir: 'rx', id: 0x123, ext: false, data: Uint8Array.from(bytes), ...rest });
const payload = n => Uint8Array.from({ length: n }, (_, i) => i * 7 + 1);
function split(data, width = 8) {
  const first = [0x10 | data.length >> 8, data.length & 255, ...data.subarray(0, width - 2)];
  const frames = [first];
  for (let i = width - 2, n = 1; i < data.length; i += width - 1, n++) frames.push([0x20 | n % 16, ...data.subarray(i, i + width - 1)]);
  while (frames.at(-1).length < width) frames.at(-1).push(0xcc);
  return frames.map(f => frame(f));
}

test('joins classic and FD transfers and ignores padding', () => {
  for (const width of [8, 64]) for (const size of [width, 200, 4095]) {
    const joined = createAssembler(), results = split(payload(size), width).map(f => joined.push(f));
    assert.equal(results.at(-1).done, true);
    assert.ok(results.slice(0, -1).every(r => !r.done));
    assert.deepEqual(results[0].transfer.data, payload(size));
    assert.equal(results[0].received, width - 2);
  }
});

test('single frames, flow control and stray frames', () => {
  const a = createAssembler();
  assert.deepEqual(a.push(frame([2, 8, 9, 0, 0])).transfer.data, Uint8Array.of(8, 9));
  assert.deepEqual(a.push(frame([0, 10, ...payload(10)])).transfer.data, payload(10));
  for (const bytes of [[], [0], [7, 1], [0x30, 0, 0], [0x21, 1, 2], [0x10, 20]]) assert.equal(a.push(frame(bytes)), undefined);
});

test('reports gaps, restarts, and keeps channels, directions and IDs apart', () => {
  const a = createAssembler(), [first, second, third] = split(payload(20));
  a.push(first);
  const lost = a.push(third);
  assert.equal(lost.error, 'A frame is missing');
  assert.equal(lost.done, false);
  assert.equal(a.push(second), undefined);
  for (const other of [{}, { channel: 1 }, { dir: 'tx' }, { id: 5 }, { ext: true }]) a.push({ ...first, ...other });
  for (const other of [{ ext: true }, {}, { id: 5 }, { dir: 'tx' }, { channel: 1 }]) {
    a.push({ ...second, ...other });
    assert.equal(a.push({ ...third, ...other }).done, true);
  }
  assert.match(a.push(frame([0x10, 0, 0, 1, 0, 0, 1, 2])).error, /Longer than/);
});

test('frame counts for classic CAN and CAN FD', () => {
  assert.deepEqual([1, 7, 8, 13, 14, 20, 4095].map(n => frameCount(n, false)), [1, 1, 2, 2, 3, 3, 586]);
  assert.deepEqual([62, 63, 125, 126, 4095].map(n => frameCount(n, true)), [1, 2, 2, 3, 66]);
});
