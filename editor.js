import { functionHeader, headerSize, findFunction, writeDbc, validate, key, hex, decode, positions, readDbcFile } from './dbc.js';

const $ = id => document.getElementById('dbc-' + id);
function el(parent, tag, text = '', cls = '') {
  const node = document.createElement(tag);
  node.className = cls;
  node.textContent = text;
  parent.append(node);
  return node;
}
const row = parent => el(parent, 'div', '', 'row');
function button(parent, text, action) {
  const b = el(parent, 'button', text);
  b.onclick = action;
  return b;
}
function field(parent, label, value, update, options = {}) {
  const wrap = el(parent, 'label', label, options.long ? 'long' : '');
  const input = el(wrap, options.items ? 'select' : 'input');
  if (options.items) {
    for (const [v, title] of options.items) input.add(new Option(title, v));
  } else if (typeof value === 'boolean') {
    wrap.className = 'check';
    input.type = 'checkbox';
    input.checked = value;
    wrap.prepend(input);
  } else if (typeof value === 'number') {
    input.type = 'number';
    input.step = 'any';
  }
  input.value = value;
  input.placeholder = options.placeholder || '';
  input.oninput = () => update(input.type === 'checkbox' ? input.checked :
    input.type === 'number' ? input.valueAsNumber : input.value);
  return input;
}
const fromHex = str => /^(0x)?[0-9a-f]+$/i.test(str) ? parseInt(str, 16) : NaN;
const labelFor = m => '0x' + hex(m.id) + (m.ext ? 'x' : '') + ' · ' + m.name;
function signalAt(i) {
  return { name: 'Byte_' + i, start: i * 8, bits: 8, little: true, signed: false,
    factor: 1, offset: 0, unit: '', comment: '', values: {}, mux: '' };
}

const fields = $('fields'), preview = $('preview'), sample = $('sample');
let messages = [], selected = 0, filename = '', dirty = false, map, byteIndex = 0;
const current = () => messages[selected];
const selectedFunctions = new WeakMap();
const selectedFn = m => selectedFunctions.get(m) ?? m.functions[0];
const bytesOf = data => Array.from(data, b => hex(b).padStart(2, '0')).join(' ');
const canReplace = () => !dirty || confirm('Discard unsaved DBC changes?');
const error = message => { $('error').textContent = message; };
const between = parent => el(parent, 'div', '', 'between');
const card = () => el(fields, 'section', '', 'card');
const padded = (n, width) => '0x' + hex(n).padStart(width, '0');
const selectedButton = (parent, title, action, active) => {
  const b = button(parent, title, action);
  b.setAttribute('aria-pressed', String(active));
  return b;
};

function drawMenu() {
  const menu = $('messages');
  menu.replaceChildren();
  $('count').textContent = messages.length;
  const query = $('search').value.toLowerCase().trim();
  messages.forEach((m, i) => {
    if (!labelFor(m).toLowerCase().includes(query)) return;
    const b = selectedButton(menu, '', () => {
      selected = i;
      byteIndex = 0;
      render();
    }, i === selected);
    b.dataset.index = i;
    el(b, 'code', padded(m.id, 3) + (m.ext ? 'x' : ''));
    el(b, 'strong', m.name);
    el(b, 'small', m.size + ' B');
  });
  if (!menu.childElementCount) el(menu, 'p', 'No matching messages', 'muted small');
}
function previewData() {
  const bytes = sample.value.replace(/\s/g, '');
  if (!/^(?:[a-f\d]{2}){0,64}$/i.test(bytes)) {
    preview.textContent = 'Enter up to 64 hexadecimal bytes.';
    return;
  }
  preview.textContent = bytes ? decode(current(), Uint8Array.from(bytes.match(/../g), fromHex)) : 'Enter sample bytes to decode this message.';
}
function apply() {
  error('');
  $('title').textContent = filename || 'Untitled.dbc';
  $('status').textContent = dirty ? 'Unsaved changes' : filename === 'demo.dbc' ? 'Example database' : 'Ready';
  $('apply').disabled = $('save').disabled = true;
  try {
    validate(messages);
    for (const input of fields.querySelectorAll('input')) {
      if (!input.validity.valid) throw new Error(input.validationMessage);
    }
  } catch (e) {
    error(e.message);
    preview.textContent = 'Correct the definition to update the preview.';
    return;
  }
  $('save').disabled = $('apply').disabled = false;
  if (map) drawMap();
  previewData();
}
function change(rebuild = false) {
  dirty = true;
  if (rebuild) render();
  else apply();
}
function bind(parent, title, obj, prop, options) {
  return field(parent, title, obj[prop] ?? '', value => {
    obj[prop] = value;
    if (['bits', 'signed', 'factor', 'offset'].includes(prop)) delete obj.range;
    change();
  }, options);
}

