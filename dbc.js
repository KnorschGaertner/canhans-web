// Fixed fields use DBC start bits. A Motorola start bit names the MSB.
export const key = m => m.id + (m.ext ? 0x80000000 : 0);
export const hex = n => n.toString(16).toUpperCase();
// Longer messages are split across CAN frames. Definitions only describe the joined data.
export const maxSize = 4095;
// fd is the only choice: it decides how much one frame carries. What does not fit is split.
// segmented asks for ISO-TP even if the message fits into one frame.
export const frameSize = m => m.fd ? 64 : 8;
export const isSegmented = m => !!m.segmented || m.size > frameSize(m);
const segmentedMarker = 'CANhans_ISOTP_v1';
export const types = ['hex', 'unsigned', 'signed', 'text', 'group'];
export const maxDepth = 4;
const identifier = /^[A-Za-z_]\w*$/;
const quoted = s => JSON.stringify(s);
// Escaped quotes and backslashes stay, a single backslash from other tools is literal.
const unquote = s => JSON.parse(s.replace(/\\(["\\])?/g, (all, escaped) => escaped ? all : '\\\\'));
const marker = 'CANhans_TLV_v1:';

export function positions(s) {
  if (!Number.isInteger(s.bits) || s.bits < 1 || s.bits > 64) return [];
  const bits = [];
  for (let b = s.start; bits.length < s.bits;) {
    bits.push(b);
    b += s.little ? 1 : b % 8 ? -1 : 15;
  }
  return bits;
}

// where names the definition at fault, so an editor can lead to it: the message m, then
// the path of functions with a field, or a fixed signal, and what is wrong with it.
function check(ok, message, where) {
  if (!ok) throw Object.assign(new Error(message), { where });
}

function checkTags(tags, depth) {
  check(depth <= maxDepth && Array.isArray(tags), 'Invalid TLV nesting');
  const used = new Set();
  for (const tag of tags) {
    check(Number.isInteger(tag.type) && tag.type >= 0 && tag.type <= 255 && !used.has(tag.type),
      'Use a unique tag from 00 to FF within each group');
    used.add(tag.type);
    check(typeof tag.name === 'string' && tag.name.trim() && types.includes(tag.kind), 'Name each TLV field and select a format');
    if (tag.kind === 'group') checkTags(tag.children, depth + 1);
  }
}

// One selector per message. Ranges stay compact even for large selector IDs.
function cases(s) {
  if (s.ranges) return s.ranges;
  if (!s.mux || s.mux === 'M') return [[-Infinity, Infinity]];
  const n = Number(s.mux.slice(1));
  return [[n, n]];
}

// The DBC carries the selector, byte fields and value tables. The comment identifies
// this editor layout and records what the signals cannot, see restoreFunctions.
// A function has byte fields or a nested layout { signals, functions } that starts
// at its first payload byte. Header positions are relative to their own layout.
// Version 2 marks nested layouts, which export as extended multiplexing. Version 3 marks
// layouts without a code or length. DBC has no empty signals, so it records the header sizes.
const functionMarker = /CANhans_Functions_v([123]):(?!.*CANhans_Functions_v[123]:)/s;
// A width of 0 bytes leaves the part out. Without a code the only function always applies,
// without a length the payload reaches to the end of the enclosing one.
export function functionHeader(codeBytes = 2, lengthBytes = 2, little = false) {
  const part = (name, offset, width, mux) => ({
    name, start: offset * 8 + (little ? 0 : 7), bits: width * 8, little, mux,
    signed: false, factor: 1, offset: 0, unit: '', comment: '', values: {},
  });
  return [part('FunctionCode', 0, codeBytes, 'M'), part('PayloadLength', codeBytes, lengthBytes, '')];
}

export const headerSize = layout => (layout.signals[0].bits + layout.signals[1].bits) / 8;
export const hasCode = layout => layout.signals[0].bits > 0;
export const hasLength = layout => layout.signals[1].bits > 0;
export const findFunction = (layout, code) => !hasCode(layout) ? layout.functions[0] : layout.functions.find(fn => code >= fn.code && code <= (fn.end ?? fn.code));
const hasNesting = m => m.functions.some(fn => fn.nested);
const hasOmission = layout => !hasCode(layout) || !hasLength(layout) || layout.functions.some(fn => fn.nested && hasOmission(fn.nested));

// The functions selected by a frame, from the outermost level inwards.
export const matchFunctions = (m, data) => decodeLevels(m, data).map(level => level.fn).filter(Boolean);

// A field takes 1 to 8 whole bytes. Without further properties it is one unsigned byte.
export const sizeOfField = f => f.size ?? 1;
export function fieldSignal(f, byte) {
  const size = sizeOfField(f), little = size === 1 || !!f.little;
  return {
    name: f.name, start: byte * 8 + (little ? 0 : 7), bits: size * 8, little, signed: !!f.signed, float: !!f.float,
    factor: f.factor ?? 1, offset: f.offset ?? 0, unit: f.unit ?? '', comment: f.comment,
    values: Object.fromEntries(f.labels.map(l => [l.value, l.label])),
  };
}
// The raw values that labels can name.
export function rawRange(f) {
  const bits = sizeOfField(f) * 8;
  const [low, high] = f.signed ? [-(2 ** (bits - 1)), 2 ** (bits - 1) - 1] : [0, 2 ** bits - 1];
  return [Math.max(low, Number.MIN_SAFE_INTEGER), Math.min(high, Number.MAX_SAFE_INTEGER)];
}

// Names carry the codes of all enclosing functions, so they stay unique per message.
function functionSignals(layout, nesting = hasNesting(layout), prefix = '', base = 0, inside = { mux: '' }) {
  const values = {};
  const [selector, length] = layout.signals.map(s => ({ ...s, ...inside, name: prefix + s.name, start: base * 8 + s.start }));
  Object.assign(selector, { values, mux: inside.mux + 'M' });
  const signals = [selector, length].filter(s => s.bits);
  const payload = base + headerSize(layout);
  for (const fn of layout.functions) {
    values[fn.code] = fn.name;
    const path = prefix + 'F' + fn.code + '_';
    const end = fn.end ?? fn.code;
    const scope = hasCode(layout) ? { mux: 'm' + fn.code, selector: selector.name } : inside;
    // Extended multiplexing needs a range for every signal, not only for real ranges.
    if (hasCode(layout) && (nesting || end !== fn.code)) scope.ranges = [[fn.code, end]];
    if (fn.nested) signals.push(...functionSignals(fn.nested, nesting, path, payload, scope));
    for (const field of fn.fields) {
      signals.push({ ...fieldSignal(field, payload + field.index), ...scope, name: path + field.name });
    }
  }
  return signals;
}

const functionRows = layout => layout.functions.map(fn =>
  [fn.code, fn.end ?? null, ...(fn.nested ? [functionRows(fn.nested)] : [])]);
// Without a code there is no value table for the name, so the row carries it.
const headerRows = layout => [layout.signals[0].bits / 8, layout.signals[1].bits / 8, +layout.signals[0].little,
  layout.functions.map(fn => [fn.code, hasCode(layout) ? fn.end ?? null : null, fn.nested ? headerRows(fn.nested) : null,
    ...(hasCode(layout) ? [] : [encodeURIComponent(fn.name)])])];
function layoutMarker(m) {
  const version = hasOmission(m) ? 3 : hasNesting(m) ? 2 : 1;
  return 'CANhans_Functions_v' + version + ':' + JSON.stringify(version === 3 ? headerRows(m) : functionRows(m));
}

// The comment as { code, length, little, rows }. Versions 1 and 2 leave the header sizes to the signals.
function readMarker(version, text) {
  const layout = spec => {
    const [code, length, little, rows] = version === '3' ? spec : [undefined, undefined, 0, spec];
    return { code, length, little: !!little, rows: rows.map(([code, end, nested, name]) =>
      ({ code, end: end ?? code, name: name && decodeURIComponent(name), nested: nested ? layout(nested) : undefined })) };
  };
  try { return layout(JSON.parse(text)); } catch { return undefined; }
}

// Rebuilds the functions from the multiplexing, so changes made in other tools count. The comment adds what
// a DBC cannot express: header parts of 0 bytes, ranges of functions without signals and the order.
// selectors names the multiplexer of each signal with a SG_MUL_VAL_ record.
function restoreFunctions(m, selectors) {
  const match = m.comment?.match(functionMarker);
  const spec = match && readMarker(match[1], m.comment.slice(match.index + match[0].length));
  if (match) m.comment = m.comment.slice(0, match.index).trimEnd();
  const switches = m.signals.filter(s => s.mux.endsWith('M'));
  // Without the comment, only the header names tell a function layout from other multiplexing.
  const isHeader = s => s.name.endsWith('FunctionCode');
  const length = m.signals.some(s => s.name.endsWith('PayloadLength'));
  if (!spec && !(switches.length && length && switches.every(isHeader))) return;
  // Without a record, names tell which of several selectors a signal belongs to.
  const parentOf = s => {
    if (selectors.has(s)) return switches.find(other => other.name === selectors.get(s));
    if (!/^m\d/.test(s.mux)) return undefined;
    const above = switches.filter(other => {
      const prefix = other.name.slice(0, -'FunctionCode'.length);
      return other !== s && isHeader(other) && s.name.startsWith(prefix) && /^F\d+_/.test(s.name.slice(prefix.length));
    });
    return above.sort((x, y) => y.name.length - x.name.length)[0] ?? switches.find(other => other !== s && other.mux === 'M');
  };
  const parents = new Map(m.signals.map(s => [s, parentOf(s)]));
  try { Object.assign(m, buildLayout(m, parents, spec)); }
  catch (e) {
    if (!(e instanceof Misfit)) throw e;
    // One level can still be shown as fixed signals. More levels need the function layout.
    if (switches.length > 1) throw new Error(e.message);
  }
}
class Misfit extends Error {}

function buildLayout(m, parents, spec) {
  const used = new Set();
  const misfit = s => { throw new Misfit(m.name + ' / ' + s.name + ': This signal does not fit the function codes. ' +
    'It needs whole bytes inside one function, after its code and length'); };
  // The first byte of a signal that takes whole bytes. One byte is the same in both byte orders.
  const byteOf = s => s.bits % 8 ? NaN : s.start % 8 === (s.little ? 0 : 7) ? s.start >> 3 : NaN;
  const rangesOf = (s, rows) => {
    if (s.ranges) return s.ranges;
    const code = parseInt(s.mux.slice(1));
    return [[code, rows.find(r => r.code === code)?.end ?? code]];
  };

  // scope holds the signals that are present whenever this layout is.
  function build(scope, spec, prefix, base, depth) {
    const coded = spec?.code !== 0;
    const selector = coded ? scope.find(s => s.mux.endsWith('M') && byteOf(s) === base && s.bits <= 32) : undefined;
    if (coded && !selector) misfit(scope[0] ?? m.signals[0]);
    const codeBytes = selector ? selector.bits / 8 : 0;
    const counted = spec?.length === 0 ? undefined : scope.find(s => s !== selector && byteOf(s) === base + codeBytes && s.bits <= 32 &&
      (s.name.endsWith('PayloadLength') || (spec && !s.mux.endsWith('M') && coded)));
    const wide = [selector, counted].find(s => s?.bits > 8) ?? selector ?? counted;
    const little = wide ? wide.little : spec.little;
    if (counted?.bits > 8 && counted.little !== little) misfit(counted);
    const signals = functionHeader(codeBytes, counted ? counted.bits / 8 : 0, little).map((part, i) => {
      const { ranges, ...found } = [selector, counted][i] ?? {};
      if (found.name) used.add([selector, counted][i]);
      return { ...found, ...part, ...(found.name && { signed: found.signed, float: found.float, factor: found.factor,
        offset: found.offset, unit: found.unit, comment: found.comment, values: found.values }) };
    });
    const layout = { signals, functions: [] };
    const payload = base + headerSize(layout);
    const rest = scope.filter(s => s !== selector && s !== counted);

    if (!coded) {
      const [row] = spec.rows;
      layout.functions.push(fill({ code: row.code, end: null, name: row.name }, rest, row, prefix, payload, depth));
      return layout;
    }
    if (rest.length) misfit(rest[0]);
    const rows = spec?.rows ?? [], names = selector.values;
    const children = m.signals.filter(s => parents.get(s) === selector).map(s => ({ s, ranges: rangesOf(s, rows) }));
    // Signals can cover different ranges. Every stretch with the same signals becomes one function.
    const edges = [...new Set(children.flatMap(c => c.ranges.flatMap(([a, b]) => [a, b + 1])))].sort((a, b) => a - b);
    const found = [];
    for (const [i, code] of edges.slice(0, -1).entries()) {
      const inside = children.filter(c => c.ranges.some(([a, b]) => code >= a && code <= b)).map(c => c.s);
      if (inside.length) found.push({ code, end: edges[i + 1] - 1, inside });
    }
    // Functions without signals exist only as names.
    const covered = code => found.some(f => code >= f.code && code <= f.end);
    const empty = Object.keys(names).map(Number).filter(code => code >= 0 && !covered(code));
    for (const code of empty) {
      const next = Math.min(...[...found.map(f => f.code), ...empty].filter(c => c > code));
      found.push({ code, end: Math.min(rows.find(r => r.code === code)?.end ?? code, next - 1), inside: [] });
    }
    const place = f => { const i = rows.findIndex(r => r.code === f.code); return i < 0 ? rows.length : i; };
    found.sort((a, b) => place(a) - place(b) || a.code - b.code);
    for (const { code, end, inside } of found) {
      const row = rows.find(r => r.code === code) ?? rows.find(r => code >= r.code && code <= r.end);
      const fn = { code, end: end === code ? null : end, name: names[code] ?? 'Function_' + hex(code) };
      layout.functions.push(fill(fn, inside, row, prefix, payload, depth));
    }
    return layout;
  }

  function fill(fn, scope, row, prefix, payload, depth) {
    fn.fields = [];
    const path = prefix + 'F' + fn.code + '_';
    if (scope.some(s => s.mux.endsWith('M')) || row?.nested?.code === 0) {
      fn.nested = build(scope, row?.nested, path, payload, depth + 1);
      return fn;
    }
    const names = new Set();
    for (const s of scope) {
      const index = byteOf(s) - payload;
      if (!(index >= 0)) misfit(s);
      used.add(s);
      // Export adds the codes in front of the name. They can be missing or outdated after changes elsewhere.
      const short = s.name.startsWith(path) ? s.name.slice(path.length) : s.name.replace(new RegExp(`^(?:F\\d+_){1,${depth}}`), '');
      const name = identifier.test(short) && !names.has(short) ? short : s.name;
      names.add(name);
      fn.fields.push({ index, name, comment: s.comment, size: s.bits / 8, little: s.little, signed: s.signed, float: !!s.float,
        factor: s.factor, offset: s.offset, unit: s.unit, labels: Object.entries(s.values).map(([v, label]) => ({ value: +v, label })) });
    }
    return fn;
  }

  const layout = build(m.signals.filter(s => !parents.get(s)), spec, '', 0, 1);
  const lost = m.signals.find(s => !used.has(s));
  if (lost) misfit(lost);
  return layout;
}

function validateFunctions(m) {
  check(!m.tlv, 'Define a function and its header');
  validateLayout(m, m.size, '', m, []);
}

// size counts the bytes from the start of this layout to the end of the message.
function validateLayout(m, size, path, message, trail) {
  const need = (ok, text, where) => check(ok, path + text, where && { m: message, ...where });
  need(m.signals.length === 2 && m.functions.length, 'Define a function and its header');
  const [code, length] = m.signals;
  need(code && length && [0, 8, 16, 24, 32].includes(code.bits) && [0, 8, 16, 24, 32].includes(length.bits) &&
    code.mux === 'M' && code.little === length.little && code.start === (code.little ? 0 : 7) &&
    length.start === code.start + code.bits, 'Invalid function header');
  need(headerSize(m) <= size, 'Header is longer than the ' + (path ? 'remaining payload' : 'message'), { part: 'size' });
  need(hasCode(m) || m.functions.length === 1, 'Without a function code there can be only one function', { path: [...trail, m.functions[0]], part: 'codeSize' });
  const ranges = [];
  for (const fn of m.functions) {
    const at = [...trail, fn], inCode = { path: at, part: 'code' };
    const last = hasCode(m) ? fn.end ?? fn.code : fn.code;
    need(Number.isInteger(fn.code) && fn.code >= 0 && Number.isInteger(last) && last >= fn.code &&
      (!hasCode(m) || last < 2 ** code.bits), 'Enter a valid function code or range within the header width', inCode);
    need(!ranges.some(([a, b]) => fn.code <= b && last >= a), 'Function codes must not overlap', inCode);
    ranges.push([fn.code, last]);
    need(fn.name?.trim(), 'Name each function', { path: at, part: 'functionName' });
    if (fn.nested) {
      need(!fn.fields.length, 'A payload has either byte fields or nested functions');
      validateLayout(fn.nested, size - headerSize(m), path + fn.name + ' › ', message, at);
      continue;
    }
    const names = new Set(), indices = new Set();
    for (const f of fn.fields) {
      const bytes = sizeOfField(f), end = f.index + bytes, inField = part => ({ path: at, field: f, part });
      need(Number.isInteger(bytes) && bytes >= 1 && bytes <= 8, 'A field takes 1 to 8 bytes', inField('type'));
      need(Number.isInteger(f.index) && f.index >= 0 && end + headerSize(m) <= size, 'Payload byte outside message or assigned twice', inField('name'));
      for (let i = f.index; i < end; i++) {
        need(!indices.has(i), 'Payload byte outside message or assigned twice', inField('name'));
        indices.add(i);
      }
      need(!f.float || bytes === 4 || bytes === 8, 'Decimal numbers (float) take 4 or 8 bytes', inField('type'));
      need(Number.isFinite(f.factor ?? 1) && f.factor !== 0 && Number.isFinite(f.offset ?? 0), f.name + ': Use a nonzero factor and a valid offset',
        inField(Number.isFinite(f.factor ?? 1) && f.factor !== 0 ? 'offset' : 'factor'));
      need(!hasLength(m) || end < 2 ** length.bits, 'The length field cannot count up to ' + f.name + '. Choose a larger length size', { path: at, part: 'lengthSize' });
      need(identifier.test(f.name) && !names.has(f.name), '“' + f.name + '”: Use a unique signal name per function with letters, digits and _', inField('name'));
      names.add(f.name);
      const used = new Set(), [low, high] = rawRange(f);
      for (const l of f.labels) {
        need(Number.isInteger(l.value) && l.value >= low && l.value <= high && !used.has(l.value) &&
          l.label.trim(), f.name + ' needs unique values from ' + low + ' to ' + high + ' with nonempty labels',
          { ...inField('label'), label: l });
        used.add(l.value);
      }
    }
  }
}

// One entry per function in the frame, from the outermost level inwards. Each payload
// ends with the enclosing one. items holds what is not part of a nested function.
export function decodeLevels(m, data) {
  const levels = [];
  for (let layout = m, offset = 0; layout;) {
    const [code, counted] = layout.signals.map(s => rawValue(s, data));
    if (code === null || counted === null) { levels.push({ truncated: true }); break; }
    const fn = findFunction(layout, code), start = headerSize(layout);
    const length = hasLength(layout) ? counted : BigInt(data.length - start);
    const payload = data.subarray(start, start + Number(length));
    offset += start;
    const nested = length ? fn?.nested : undefined;
    let used = 0;
    if (nested) {
      const inner = rawValue(nested.signals[1], payload);
      used = inner === null || !hasLength(nested) ? payload.length : headerSize(nested) + Number(inner);
    }
    const named = new Map(fn?.fields.map(f => [f.index, f]));
    const items = [];
    for (let i = used; i < payload.length;) {
      const field = named.get(i), number = offset + i + 1;
      if (field) items.push({ number, field, text: fieldText(field, i, payload) });
      else items.push({ number, value: payload[i], text: String(payload[i]) });
      i += field ? sizeOfField(field) : 1;
    }
    levels.push({ layout, fn, code, length, available: payload.length, items });
    layout = nested;
    data = payload;
  }
  return levels;
}

function fieldText(field, index, payload) {
  const s = fieldSignal(field, index), raw = rawValue(s, payload);
  if (raw === null) return 'truncated';
  // Loose equality compares numbers with BigInt by value.
  const label = field.labels.find(l => l.value == raw)?.label;
  return label ? label + ' [' + raw + ']' : physical(s, raw);
}
function physical(s, raw) {
  const scaled = s.factor === 1 && s.offset === 0 ? raw : Number((Number(raw) * s.factor + s.offset).toPrecision(14));
  return String(scaled) + (s.unit ? ' ' + s.unit : '');
}

function levelRows(levels) {
  const [level, ...inner] = levels;
  if (level.truncated) return [{ text: 'Truncated header', warn: true }];
  const name = level.fn?.name ?? 'Unknown';
  const rows = [hasCode(level.layout) ? { key: 'FunctionCode',
    text: '0x' + hex(level.code).padStart(level.layout.signals[0].bits / 4, '0') + ' (' + name + ')' } : { label: 'Function', text: name }];
  if (hasLength(level.layout)) rows.push({ key: 'Length', text: String(level.length) });
  if (inner.length) rows.push({ key: 'Payload', children: levelRows(inner) });
  for (const { number, field, value, text } of level.items) {
    rows.push(field ? { key: field.name || 'Byte ' + number, text, note: field.comment } : { key: 'Byte ' + number, text, number, byte: value });
  }
  if (level.available < level.length) rows.push({ text: 'Truncated payload (' + level.available + '/' + level.length + ')', warn: true });
  return rows;
}

export function validate(messages) {
  const ids = new Set(), names = new Set();
  for (const m of messages) {
    check(Number.isInteger(m.id) && m.id >= 0 && m.id <= (m.ext ? 0x1fffffff : 0x7ff), 'Invalid CAN ID. Select extended for IDs above 7FF', { m, part: 'id' });
    check(!ids.has(key(m)) && !names.has(m.name), 'Message IDs and names must be unique', { m, part: ids.has(key(m)) ? 'id' : 'messageName' });
    ids.add(key(m));
    names.add(m.name);
    check(identifier.test(m.name), 'Message names start with a letter or _ and use letters, digits and _', { m, part: 'messageName' });
    check(Number.isInteger(m.size) && m.size >= 0 && m.size <= maxSize, 'Message size must be 0–' + maxSize + ' bytes', { m, part: 'size' });
    if (m.functions) validateFunctions(m);
    if (m.tlv) {
      check(Number.isInteger(m.tlv.start) && m.tlv.start >= 0 && m.tlv.start < m.size, 'TLV start byte must be inside the message');
      checkTags(m.tlv.tags, 1);
    }
    const signals = new Set(), used = new Map();
    const switches = m.signals.filter(s => s.mux === 'M');
    check(switches.length <= 1, 'Multiple multiplexers are unsupported', { m, signal: switches[1], part: 'mux' });
    for (const s of m.functions ? m.signals.filter(s => s.bits) : m.signals) {
      const prefix = m.name + ' / ' + s.name + ': ', inSignal = part => ({ m, signal: s, part });
      check(identifier.test(s.name) && !signals.has(s.name), prefix + 'Use a unique identifier with letters, digits and _', inSignal('name'));
      signals.add(s.name);
      check(Number.isInteger(s.start) && s.start >= 0 && Number.isInteger(s.bits) && s.bits > 0 && s.bits <= 64, prefix + 'Invalid bit range',
        inSignal(Number.isInteger(s.start) && s.start >= 0 ? 'bits' : 'start'));
      check(Number.isFinite(s.factor) && s.factor !== 0 && Number.isFinite(s.offset), prefix + 'Use a nonzero factor and a valid offset',
        inSignal(Number.isFinite(s.factor) && s.factor !== 0 ? 'offset' : 'factor'));
      check(!/^m\d+M$/.test(s.mux), prefix + 'Nested multiplexers are supported only in function code layouts', inSignal('mux'));
      check(!s.mux || s.mux === 'M' || (switches.length && /^m\d+$/.test(s.mux)), prefix + 'Use M for a selector and m0, m1, … for its cases', inSignal('mux'));
      check(!s.ranges || switches.length, prefix + 'Missing multiplexer', inSignal('name'));
      check(!s.float || [32, 64].includes(s.bits), prefix + 'Float requires 32 or 64 bits', inSignal('bits'));
      for (const bit of positions(s)) {
        check(bit < (m.tlv?.start ?? m.size) * 8, prefix + 'Field extends past the fixed payload', inSignal('bits'));
        const prior = used.get(bit) ?? [];
        for (const [low, high] of cases(s)) {
          check(!prior.some(([a, b]) => low <= b && high >= a), prefix + 'Overlap at bit ' + bit, inSignal('start'));
          prior.push([low, high]);
        }
        used.set(bit, prior);
      }
    }
  }
}

export function readDbc(text) {
  const messages = [], byId = new Map(), extras = [], selectors = new Map();
  let m;
  for (const [index, raw] of text.replace(/\r/g, '').split('\n').entries()) {
    const line = raw.trim().replace(/^CM_\s+(SG_|BO_)\s+/, 'CM_ $1 ');
    const fail = () => { throw new Error('Unsupported or invalid DBC record at line ' + (index + 1)); };
    if (/^BO_\s/.test(line)) {
      const match = line.match(/^BO_\s+(\d+)\s+(\w+)\s*:\s*(\d+)\s+(\w+)/);
      if (!match) fail();
      const [, number, name, size, sender] = match;
      const n = Number(number);
      if (n === 3221225472 && name === 'VECTOR__INDEPENDENT_SIG_MSG') { m = null; continue; }
      const ext = n >= 0x80000000;
      m = { id: ext ? n - 0x80000000 : n, ext, name, size: +size, sender, signals: [] };
      messages.push(m);
      byId.set(n, m);
    } else if (/^SG_\s/.test(line) && m) {
      const match = line.match(/^SG_\s+(\w+)\s*(M|m\d+M?)?\s*:\s*(\d+)\s*\|\s*(\d+)\s*@([01])([+-])\s*\(([^,]+),([^)]+)\)\s*\[([^\]]*)\]\s*("(?:[^"\\]|\\.)*")\s*(.*)$/);
      if (!match) fail();
      const [, name, mux, start, bits, order, sign, factor, offset, range, unit, receivers] = match;
      m.signals.push({ name, mux: mux || '', start: +start, bits: +bits, little: order === '1', signed: sign === '-',
        factor: +factor, offset: +offset, range, unit: unquote(unit), receivers, comment: '', values: {} });
    } else if (/^BA_\s+"VFrameFormat"\s+BO_/.test(line)) {
      const match = line.match(/BO_\s+(\d+)\s+(14|15)\s*;/);
      if (match && byId.has(+match[1])) byId.get(+match[1]).fd = true;
    } else if (/^SG_MUL_VAL_\s/.test(line)) {
      const range = line.match(/^SG_MUL_VAL_\s+(\d+)\s+(\w+)\s+(\w+)\s+(.+);/);
      if (!range) fail();
      const msg = byId.get(+range[1]);
      const signal = msg?.signals.find(s => s.name === range[2]);
      if (!signal || !msg.signals.some(s => s.mux.endsWith('M') && s.name === range[3])) fail();
      if (selectors.has(signal) && selectors.get(signal) !== range[3]) fail();
      selectors.set(signal, range[3]);
      signal.ranges = range[4].split(',').map(pair => {
        const bounds = pair.trim().match(/^(\d+)\s*-\s*(\d+)$/);
        if (!bounds || +bounds[1] > +bounds[2]) fail();
        return [+bounds[1], +bounds[2]];
      });
    } else if (/^(CM_ (SG_|BO_)|VAL_|SIG_VALTYPE_)\s/.test(line)) extras.push(line);
  }
  check(messages.length, 'No CAN messages found in this DBC');
  for (const line of extras) {
    const record = line.match(/^(CM_ SG_|CM_ BO_|VAL_|SIG_VALTYPE_)\s+(\d+)\s+(.+)/);
    if (!record) continue;
    const [, kind, id, body] = record;
    const msg = byId.get(+id);
    if (!msg) continue;
    if (kind === 'CM_ BO_') {
      const comment = body.match(/^(".*")\s*;$/);
      if (!comment) continue;
      msg.comment = unquote(comment[1]);
      const at = msg.comment.lastIndexOf(marker);
      if (at >= 0) {
        msg.tlv = JSON.parse(decodeURIComponent(msg.comment.slice(at + marker.length)));
        msg.comment = msg.comment.slice(0, at).trimEnd();
      }
      continue;
    }
    const parts = body.match(/^(\w+)\s*([:\s].*)/);
    const s = parts && msg.signals.find(s => s.name === parts[1]);
    if (!s) continue;
    const value = parts[2].trim();
    if (kind === 'VAL_') {
      for (const pair of value.matchAll(/(-?\d+)\s+("(?:[^"\\]|\\.)*")/g)) s.values[pair[1]] = unquote(pair[2]);
    } else if (kind === 'CM_ SG_') {
      const comment = value.match(/^(".*")\s*;$/);
      if (comment) s.comment = unquote(comment[1]);
    } else s.float = /^:\s*[12]/.test(value);
  }
  for (const msg of messages) {
    restoreFunctions(msg, selectors);
    if (msg.comment?.endsWith(segmentedMarker)) {
      if (msg.size <= frameSize(msg)) msg.segmented = true;
      msg.comment = msg.comment.slice(0, -segmentedMarker.length).trimEnd();
    } else if (msg.size > 8 && msg.size <= 64) msg.fd = true; // Other tools may leave the attribute out.
  }
  validate(messages);
  return messages;
}

export function writeDbc(messages) {
  validate(messages);
  const nodes = new Set(), comments = [], values = [], floats = [], multiplex = [], definitions = [];
  for (const m of messages) {
    const id = key(m);
    const sender = m.sender || 'Vector__XXX';
    nodes.add(sender);
    definitions.push('', `BO_ ${id} ${m.name}: ${m.size} ${sender}`);
    const layout = m.functions && layoutMarker(m);
    const note = [m.comment, isSegmented(m) && segmentedMarker, layout, m.tlv && marker + encodeURIComponent(JSON.stringify(m.tlv))].filter(Boolean).join(' ');
    if (note) comments.push(`CM_ BO_ ${id} ${quoted(note)};`);
    for (const s of m.functions ? functionSignals(m) : m.signals) {
      const receivers = s.receivers || 'Vector__XXX';
      receivers.split(/\s*,\s*/).forEach(n => nodes.add(n));
      const format = `${s.start}|${s.bits}@${+s.little}${s.signed ? '-' : '+'}`;
      definitions.push(` SG_ ${s.name}${s.mux ? ' ' + s.mux : ''} : ${format} (${s.factor},${s.offset}) [${s.range || '0|0'}] ${quoted(s.unit)} ${receivers}`);
      const ref = id + ' ' + s.name;
      if (s.comment) comments.push(`CM_ SG_ ${ref} ${quoted(s.comment)};`);
      const pairs = Object.entries(s.values).map(([v, label]) => v + ' ' + quoted(label));
      if (pairs.length) values.push(`VAL_ ${ref} ${pairs.join(' ')};`);
      if (s.ranges) {
        const selector = s.selector ?? m.signals.find(other => other.mux === 'M').name;
        multiplex.push(`SG_MUL_VAL_ ${ref} ${selector} ${s.ranges.map(r => r.join('-')).join(', ')};`);
      }
      if (s.float) floats.push(`SIG_VALTYPE_ ${ref} : ${s.bits === 32 ? 1 : 2};`);
    }
  }
  nodes.delete('Vector__XXX');
  const attrs = [];
  if (messages.some(m => m.fd)) {
    attrs.push('BA_DEF_ BO_ "VFrameFormat" ENUM "StandardCAN","ExtendedCAN","reserved","J1939PG",' +
      '"reserved","reserved","reserved","reserved","reserved","reserved","reserved","reserved","reserved","reserved","StandardCAN_FD","ExtendedCAN_FD";',
      'BA_DEF_ "BusType" STRING ;', 'BA_DEF_DEF_ "VFrameFormat" "StandardCAN";', 'BA_DEF_DEF_ "BusType" "";', 'BA_ "BusType" "CAN FD";');
    for (const m of messages) attrs.push(`BA_ "VFrameFormat" BO_ ${key(m)} ${(m.fd ? 14 : 0) + +m.ext};`);
  }
  return ['VERSION ""', '', 'NS_ :', '', 'BS_:', '', 'BU_: ' + [...nodes].join(' '),
    ...definitions, '', ...comments, ...attrs, ...values, ...floats, ...multiplex, ''].join('\r\n');
}

function rawValue(s, data) {
  let n = 0n;
  const bits = positions(s);
  if (s.little) bits.reverse();
  for (const bit of bits) {
    if (bit >= data.length * 8) return null;
    n = (n << 1n) | BigInt((data[bit >> 3] >> (bit & 7)) & 1);
  }
  if (s.float) {
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, n);
    return s.bits === 32 ? view.getFloat32(4) : view.getFloat64(0);
  }
  return s.signed ? BigInt.asIntN(s.bits, n) : n;
}

function tagRows(data, tags) {
  const rows = [];
  for (let i = 0; i < data.length;) {
    const type = data[i++], len = data[i++];
    const tag = tags.find(t => t.type === type);
    const key = tag?.name || '0x' + hex(type).padStart(2, '0');
    if (len === undefined || i + len > data.length) { rows.push({ text: key + ': truncated', warn: true }); break; }
    const bytes = data.subarray(i, i + len);
    i += len;
    if (tag?.kind === 'group') { rows.push({ key, children: tagRows(bytes, tag.children) }); continue; }
    let value;
    if (tag?.kind === 'text') value = new TextDecoder().decode(bytes);
    else if (len && ['unsigned', 'signed'].includes(tag?.kind)) {
      let n = 0n;
      for (const b of bytes) n = (n << 8n) | BigInt(b);
      value = tag.kind === 'signed' ? BigInt.asIntN(len * 8, n) : n;
    } else value = Array.from(bytes, b => hex(b).padStart(2, '0')).join(' ');
    rows.push({ key, text: String(value) });
  }
  return rows;
}

// The decoded message as { name, note, rows }. A row has a key with a text or children. Rows without a key
// are remarks or, with a label, the only function of a layout. byte marks a byte without a definition.
export function decodeTree(m, data) {
  const tree = { name: m.name, note: m.comment, rows: [] };
  if (m.functions) {
    tree.rows = levelRows(decodeLevels(m, data));
    return tree;
  }
  const selector = m.signals.find(s => s.mux === 'M');
  const mode = selector && rawValue(selector, data);
  for (const s of m.signals) {
    if (s.ranges) {
      if (mode === null || !s.ranges.some(([a, b]) => mode >= a && mode <= b)) continue;
    } else if (s.mux && s.mux !== 'M' && s.mux !== 'm' + mode) continue;
    const raw = rawValue(s, data);
    tree.rows.push({ key: s.name, text: raw === null ? 'truncated' : s.values[raw] ?? physical(s, raw), note: s.comment, warn: raw === null });
  }
  if (m.tlv) tree.rows.push(...tagRows(data.subarray(m.tlv.start), m.tlv.tags));
  return tree;
}
// The same in a single line of text.
export function decode(m, data) {
  const flat = rows => rows.map(({ key, text, note, children }) => (key ? key + '=' : '') +
    (children ? '{' + flat(children) + '}' : text) + (note ? ' (' + note + ')' : '')).join(' · ');
  const { name, note, rows } = decodeTree(m, data);
  return [name, note, flat(rows)].filter(Boolean).join(' · ');
}

export async function readDbcFile(file) {
  const bytes = await file.arrayBuffer();
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { text = new TextDecoder('windows-1252').decode(bytes); }
  return readDbc(text);
}
