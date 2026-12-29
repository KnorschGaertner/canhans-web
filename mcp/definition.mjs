// Converts between the editor's messages and the JSON definitions an AI reads and writes.
import { decode, findFunction, functionHeader, hasCode, hasLength, headerSize, isSegmented, key, maxSize, sizeOfField } from '../dbc.js';

const fail = message => { throw new Error(message); };
// Editor drafts can hold missing numbers while someone is typing.
export const hexText = (n, width = 0) => Number.isInteger(n) ? '0x' + n.toString(16).toUpperCase().padStart(width, '0') : 'invalid';

const byteOrder = { type: 'string', enum: ['little', 'big'], description: 'little = Intel, big = Motorola. Required above 8 bits.' };
const code = description => ({ type: ['string', 'integer'], description });
const scaling = {
  factor: { type: 'number', description: 'physical = raw * factor + offset. Default 1.' },
  offset: { type: 'number', description: 'Default 0.' },
  unit: { type: 'string' },
  comment: { type: 'string', description: 'Free text: what the value means.' },
  labels: { type: 'object', additionalProperties: { type: 'string' }, description: 'Names for raw values, e.g. {"0":"Idle","1":"Running"}.' },
};
const name = { type: 'string', description: 'Letters, digits and _, not starting with a digit.' };
const signalSchema = {
  type: 'object', additionalProperties: false, required: ['name', 'bits'],
  properties: {
    name,
    start_byte: { type: 'integer', description: '0-based byte the signal starts in. Use it for byte-aligned signals, in either byte order.' },
    start_bit: { type: 'integer', description: 'DBC start bit, for signals that are not byte-aligned. Byte n holds bits 8n (least significant) to 8n+7. Little endian: position of the least significant bit. Big endian: position of the MOST significant bit. Give either start_byte or start_bit.' },
    bits: { type: 'integer', minimum: 1, maximum: 64 },
    byte_order: byteOrder,
    type: { type: 'string', enum: ['unsigned', 'signed', 'float'], description: 'Default unsigned. float needs 32 or 64 bits.' },
    ...scaling,
    min: { type: 'number' }, max: { type: 'number' },
    mux: { type: 'string', description: 'M for the one selector signal, m0, m1, ... for signals present only when the selector has that value. Leave out otherwise.' },
    mux_ranges: { type: 'array', items: { type: 'array', items: { type: 'integer' } }, description: 'Selector ranges [[first,last], ...] if one value is not enough.' },
  },
};
const fieldSchema = {
  type: 'object', additionalProperties: false, required: ['name'],
  properties: {
    name,
    byte: { type: 'integer', description: '0-based position in the payload of this function, after its code and length. Default: right after the previous field.' },
    type: { type: 'string', description: 'uint8 (default), uint16, uint24 ... uint64, int8 ... int64, float32 or float64.' },
    byte_order: byteOrder,
    ...scaling,
  },
};
const sizes = {
  code_bytes: { type: 'integer', minimum: 0, maximum: 4, description: 'Size of the function code. Default 2. With 0 there is exactly one function, which always applies.' },
  length_bytes: { type: 'integer', minimum: 0, maximum: 4, description: 'Size of the payload length after the code. Default 2. With 0 the payload reaches to the end.' },
  byte_order: { type: 'string', enum: ['little', 'big'], description: 'For code and length. Default big.' },
};
export const functionsSchema = {
  type: 'array',
  items: {
    type: 'object', additionalProperties: false,
    properties: {
      code: code('Function code, "0x10" or a decimal integer.'),
      code_end: code('Last code if the function covers a range.'),
      name: { type: 'string' },
      fields: { type: 'array', items: fieldSchema },
      nested: { type: 'object', description: 'Instead of fields: the payload starts with another code and length. Same shape as function_layout (code_bytes, length_bytes, byte_order, functions), to any depth.' },
    },
  },
};
export const layoutProperties = sizes;
export const messageSchema = {
  type: 'object', additionalProperties: false, required: ['id'],
  properties: {
    id: code('CAN ID, "0x123" or a decimal integer. Identifies the message to update.'),
    extended: { type: 'boolean', description: '29-bit ID. Default: true above 0x7FF.' },
    new_id: code('Changes the ID of an existing message.'),
    name,
    size: { type: 'integer', minimum: 0, maximum: maxSize, description: 'Payload length in bytes, default 8. For split messages the joined length.' },
    comment: { type: 'string' },
    can_fd: { type: 'boolean', description: 'Always on for 9 to 64 bytes unless iso_tp is set.' },
    iso_tp: { type: 'boolean', description: 'Split across several CAN frames (ISO 15765-2). Always on above 64 bytes. Define the joined data only, never the frame headers.' },
    sample: { type: 'string', description: 'A real frame as hex bytes, shown decoded in the editor.' },
    signals: { type: 'array', items: signalSchema, description: 'Signals at fixed positions. Replaces the complete list.' },
    function_layout: {
      type: 'object', additionalProperties: false, required: ['functions'],
      description: 'Instead of signals: the data starts with a function code and a payload length, and the code decides what follows.',
      properties: { ...sizes, functions: functionsSchema },
    },
  },
};