function sampleFor(m, fn) {
  const size = Math.max(headerSize(m), Math.min(64, Math.trunc(m.size) || 0));
  const data = new Uint8Array(size);
  const view = new DataView(data.buffer);
  for (const [i, signal] of m.signals.entries()) {
    const n = i === 0 ? fn.code : size - headerSize(m);
    if (signal.bits === 8) data[signal.start >> 3] = n;
    else view.setUint16(signal.start >> 3, n, signal.little);
  }
  return bytesOf(data);
}
function pickFunction(m, fn) {
  selectedFunctions.set(m, fn);
  byteIndex = 0;
  m.sample = sampleFor(m, fn);
}
function switchLayout(m, functions) {
  if (!!m.functions === functions) return;
  if ((m.signals.length || m.tlv) && !confirm('Replace the fields in this message with a new layout?')) return;
  delete m.tlv;
  selectedFunctions.delete(m);
  byteIndex = 0;
  if (functions) {
    const data = sample.value.replace(/\s/g, '');
    const code = /^[a-f\d]{4}/i.test(data) ? fromHex(data.slice(0, 4)) : 1;
    m.signals = functionHeader();
    m.functions = [{ code, name: 'Function ' + hex(code), fields: [] }];
    if (!data) pickFunction(m, m.functions[0]);
  } else {
    delete m.functions;
    m.signals = [];
  }
  change(true);
}
function drawMessage(m) {
  const box = card();
  const top = between(box);
  const title = el(top, 'div', '', 'message-title');
  el(title, 'code', padded(m.id, 3));
  el(title, 'h2', m.name);
  el(title, 'span', m.size + ' bytes' + (m.fd || m.size > 8 ? ' · CAN FD' : ''), 'muted');
  const controls = el(top, 'div', '', 'tools');
  const tabs = el(controls, 'div', '', 'tabs');
  selectedButton(tabs, 'Fixed signals', () => switchLayout(m, false), !m.functions);
  selectedButton(tabs, 'Function codes', () => switchLayout(m, true), !!m.functions);
  const edit = button(controls, 'Edit message', () => {
    form.hidden = !form.hidden;
    edit.textContent = form.hidden ? 'Edit message' : 'Done';
    if (!form.hidden) form.querySelector('input').focus();
  });
  const form = el(box, 'div', '', 'settings');
  form.hidden = !m.editing;
  delete m.editing;
  if (!form.hidden) edit.textContent = 'Done';
  const line = row(form);
  field(line, 'CAN ID (hex)', hex(m.id), v => { m.id = fromHex(v); change(); });
  bind(line, 'Message name', m, 'name', { long: true });
  const size = bind(line, 'Length (bytes)', m, 'size');
  bind(line, 'Extended', m, 'ext');
  const fd = field(line, 'CAN FD', !!m.fd || m.size > 8, v => { m.fd = v; change(); });
  fd.disabled = m.size > 8;
  bind(line, 'Description', m, 'comment', { long: true });
  button(line, 'Remove', () => {
    if (!confirm('Remove ' + m.name + ' and its definitions?')) return;
    messages.splice(selected, 1);
    selected = 0;
    byteIndex = 0;
    if (!messages.length) add();
    else change(true);
  }).className = 'danger';
  form.oninput = () => {
    title.children[0].textContent = padded(m.id, 3);
    title.children[1].textContent = m.name;
    title.children[2].textContent = m.size + ' bytes' + (m.fd || m.size > 8 ? ' · CAN FD' : '');
    fd.disabled = m.size > 8;
    fd.checked = fd.disabled || !!m.fd;
    drawMenu();
  };
  size.onchange = () => {
    if (m.functions) {
      drawFunctionLayout(m);
      drawBytes(m);
    }
  };
}

