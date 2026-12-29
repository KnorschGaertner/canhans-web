import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readAsc, writeAsc } from '../asc.js';

test('Vector-style metadata, legacy RTR, FD symbolic name and generic errors', () => {
  const log = readAsc(`date Sam Sep 30 15:06:13.191 2017
base hex timestamps absolute
internal events logged
Begin Triggerblock Sam Sep 30 15:06:13.191 2017
  0.000000 Start of measurement
  0.100001 1 18EBFF00x Rx d 2 01 A0 Length = 123 BitCount = 80 ID = 418119424x
  0.200000 2 321 Tx r 8
  0.300000 3 100 Tx r Length = 100
  0.400000 CANFD 2 Rx 123x WheelSpeed 1 0 9 12 00 01 02 03 04 05 06 07 08 09 AA BB 0 0 3000 0 0 0 0 0
  0.500000 1 ErrorFrame ECC: 10100010
End TriggerBlock`);
  assert.equal(log.startMs, new Date(2017, 8, 30, 15, 6, 13, 191).getTime());
  assert.equal(log.skipped, 0);
  assert.equal(log.frames.length, 5);
  const [rx, tx, legacy, fd, err] = log.frames;
  assert.equal(rx.t, 100001);
  assert.equal(rx.id, 0x18ebff00);
  assert.deepEqual([...rx.data], [1, 160]);
  assert.ok(tx.rtr && tx.dir === 'tx' && tx.len === 8);
  assert.ok(legacy.rtr && legacy.len === 0);
  assert.ok(fd.ext && fd.fd && fd.brs && !fd.esi && fd.channel === 1);
  assert.equal(fd.data.at(-1), 187);
  assert.equal(err.dir, 'err');
  assert.deepEqual(readAsc(writeAsc(log.frames, log.startMs)), log);
});

test('decimal base and relative time including non-CAN events', () => {
  const { frames } = readAsc(`base dec timestamps relative
0.100000 1 291 Rx d 1 255
0.020000 CAN 1 Status:chip status error active
0.000123 1 291 Tx d 0`);
  assert.equal(frames[0].id, 0x123);
  assert.equal(frames[0].data[0], 255);
  assert.equal(frames[1].t, 120123);
});

test('reject invalid data without silently truncating or wrapping bytes', () => {
  const log = readAsc(`0.0 1 800 Rx d 0
0.1 1 123 Rx d 2 FF
0.2 1 123 Rx d 1 100
0.3 CANFD 1 Rx 123 1 1 A 12 00
0.4 1 123 Rx d 0`);
  assert.equal(log.skipped, 4);
  assert.equal(log.frames.length, 1);
  assert.throws(() => readAsc('not a log'), /No readable/);
});

test('all FD lengths, flags and a file larger than the live buffer', () => {
  const lengths = [0,1,2,3,4,5,6,7,8,12,16,20,24,32,48,64];
  const frames = Array.from({ length: 5001 }, (_, i) => {
    const len = lengths[i % lengths.length];
    return { t: i * 123, channel: i % 3, dir: 'tx', id: 0x321, ext: false, fd: true,
      brs: !!(i & 1), esi: !!(i & 2), rtr: false, len, data: new Uint8Array(len).fill(255) };
  });
  assert.deepEqual(readAsc(writeAsc(frames, 0)).frames, frames);
});