// Unknown keys are mostly typos, which would otherwise be lost without notice.
export function only(object, schema, where) {
  if (!object || typeof object !== 'object' || Array.isArray(object)) fail(where + ': expected an object');
  for (const k of Object.keys(object)) {
    if (!Object.hasOwn(schema, k)) fail(`${where}: unknown property "${k}". Use ${Object.keys(schema).join(', ')}`);
  }
}
const list = (value, where) => Array.isArray(value) ? value : fail(where + ': expected a list');
const text = (value, where) => typeof value === 'string' ? value : fail(where + ': expected text');
const flag = (value, where) => typeof value === 'boolean' ? value : fail(where + ': expected true or false');
export function number(value, where) {
  if (Number.isInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value)) return parseInt(value, 16);
  return fail(`${where}: use a hexadecimal string such as "0x1A" or a decimal integer, not ${JSON.stringify(value)}`);
}
export function bytes(value, where = 'data') {
  const digits = text(value, where).replace(/0x|[\s,]/gi, '');
  if (!/^(?:[a-f\d]{2})*$/i.test(digits) || digits.length > maxSize * 2) fail(where + ': expected hex bytes such as "00 01 FF"');
  return Uint8Array.from(digits.match(/../g) ?? [], b => parseInt(b, 16));
}
export const bytesText = data => Array.from(data, b => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');

function isLittle(value, bits, where) {
  if (value === undefined && bits > 8) fail(where + ': give byte_order (little or big) for values above 8 bits');
  if (value !== undefined && value !== 'little' && value !== 'big') fail(where + ': byte_order is little or big');
  return value !== 'big';
}
function labels(value = {}, where) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(where + ': labels is an object such as {"0":"Idle"}');
  for (const [raw, label] of Object.entries(value)) {
    if (!/^-?\d+$/.test(raw) || typeof label !== 'string' || !label.trim()) fail(where + ': labels map decimal raw values to nonempty text');
  }
  return value;
}
const common = (s, where) => ({
  name: text(s.name, where + ': name'), factor: s.factor ?? 1, offset: s.offset ?? 0,
  unit: text(s.unit ?? '', where + ': unit'), comment: text(s.comment ?? '', where + ': comment'),
});