function drawFunctionLayout(m) {
  const strip = $('layout');
  strip.replaceChildren();
  const start = headerSize(m), split = m.signals[0].bits / 8;
  for (const [a, b, label] of [[1, split, 'Function code'], [split + 1, start, 'Length'], [start + 1, m.size, 'Payload']]) {
    const part = el(strip, 'div');
    el(part, 'small', b < a ? 'No bytes' : a === b ? 'Byte ' + a : 'Bytes ' + a + '–' + b);
    el(part, 'strong', label);
  }
}
function drawFunctions(m) {
  const [code, length] = m.signals;
  const fn = selectedFn(m);
  const layout = el(fields.firstElementChild, 'div', '', 'layout');
  layout.id = 'dbc-layout';
  drawFunctionLayout(m);
  const options = el(fields.firstElementChild, 'details', '', 'header-options');
  el(options, 'summary', 'Header settings · ' + (code.little ? 'Little endian' : 'Big endian') + ' · Length excludes padding');
  const head = row(options);
  const widths = [[1, '1 byte'], [2, '2 bytes']];
  function headerChange(c, l, little) {
    m.signals = functionHeader(c, l, little);
    m.sample = sampleFor(m, fn);
    change(true);
    fields.querySelector('.header-options').open = true;
  }
  field(head, 'Function code width', code.bits / 8, v => headerChange(+v, length.bits / 8, code.little), { items: widths });
  field(head, 'Payload length width', length.bits / 8, v => headerChange(code.bits / 8, +v, code.little), { items: widths });
  field(head, 'Byte order', +code.little, v => headerChange(code.bits / 8, length.bits / 8, v === '1'),
    { items: [[0, 'Big endian · 00 01 = 1'], [1, 'Little endian · 01 00 = 1']], long: true });

  const box = card();
  const top = between(box);
  el(top, 'h2', 'Functions');
  button(top, '+ Function', () => {
    let n = 0;
    for (const f of [...m.functions].sort((a, b) => a.code - b.code)) {
      if (n < f.code) break;
      n = (f.end ?? f.code) + 1;
    }
    if (!Number.isInteger(n) || n >= 2 ** code.bits) return error('No free code in the current header width.');
    const next = { code: n, name: 'Function ' + hex(n), fields: [] };
    m.functions.push(next);
    pickFunction(m, next);
    change(true);
    $('code').focus();
    $('code').select();
  });
  const list = el(box, 'div', '', 'functions');
  const format = f => padded(f.code, code.bits / 4) + (f.end == null ? '' : '–' + padded(f.end, code.bits / 4));
  for (const f of m.functions) {
    const b = selectedButton(list, '', () => {
      if (f === fn) return;
      pickFunction(m, f);
      render();
    }, f === fn);
    el(b, 'code', format(f));
    el(b, 'strong', f.name);
  }
  const definition = row(box);
  field(definition, 'Code (hex)', hex(fn.code).padStart(code.bits / 4, '0'), v => {
    fn.code = fromHex(v);
    if (Number.isInteger(fn.code)) sample.value = m.sample = sampleFor(m, fn);
    change();
  }).id = 'dbc-code';
  field(definition, 'Through (optional)', fn.end == null ? '' : hex(fn.end),
    v => { fn.end = v ? fromHex(v) : null; change(); }, { placeholder: 'Single code' });
  bind(definition, 'Function name', fn, 'name', { long: true });
  definition.oninput = () => {
    const b = list.querySelector('[aria-pressed=true]');
    b.children[0].textContent = format(fn);
    b.children[1].textContent = fn.name;
  };
  const remove = button(definition, 'Remove function', () => {
    if (!confirm('Remove this function and its byte definitions?')) return;
    m.functions.splice(m.functions.indexOf(fn), 1);
    pickFunction(m, m.functions[0]);
    change(true);
  });
  remove.disabled = m.functions.length === 1;
  remove.className = 'danger';
  card().id = 'dbc-bytes';
  drawBytes(m);
}

