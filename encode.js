// Builds message data from values, the reverse of decode in dbc.js.
import { positions, headerSize, hasCode, hasLength } from './dbc.js';

export function pack(data, s, raw) {
  let bits;
  if (s.float) {
    const view = new DataView(new ArrayBuffer(8));
    if (s.bits === 32) view.setFloat32(4, Number(raw));
    else view.setFloat64(0, Number(raw));
    if (!Number.isFinite(s.bits === 32 ? view.getFloat32(4) : view.getFloat64(0))) throw new Error('Value exceeds the float range');
    bits = view.getBigUint64(0);
  } else {
    bits = BigInt(raw);
    const limit = 1n << BigInt(s.bits - (s.signed ? 1 : 0)), low = s.signed ? -limit : 0n;
    if (bits < low || bits >= limit) throw new Error('Raw value ' + bits + ' is outside ' + low + ' to ' + (limit - 1n));
  }
  const order = positions(s);
  if (!s.little) order.reverse();
  for (const bit of order) {
    const mask = 1 << (bit % 8);
    if (bits & 1n) data[bit >> 3] |= mask;
    else data[bit >> 3] &= ~mask;
    bits >>= 1n;
  }
}

// Turns a typed physical value into the raw one. 0x… and values without scaling stay exact.
export function toRaw(s, text) {
  text = String(text).trim().replace(',', '.');
  if (!text) throw new Error('Enter a value');
  const plain = s.factor === 1 && s.offset === 0;
  if (!s.float && plain) {
    if (!/^(?:-?\d+|0x[\da-f]+)$/i.test(text)) throw new Error('Enter a whole number or 0x…');
    return BigInt(text);
  }
  const raw = (Number(text) - s.offset) / s.factor;
  if (!Number.isFinite(raw)) throw new Error('Enter a number');
  if (s.float) return raw;
  const rounded = Math.round(raw);
  if (!Number.isSafeInteger(rounded) || Math.abs(raw - rounded) > Math.max(1e-7, Math.abs(raw) * 1e-12)) {
    throw new Error('Use steps of ' + Math.abs(s.factor) + (s.offset ? ' from ' + s.offset : ''));
  }
  return BigInt(rounded);
}

// path holds one function per level, codes the code to send for each. Every length counts
// what follows its own header. The bytes behind the payload stay zero.
export function encodeFunction(m, path, codes, payload) {
  const levels = [];
  let layout = m, base = 0;
  for (const fn of path) {
    levels.push({ layout, base });
    base += headerSize(layout);
    layout = fn.nested;
  }
  const end = base + payload.length;
  if (end > m.size) throw new Error('The payload does not fit into ' + m.size + ' bytes');
  const data = new Uint8Array(m.size);
  data.set(payload, base);
  levels.forEach(({ layout, base }, i) => {
    const [code, length] = layout.signals.map(s => ({ ...s, start: s.start + base * 8 }));
    const fn = path[i];
    if (hasCode(layout)) {
      if (!(codes[i] >= fn.code && codes[i] <= (fn.end ?? fn.code))) throw new Error('This code does not belong to ' + fn.name);
      pack(data, code, codes[i]);
    }
    if (!hasLength(layout)) return;
    const count = end - base - headerSize(layout);
    if (count >= 2 ** length.bits) throw new Error('The length of ' + fn.name + ' cannot count ' + count + ' bytes');
    pack(data, length, count);
  });
  return data;
}