function toSignal(s, where, old) {
  only(s, signalSchema.properties, where);
  where += ' / ' + s.name;
  const little = isLittle(s.byte_order, s.bits, where);
  if ((s.start_byte === undefined) === (s.start_bit === undefined)) fail(where + ': give either start_byte or start_bit');
  if (s.type !== undefined && !['unsigned', 'signed', 'float'].includes(s.type)) fail(where + ': type is unsigned, signed or float');
  // Below 8 bits, start_byte means the low bits of that byte in either byte order.
  const start = s.start_bit ?? s.start_byte * 8 + (little ? 0 : Math.min(8, s.bits) - 1);
  const signal = { ...common(s, where), start, bits: s.bits, little, signed: s.type === 'signed', float: s.type === 'float',
    values: { ...labels(s.labels, where) }, mux: text(s.mux ?? '', where + ': mux') };
  if (s.min !== undefined || s.max !== undefined) {
    if (!Number.isFinite(s.min) || !Number.isFinite(s.max)) fail(where + ': give min and max together');
    signal.range = s.min + '|' + s.max;
  }
  if (s.mux_ranges !== undefined) {
    signal.ranges = list(s.mux_ranges, where + ': mux_ranges').map(r => {
      if (!Array.isArray(r) || r.length !== 2 || !r.every(n => Number.isInteger(n) && n >= 0) || r[0] > r[1]) fail(where + ': mux_ranges needs [first, last] pairs');
      return [...r];
    });
    if (!signal.ranges.length) delete signal.ranges;
    else if (!/^m\d+$/.test(signal.mux)) fail(where + ': mux_ranges needs mux, for example m' + signal.ranges[0][0]);
  }
  if (old?.receivers) signal.receivers = old.receivers;
  return signal;
}
function toFields(fields, where) {
  let next = 0;
  return list(fields, where + ': fields').map(f => {
    only(f, fieldSchema.properties, where);
    const at = where + ' / ' + f.name;
    const type = String(f.type ?? 'uint8').match(/^(u?int|float)(8|16|24|32|40|48|56|64)$/);
    if (!type) fail(at + ': type is uint8 to uint64, int8 to int64, float32 or float64');
    const size = type[2] / 8, little = isLittle(f.byte_order, size * 8, at);
    const index = f.byte ?? next;
    next = index + size;
    return { index, ...common(f, at), size, little: size > 1 && little, signed: type[1] === 'int', float: type[1] === 'float',
      labels: Object.entries(labels(f.labels, at)).map(([v, label]) => ({ value: +v, label })) };
  });
}
function toLayout(spec, where, old, above) {
  only(spec, { ...sizes, functions: 1 }, where);
  if (spec.byte_order !== undefined && !['little', 'big'].includes(spec.byte_order)) fail(where + ': byte_order is little or big');
  const [oldCode, oldLength] = (old ?? above)?.signals ?? [];
  const layout = { functions: [], signals: functionHeader(spec.code_bytes ?? (oldCode ? oldCode.bits / 8 : 2),
    spec.length_bytes ?? (oldLength ? oldLength.bits / 8 : 2), spec.byte_order ? spec.byte_order === 'little' : !!oldCode?.little) };
  mergeFunctions(layout, list(spec.functions, where + ': functions'), where);
  return layout;
}
// Functions with a known code are updated, others are added.
export function mergeFunctions(layout, functions, where) {
  const seen = new Set();
  for (const spec of list(functions, where + ': functions')) {
    only(spec, functionsSchema.items.properties, where);
    const single = !hasCode(layout);
    if (spec.code === undefined && !single) fail(where + ': give each function a code');
    const code = spec.code === undefined ? layout.functions[0]?.code ?? 1 : number(spec.code, where + ': code');
    if (seen.has(code)) fail(`${where}: function code ${hexText(code)} is used twice`);
    seen.add(code);
    let fn = single ? layout.functions[0] : layout.functions.find(f => f.code === code);
    if (!fn) layout.functions.push(fn = { code, end: null, name: '', fields: [] });
    const at = `${where} › ${spec.name ?? (fn.name || hexText(code))}`;
    if (spec.name !== undefined) fn.name = text(spec.name, at + ': name');
    if (spec.code_end !== undefined) fn.end = number(spec.code_end, at + ': code_end');
    if (spec.fields && spec.nested) fail(at + ': give either fields or nested');
    if (spec.fields !== undefined) {
      fn.fields = toFields(spec.fields, at);
      delete fn.nested;
    }
    if (spec.nested !== undefined) {
      fn.nested = toLayout(spec.nested, at, fn.nested, layout);
      fn.fields = [];
    }
  }
}

// Finds a message by name or ID. Works on drafts, so names can be missing.
export function findMessage(messages, ref) {
  const named = messages.find(m => m.name === ref);
  if (named) return named;
  const isId = Number.isInteger(ref) || /^0x[0-9a-f]+$/i.test(ref);
  const found = isId ? messages.filter(m => m.id === number(ref, 'message')) : [];
  if (found.length > 1) fail(`${ref} exists as a standard and an extended ID. Use the name: ${found.map(m => m.name).join(', ')}`);
  return found[0] ?? fail(`No message ${JSON.stringify(ref)}. Available: ${messages.map(m => `${m.name} (${hexText(m.id, 3)})`).join(', ') || 'none'}`);
}
// Follows a list of codes to the function it names.
export function findPath(m, path) {
  const chain = [];
  let layout = m.functions ? m : null;
  for (const step of path) {
    const fn = layout && findFunction(layout, number(step, 'path'));
    if (!fn) fail(`${[m.name, ...chain.map(f => f.name)].join(' › ')} has no function ${step}`);
    chain.push(fn);
    layout = fn.nested;
  }
  return chain;
}