function drawBytes(m) {
  const fn = selectedFn(m), start = headerSize(m);
  const box = $('bytes');
  box.replaceChildren();
  const count = Math.max(Number.isInteger(m.size) ? Math.min(64, m.size) - start : 0,
    ...fn.fields.map(f => f.index + 1), 0);
  const top = between(box);
  el(top, 'h2', 'Payload bytes');
  function define(index) {
    fn.fields.push({ index, name: 'Byte_' + (start + index + 1), comment: '', labels: [] });
  }
  button(top, 'Define all free bytes', () => {
    for (let i = 0; i < count; i++) if (!fn.fields.some(f => f.index === i)) define(i);
    change(true);
  }).disabled = fn.fields.length === count;
  if (!count) return el(box, 'p', 'Increase the message length to make space for the payload.', 'muted');
  byteIndex = Math.min(byteIndex, count - 1);
  const split = el(box, 'div', '', 'payload');
  const list = el(split, 'div', '', 'bytes');
  for (let i = 0; i < count; i++) {
    const f = fn.fields.find(f => f.index === i);
    const b = selectedButton(list, '', () => {
      byteIndex = i;
      if (!f) { define(i); change(); }
      drawBytes(m);
      if (!f) { $('byte-name').focus(); $('byte-name').select(); }
    }, byteIndex === i);
    el(b, 'code', 'Byte ' + (start + i + 1));
    el(b, 'strong', f?.name ?? '+ Define', f ? '' : 'muted');
    if (f?.labels.length) el(b, 'small', f.labels.length + ' values');
  }
  const chosen = list.querySelector('[aria-pressed=true]');
  list.scrollTop = chosen.offsetTop - list.offsetTop - 48;
  const right = el(split, 'div', '', 'inspector');
  const f = fn.fields.find(f => f.index === byteIndex);
  if (!f) {
    el(right, 'p', 'Select a byte to give it a name and assign meanings to its values.', 'muted');
    button(right, 'Define byte ' + (start + byteIndex + 1), () => chosen.click());
    return;
  }
  const names = row(right);
  bind(names, 'Byte name', f, 'name', { long: true }).id = 'dbc-byte-name';
  bind(names, 'Description', f, 'comment', { long: true, placeholder: 'Optional' });
  names.oninput = () => { chosen.querySelector('strong').textContent = f.name; };
  button(names, 'Clear', () => {
    if (f.labels.length && !confirm('Clear this byte and its value labels?')) return;
    fn.fields.splice(fn.fields.indexOf(f), 1);
    change(true);
  }).className = 'danger';
  const values = between(right);
  el(values, 'h3', 'Value labels');
  button(values, '+ Value', () => {
    let n = 0;
    while (f.labels.some(l => l.value === n)) n++;
    f.labels.push({ value: n, label: 'Value ' + n });
    change(true);
    const input = fields.querySelector('.value-pair:last-child label:last-of-type input');
    input.focus();
    input.select();
  }).disabled = f.labels.length >= 256;
  if (!f.labels.length) el(right, 'p', 'Shows the numeric value until you add labels, for example 0 = Off and 1 = On.', 'muted small');
  const labels = el(right, 'div', '', 'value-labels');
  for (const l of f.labels) {
    const pair = el(labels, 'div', '', 'value-pair');
    const number = bind(pair, 'Value', l, 'value');
    number.min = 0; number.max = 255; number.step = 1;
    bind(pair, 'Meaning', l, 'label');
    const remove = button(pair, '×', () => { f.labels.splice(f.labels.indexOf(l), 1); change(true); });
    remove.setAttribute('aria-label', 'Remove value ' + l.value);
  }
}
function drawMap() {
  const m = current();
  map.replaceChildren();
  const assigned = Array.from({ length: m.size }, () => []);
  for (const s of m.signals) {
    for (const byte of new Set(positions(s).map(b => b >> 3))) assigned[byte].push(s);
  }
  assigned.forEach((signals, i) => {
    const tlv = i >= m.tlv?.start;
    const title = tlv ? 'Reserved' : signals.map(s => s.name).join(', ') || '+ Define';
    const tile = button(map, '', () => {
      if (tlv) return;
      if (!signals.length) {
        m.signals.push(signalAt(i));
        change(true);
      }
      const index = signals.length ? m.signals.indexOf(signals[0]) : m.signals.length - 1;
      const input = fields.querySelectorAll('.signal')[index].querySelector('input');
      input.focus();
      input.select();
    });
    tile.disabled = tlv;
    if (signals.length || tlv) tile.className = 'assigned';
    el(tile, 'small', 'Byte ' + i);
    tile.append(title);
    tile.title = title;
  });
}
function drawSignal(m, s) {
  const box = el($('fixed'), 'div', '', 'signal');
  const top = row(box);
  bind(top, 'Signal name', s, 'name', { long: true });
  bind(top, 'Description', s, 'comment', { long: true, placeholder: 'What does it mean?' });
  bind(top, 'Start bit', s, 'start');
  bind(top, 'Bits', s, 'bits');
  bind(top, 'Factor', s, 'factor');
  bind(top, 'Offset', s, 'offset');
  bind(top, 'Unit', s, 'unit');
  button(top, 'Remove', () => { m.signals.splice(m.signals.indexOf(s), 1); change(true); });
  const details = el(box, 'details');
  el(details, 'summary', [s.little ? 'Intel' : 'Motorola', s.float ? 'Float' : s.signed ? 'Signed' : 'Unsigned',
    'Value labels & multiplexing'].join(' · '));
  const extra = row(details);
  field(extra, 'Byte order', +s.little, v => { s.little = v === '1'; change(); }, {
    items: [[1, 'Intel · little endian'], [0, 'Motorola · big endian']], long: true,
  });
  field(extra, 'Number type', s.float ? 'float' : s.signed ? 'signed' : 'unsigned', v => {
    s.float = v === 'float'; s.signed = v === 'signed'; delete s.range; change();
  }, { items: [['unsigned', 'Unsigned'], ['signed', 'Signed'], ['float', 'Float']] });
  if (s.ranges) el(extra, 'span', 'Mux cases: ' + s.ranges.map(r => r.join('–')).join(', '), 'small');
  else bind(extra, 'Multiplexer', s, 'mux', { placeholder: 'M, m0, m1…' });
  const labels = field(extra, 'Value labels', Object.entries(s.values).map(([v, name]) => v + '=' + name).join(', '), v => {
    const pairs = v.trim() ? v.split(/,\s*/).map(pair => pair.match(/^\s*(-?\d+)\s*=\s*(.+)$/)) : [];
    labels.setCustomValidity(pairs.includes(null) ? 'Use 0=Off, 1=On for value labels' : '');
    if (!pairs.includes(null)) s.values = Object.fromEntries(pairs.map(([, k, name]) => [k, name]));
    change();
  }, { long: true, placeholder: '0=Off, 1=On' });
  details.oninput = () => {
    details.querySelector('summary').textContent = [s.little ? 'Intel' : 'Motorola',
      s.float ? 'Float' : s.signed ? 'Signed' : 'Unsigned', 'Value labels & multiplexing'].join(' · ');
  };
}
function drawFixed(m) {
  const fields = card();
  fields.id = 'dbc-fixed';
  el(fields, 'h2', 'Fixed signals');
  el(fields, 'div', 'Click a byte to define or edit it. Byte 0 starts at bit 0. For multi-byte values, set Bits to 16, 24 or more.', 'small muted');
  map = el(fields, 'div', '', 'byte-map');
  const actions = row(fields);
  button(actions, 'Define all free bytes', () => {
    if ($('error').textContent) return;
    const used = new Set(m.signals.flatMap(positions).map(b => b >> 3));
    for (let i = 0; i < (m.tlv?.start ?? m.size); i++) if (!used.has(i)) m.signals.push(signalAt(i));
    change(true);
  });
  button(actions, '+ Signal', () => {
    if ($('error').textContent) return;
    const used = new Set(m.signals.flatMap(positions));
    let bit = 0;
    while (used.has(bit)) bit++;
    if (bit >= (m.tlv?.start ?? m.size) * 8) {
      preview.textContent = 'All fixed bits are in use. Shorten a field or increase the message length.';
      return;
    }
    m.signals.push({ ...signalAt(0), start: bit, bits: 1, name: 'Bit_' + bit });
    change(true);
  });
  for (const s of m.signals) drawSignal(m, s);
}

