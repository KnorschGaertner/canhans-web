import test from 'node:test';
import assert from 'node:assert/strict';
import { createAssembler, createFlow, frameCount, sendFrames, splitMessage } from '../isotp.js';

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

test('split messages have valid frame sizes and join again', () => {
  for (const fd of [false, true]) for (let size = 1; size <= 4095; size += size < 200 ? 1 : 97) {
    const frames = splitMessage(payload(size), fd), joined = createAssembler();
    assert.equal(frames.length, frameCount(size, fd));
    assert.ok(frames.every(f => fd ? [8, 12, 16, 20, 24, 32, 48, 64].includes(f.length) : f.length === 8));
    const results = frames.map(f => joined.push(frame(f)));
    assert.ok(results.at(-1).done);
    assert.deepEqual(results.at(-1).transfer.data, payload(size));
  }
  assert.deepEqual([...splitMessage(Uint8Array.of(1, 2))[0]], [2, 1, 2, 0xcc, 0xcc, 0xcc, 0xcc, 0xcc]);
  for (const size of [0, 4096]) assert.throws(() => splitMessage(new Uint8Array(size)), /1 to 4095/);
});

// Sends to a receiver that answers with the given flow control frames, one per request.
async function transmit(size, answers, options = {}) {
  const frames = splitMessage(payload(size)), sent = [], times = [], flow = createFlow(60);
  const run = sendFrames(frames, { flow, ...options, async send(data) {
    sent.push(data);
    times.push(performance.now());
    const answer = answers(sent.length);
    // Answers come before or after the own frame is confirmed.
    for (const [i, a] of (answer ?? []).entries()) i ? setTimeout(() => flow.push(Uint8Array.from(a)), 5 * i) : flow.push(Uint8Array.from(a));
    await null;
  } });
  await run;
  return { sent, frames, times };
}
test('flow control sets block size and pace, and may ask to wait', async () => {
  const asked = [];
  const { sent, frames, times } = await transmit(60, n => {
    if (n !== 1 && (n - 1) % 3) return;
    asked.push(n);
    return n === 4 ? [[0x31, 0, 0], [0x31, 0, 0], [0x30, 3, 10]] : [[0x30, 3, 10]];
  });
  assert.deepEqual(sent, frames);
  assert.deepEqual(asked, [1, 4, 7]);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 9.9, 'Too fast: ' + (times[i] - times[i - 1]));
  // Microseconds, reserved values, and a block of one.
  const short = await transmit(20, () => [[0x30, 1, 0xf5]]);
  assert.ok(short.times[2] - short.times[1] >= 0.5);
  const slow = await transmit(14, () => [[0x30, 0, 0x90]]);
  assert.ok(slow.times[1] - slow.times[0] >= 126);
});
test('sending stops on refusal, silence and request', async () => {
  await assert.rejects(transmit(20, () => [[0x32, 0, 0]]), /too long for the receiver/);
  await assert.rejects(transmit(20, () => [[0x35, 0, 0]]), /invalid answer/);
  await assert.rejects(transmit(20, () => null), /No answer/);
  await assert.rejects(transmit(20, () => [[0x02, 0x7e, 0]]), /No answer/);
  let count = 0;
  await assert.rejects(transmit(200, () => null, { flow: null, gap: 2, progress: n => { count = n; }, cancelled: () => count === 5 }), /Stopped/);
  assert.equal(count, 5);
  const { times } = await transmit(20, () => null, { flow: null, gap: 3 });
  assert.ok(times[1] - times[0] >= 2.9);
});