// Creates or updates one message in the list. Omitted properties keep their value.
export function defineMessage(messages, spec) {
  only(spec, messageSchema.properties, 'message');
  const id = number(spec.id, 'id');
  if (spec.extended !== undefined) flag(spec.extended, 'extended');
  const same = messages.filter(m => m.id === id && (spec.extended === undefined || m.ext === spec.extended));
  if (same.length > 1) fail(hexText(id) + ' exists as a standard and an extended ID. Give extended');
  let m = same[0];
  if (!m) {
    if (spec.new_id !== undefined) fail('No message ' + hexText(id) + ' to give a new_id');
    m = { id, ext: spec.extended ?? id > 0x7ff, name: 'Message_' + id.toString(16).toUpperCase(), size: 8, signals: [] };
    messages.push(m);
  }
  if (spec.new_id !== undefined) {
    m.id = number(spec.new_id, 'new_id');
    m.ext = m.ext || m.id > 0x7ff;
  }
  if (spec.name !== undefined) m.name = text(spec.name, 'name');
  const where = String(m.name);
  if (spec.size !== undefined) m.size = spec.size;
  if (spec.comment !== undefined) m.comment = text(spec.comment, where + ': comment');
  if (spec.can_fd !== undefined) m.fd = flag(spec.can_fd, where + ': can_fd');
  if (spec.iso_tp !== undefined) m.segmented = flag(spec.iso_tp, where + ': iso_tp');
  if (spec.signals && spec.function_layout) fail(where + ': give either signals or function_layout');
  if (spec.signals !== undefined) {
    const old = m.functions ? [] : m.signals;
    m.signals = list(spec.signals, where + ': signals').map(s => toSignal(s, where, old.find(o => o.name === s?.name)));
    delete m.functions;
  }
  if (spec.function_layout !== undefined) {
    Object.assign(m, toLayout(spec.function_layout, where, m.functions && m));
    delete m.tlv;
  }
  if (spec.sample !== undefined) {
    m.sample = bytesText(bytes(spec.sample, where + ': sample'));
    delete m.example;
  } else forgetExample(m);
  return m;
}
// The editor writes its own example again once the definition has changed.
export function forgetExample(m) {
  if (m.sample === m.example) delete m.sample;
  delete m.example;
}

function describeScaling(s, values) {
  const result = {};
  if ((s.factor ?? 1) !== 1) result.factor = s.factor;
  if (s.offset) result.offset = s.offset;
  if (s.unit) result.unit = s.unit;
  if (s.comment) result.comment = s.comment;
  if (Object.keys(values).length) result.labels = values;
  return result;
}
function describeSignal(s) {
  const result = { name: s.name, start_bit: s.start, bits: s.bits, byte_order: s.little ? 'little' : 'big',
    type: s.float ? 'float' : s.signed ? 'signed' : 'unsigned', ...describeScaling(s, s.values) };
  const [min, max] = (s.range ?? '').split('|').map(Number);
  if (max > min) Object.assign(result, { min, max });
  if (s.mux) result.mux = s.mux;
  if (s.ranges) result.mux_ranges = s.ranges;
  return result;
}
function describeField(f) {
  const size = sizeOfField(f);
  return { name: f.name, byte: f.index, type: (f.float ? 'float' : f.signed ? 'int' : 'uint') + size * 8,
    ...(size > 1 && { byte_order: f.little ? 'little' : 'big' }),
    ...describeScaling(f, Object.fromEntries(f.labels.map(l => [l.value, l.label]))) };
}
function describeLayout(layout) {
  const [code, length] = layout.signals;
  return {
    code_bytes: code.bits / 8, length_bytes: length.bits / 8, byte_order: code.little ? 'little' : 'big',
    functions: layout.functions.map(fn => ({
      code: hexText(fn.code, code.bits / 4), ...(fn.end !== null && fn.end !== undefined && fn.end !== fn.code && { code_end: hexText(fn.end, code.bits / 4) }),
      name: fn.name, ...(fn.nested ? { nested: describeLayout(fn.nested) } : { fields: fn.fields.map(describeField) }),
    })),
  };
}
// The result can be edited and passed to defineMessage again.
export function describeMessage(m) {
  return {
    id: hexText(m.id, 3), extended: !!m.ext, name: m.name, size: m.size,
    ...(m.comment && { comment: m.comment }),
    can_fd: !!m.fd || (m.size > 8 && !isSegmented(m)), iso_tp: isSegmented(m),
    ...(m.sample && m.sample !== m.example && { sample: m.sample }),
    ...(m.functions ? { function_layout: describeLayout(m) } : { signals: m.signals.map(describeSignal) }),
  };
}
export function summarize(m) {
  const functions = layout => layout.functions.map(fn => hexText(fn.code) + ' ' + fn.name + (fn.nested ? ' { ' + functions(fn.nested) + ' }' : '')).join(', ');
  return `${hexText(m.id, 3)}${m.ext ? ' extended' : ''} ${m.name}, ${m.size} bytes` +
    (m.functions ? `, functions: ${functions(m)}` : `, signals: ${m.signals.map(s => s.name).join(', ') || 'none'}`) + (m.tlv ? ', legacy TLV rules (read-only)' : '');
}
export { decode, hasCode, hasLength, headerSize, key, toLayout };