function render() {
  fields.replaceChildren();
  map = null;
  drawMenu();
  const m = current();
  drawMessage(m);
  if (m.functions) drawFunctions(m);
  else drawFixed(m);
  $('generate').hidden = !m.functions;
  sample.value = m.sample ?? (m.functions ? sampleFor(m, selectedFn(m)) : '');
  apply();
}

function add(frame) {
  let id = frame?.id ?? 0x123;
  if (!frame) while (messages.some(m => !m.ext && m.id === id)) id++;
  selected = messages.length;
  byteIndex = 0;
  messages.push({ id, name: 'Message_' + hex(id) + (frame?.ext ? 'x' : ''), ext: !!frame?.ext,
    size: frame?.data.length ?? 8, fd: !!frame?.fd, signals: [], editing: !frame });
  $('search').value = '';
  dirty = true;
  if (!frame) render();
}

function install(db, name, frame) {
  messages = db;
  filename = name;
  dirty = false;
  byteIndex = 0;
  $('search').value = '';
  selected = frame ? messages.findIndex(m => key(m) === key(frame)) : Math.max(0, messages.findIndex(m => m.functions));
  if (!frame && !messages.length) return add();
  if (selected < 0) add(frame);
  const m = current();
  if (frame) {
    m.sample = bytesOf(frame.data);
    if (m.functions && frame.data.length >= headerSize(m)) {
      const selector = m.signals[0];
      const code = selector.bits === 8 ? frame.data[0] : new DataView(frame.data.buffer, frame.data.byteOffset).getUint16(0, selector.little);
      const fn = findFunction(m, code);
      if (fn) selectedFunctions.set(m, fn);
    }
  } else if (name === 'demo.dbc' && m.id === 0x557 && !m.sample) {
    m.sample = '00 01 00 04 02 01 03 2A';
  }
  render();
}

