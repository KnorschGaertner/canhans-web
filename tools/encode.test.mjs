import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decode, fieldSignal, functionHeader, positions, readDbc, validate } from '../dbc.js';
import { encodeFunction, pack, toRaw } from '../encode.js';

const demo = () => readDbc(readFileSync(new URL('../demo.dbc', import.meta.url), 'utf8'));
const signal = (rest = {}) => ({ name: 'S', start: 0, bits: 8, little: true, signed: false, factor: 1, offset: 0,
  unit: '', comment: '', values: {}, mux: '', ...rest });

test('packed values decode to the same value in every width, order and sign', () => {
  for (const little of [true, false]) for (const signed of [false, true]) for (let bits = 1; bits <= 64; bits++) {
    const s = signal({ start: little ? 5 : 6, bits, little, signed });
    const m = { id: 1, ext: false, name: 'M', size: 9, signals: [s] };
    validate([m]);
    const top = 1n << BigInt(bits - +signed), low = signed ? -top : 0n;
    for (const raw of [low, low + 1n, 0n, top / 3n, top - 1n]) {
      if (raw < low || raw >= top) continue;
      const data = new Uint8Array(9).fill(0xff);
      pack(data, s, raw);
      assert.equal(decode(m, data), 'M · S=' + raw);
      // Bits outside the signal stay as they were.
      const own = new Set(positions(s));
      for (let b = 0; b < 72; b++) if (!own.has(b)) assert.ok(data[b >> 3] >> (b % 8) & 1);
    }
    assert.throws(() => pack(new Uint8Array(9), s, top), /outside/);
    assert.throws(() => pack(new Uint8Array(9), s, low - 1n), /outside/);
  }
  for (const [bits, value] of [[32, 1.5], [64, 0.1]]) {
    const s = signal({ bits, float: true }), data = new Uint8Array(8);
    pack(data, s, value);
    assert.equal(decode({ name: 'M', signals: [s] }, data), 'M · S=' + value);
  }
  assert.throws(() => pack(new Uint8Array(4), signal({ bits: 32, float: true }), 1e300), /float range/);
});

test('typed values are scaled exactly or rejected', () => {
  const temperature = signal({ bits: 16, signed: true, factor: 0.1 });
  assert.equal(toRaw(temperature, '21.5'), 215n);
  assert.equal(toRaw(temperature, ' -21,5 '), -215n);
  assert.equal(toRaw(signal({ offset: -40 }), '-40'), 0n);
  assert.equal(toRaw(signal(), '0x2A'), 42n);
  assert.equal(toRaw(signal({ bits: 64 }), '18446744073709551615'), 18446744073709551615n);
  assert.equal(toRaw(signal({ bits: 32, factor: 0.1 }), '429496729.5'), 4294967295n);
  assert.throws(() => toRaw(temperature, '21.55'), /steps of 0.1/);
  assert.throws(() => toRaw(signal(), '1.5'), /whole number/);
  for (const text of ['', 'abc', '1e999']) assert.throws(() => toRaw(temperature, text));
});

test('nested functions get their codes and lengths, padding stays zero', () => {
  const m = demo().find(m => m.id === 0x558);
  const forward = m.functions[0], sensor = forward.nested.functions[0], door = sensor.nested.functions.find(f => f.name === 'Door');
  const path = [forward, sensor, door], codes = path.map(f => f.code);
  assert.deepEqual([...encodeFunction(m, path, codes, Uint8Array.of(1))], [0, 1, 0, 5, 0x10, 3, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0]);
  assert.throws(() => encodeFunction(m, path, [1, 0x10, 3], Uint8Array.of(1)), /does not belong to Door/);
  assert.throws(() => encodeFunction(m, path, codes, new Uint8Array(9)), /does not fit/);
});

test('every combination of header sizes round-trips, including 0 bytes', () => {
  const leaf = { index: 0, size: 2, name: 'V', comment: '', labels: [] };
  for (const little of [false, true]) for (let i = 0; i < 625; i++) {
    const [a, b, c, d] = [i % 5, Math.floor(i / 5) % 5, Math.floor(i / 25) % 5, Math.floor(i / 125)];
    const inner = { code: 3, end: 9, name: 'In', fields: [leaf] };
    const outer = { code: 1, end: null, name: 'Out', fields: [], nested: { signals: functionHeader(c, d, little), functions: [inner] } };
    const m = { id: 1, ext: false, name: 'M', size: 24, signals: functionHeader(a, b, little), functions: [outer] };
    validate([m]);
    const payload = new Uint8Array(2);
    pack(payload, fieldSignal(leaf, 0), 0x1234);
    const text = decode(m, encodeFunction(m, [outer, inner], [1, 7], payload));
    assert.match(text, /V=4660/);
    if (c) assert.match(text, /0x0*7 \(In\)/);
    if (d) assert.match(text, /Length=2 · V/);
    if (b) assert.match(text, new RegExp('Length=' + (c + d + 2) + '\\b'));
  }
  const m = { id: 1, ext: false, name: 'M', size: 400, signals: functionHeader(1, 1), functions: [{ code: 1, end: null, name: 'F', fields: [] }] };
  assert.throws(() => encodeFunction(m, m.functions, [1], new Uint8Array(256)), /cannot count 256/);
});