async function load(file) {
  try {
    const db = await readDbcFile(file ?? await fetch('demo.dbc'));
    if (canReplace()) install(db, file?.name || 'demo.dbc');
  } catch (e) { error('Could not load DBC: ' + e.message); }
}

$('open').onclick = () => $('file').click();
$('file').onchange = e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) load(file);
};
$('demo').onclick = () => load();
$('new').onclick = () => { if (canReplace()) install([], ''); };
$('add').onclick = () => add();
$('search').oninput = drawMenu;
sample.oninput = () => {
  current().sample = sample.value;
  if (!$('save').disabled) previewData();
};
$('generate').onclick = () => {
  const m = current();
  sample.value = m.sample = sampleFor(m, selectedFn(m));
  previewData();
};
$('save').onclick = () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([writeDbc(messages)], { type: 'text/plain' }));
  a.download = filename || 'canhans.dbc';
  a.click();
  URL.revokeObjectURL(a.href);
  dirty = false;
  apply();
  $('status').textContent = 'DBC downloaded';
};
window.addEventListener('beforeunload', e => {
  if (dirty) { e.preventDefault(); e.returnValue = true; }
});

let analyzer = location.hash === '#analyzer' ? window.opener : null;
function sendDatabase() {
  analyzer.postMessage({ type: 'apply-dbc', messages, filename: filename || 'Untitled.dbc' }, location.origin);
}
$('apply').onclick = () => {
  if (!analyzer || analyzer.closed) {
    analyzer = window.open('index.html#from-editor', '_blank');
    if (!analyzer) error('Allow pop-ups to open the analyzer.');
  } else {
    sendDatabase();
    analyzer.focus();
  }
};
window.addEventListener('message', e => {
  if (e.origin !== location.origin || !analyzer || e.source !== analyzer) return;
  if (e.data?.type === 'edit' && !messages.length) {
    const { messages: db, filename: name, frame } = e.data;
    install(db, name, frame);
  } else if (e.data?.type === 'analyzer-ready') sendDatabase();
  else if (e.data?.type === 'dbc-applied') $('status').textContent = dirty ? 'Applied · File unsaved' : 'Applied to analyzer';
});
if (analyzer && !analyzer.closed) analyzer.postMessage({ type: 'editor-ready' }, location.origin);
else await load();
