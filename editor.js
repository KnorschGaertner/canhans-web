import { functionHeader, headerSize, findFunction, matchFunctions, decodeLevels, isSegmented, maxSize, writeDbc, validate, key, hex, decode, positions, readDbcFile } from './dbc.js';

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
let messages = [], selected = 0, filename = '', dirty = false, map, byteIndex = 0, page = 0;
// Long messages show this many bytes at a time.
const pageSize = 64;
function showByte(i) {
  byteIndex = i;
  page = Math.floor(i / pageSize);
}
// Returns the first and last index on the page and adds the controls to switch it.
function pager(parent, count, first, draw) {
  page = Math.max(0, Math.min(page, Math.ceil(count / pageSize) - 1));
  const from = page * pageSize, to = Math.min(count, from + pageSize);
  if (count <= pageSize) return [from, to];
  const box = el(parent, 'span', '', 'pager');
  const go = (n, id) => {
    page = n;
    draw();
    $(id).focus();
  };
  const step = (text, n, id, label) => {
    const b = button(box, text, () => go(n, id));
    b.id = 'dbc-' + id;
    b.setAttribute('aria-label', label);
    b.disabled = n < 0 || n * pageSize >= count;
  };
  step('‹', page - 1, 'page-back', 'Previous bytes');
  const list = el(box, 'select');
  list.id = 'dbc-page';
  list.setAttribute('aria-label', 'Visible bytes');
  for (let i = 0; i * pageSize < count; i++) {
    list.add(new Option('Bytes ' + (first + i * pageSize) + '–' + (first + Math.min(count, (i + 1) * pageSize) - 1), i));
  }
  list.value = page;
  list.onchange = () => go(+list.value, 'page');
  step('›', page + 1, 'page-next', 'Next bytes');
  return [from, to];
}
const current = () => messages[selected];
// The open function of each message, as a path from the outside in. An empty path
// is the message itself. Messages and functions both act as containers of functions.
const selections = new WeakMap(), collapsed = new WeakSet();
const layoutOf = node => node.functions ? node : node.nested;
function pathOf(m) {
  const path = [];
  let layout = layoutOf(m);
  for (const fn of selections.get(m) ?? []) {
    if (!layout?.functions.includes(fn)) break;
    path.push(fn);
    layout = fn.nested;
  }
  return path;
}
// Where the header of every function on the path starts. When the path ends in a
// container, a last entry without fn stands for the functions inside it.
function levelsOf(m, path) {
  const levels = [];
  let layout = m, base = 0;
  for (const fn of [...path, undefined]) {
    if (!layout) break;
    levels.push({ layout, base, fn });
    base += headerSize(layout);
    layout = fn?.nested;
  }
  return levels;
}
function payloadStart(m, path) {
  const level = levelsOf(m, path)[path.length - 1];
  return level ? level.base + headerSize(level.layout) : 0;
}
const sizeOf = m => Math.max(0, Math.min(maxSize, Math.trunc(m.size) || 0));
const firstByte = fn => fn?.fields.length ? Math.min(...fn.fields.map(f => f.index)) : 0;
const countOf = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
const bytesOf = data => Array.from(data, b => hex(b).padStart(2, '0')).join(' ');
const canReplace = () => !dirty || confirm('Discard unsaved DBC changes?');
const error = message => { $('error').textContent = message; };
const between = parent => el(parent, 'div', '', 'between');
const card = () => el(fields, 'section', '', 'card');
const codeOf = (n, width) => '0x' + (Number.isInteger(n) ? hex(n) : '').padStart(width, Number.isInteger(n) ? '0' : '?');
const selectedButton = (parent, title, action, active) => {
  const b = button(parent, title, action);
  b.setAttribute('aria-pressed', String(active));
  return b;
};

function drawMenu() {
  const menu = $('messages');
  const { scrollTop, scrollLeft } = menu;
  menu.replaceChildren();
  $('count').textContent = messages.length;
  const query = $('search').value.toLowerCase().trim();
  messages.forEach((m, i) => {
    if (!labelFor(m).toLowerCase().includes(query)) return;
    const open = i === selected;
    const path = open && m.functions ? pathOf(m) : [];
    const line = el(menu, 'div', '', 'node message');
    const b = selectedButton(line, '', () => {
      selected = i;
      showByte(0);
      if (m.functions) selections.set(m, []);
      render();
    }, open && !path.length);
    b.dataset.index = i;
    el(b, 'code', codeOf(m.id, 3) + (m.ext ? 'x' : ''));
    el(b, 'strong', m.name);
    el(b, 'small', m.size + ' B');
    if (!open || !m.functions) return;
    line.classList.add('open');
    addButton(line, m, []);
    drawTree(menu, m, m, [], path);
  });
  if (!menu.childElementCount) el(menu, 'p', 'No matching messages', 'muted small');
  menu.scrollTop = scrollTop;
  menu.scrollLeft = scrollLeft;
}
function addButton(line, m, path) {
  const name = (path.at(-1) ?? m).name;
  const b = button(line, '+', () => addFunction(m, path));
  b.className = 'add';
  b.title = 'Add a function inside ' + name;
  b.setAttribute('aria-label', b.title);
  if (!hasRoom(m, path)) {
    b.disabled = true;
    b.title = 'No room for a function code and length inside ' + name;
  }
}
function drawTree(parent, m, layout, above, open) {
  const list = el(parent, 'ul', '', 'tree');
  for (const fn of layout.functions) {
    const path = [...above, fn];
    const item = el(list, 'li');
    const line = el(item, 'div', '', 'node');
    if (fn.nested) {
      const closed = collapsed.has(fn);
      const toggle = button(line, closed ? '▸' : '▾', () => {
        if (closed) collapsed.delete(fn);
        else collapsed.add(fn);
        drawMenu();
      });
      toggle.className = 'toggle';
      toggle.setAttribute('aria-expanded', String(!closed));
      toggle.setAttribute('aria-label', 'Functions inside ' + fn.name);
    } else el(line, 'span', '', 'toggle');
    const b = selectedButton(line, '', () => select(m, path), fn === open.at(-1));
    el(b, 'code', codeText(layout, fn));
    el(b, 'strong', fn.name);
    b.title = fn.name;
    addButton(line, m, path);
    if (fn.nested && !collapsed.has(fn)) drawTree(item, m, fn.nested, path, open);
  }
}
// Scrolls only the list, never the page.
function revealSelection() {
  const menu = $('messages'), b = menu.querySelector('[aria-pressed=true]');
  if (!b) return;
  const box = menu.getBoundingClientRect(), row = b.getBoundingClientRect();
  if (row.top < box.top) menu.scrollTop -= box.top - row.top + 8;
  else if (row.bottom > box.bottom) menu.scrollTop += row.bottom - box.bottom + 8;
  // Deep functions are indented past the edge. Show them with their + button.
  const left = menu.scrollLeft + row.left - box.left;
  menu.scrollLeft = left + row.width + 32 > menu.clientWidth ? left - 32 : 0;
}

const bytesFrom = text => {
  const bytes = (text ?? '').replace(/\s/g, '');
  return bytes.length <= maxSize * 2 && /^(?:[a-f\d]{2})*$/i.test(bytes) ? Uint8Array.from(bytes.match(/../g) ?? [], fromHex) : null;
};
function previewData() {
  const m = current(), data = bytesFrom(sample.value);
  $('unknown').replaceChildren();
  preview.replaceChildren();
  if (!data) preview.textContent = 'Enter up to ' + maxSize + ' hexadecimal bytes.';
  else if (!data.length) preview.textContent = 'Enter sample bytes to decode this message.';
  else if (m.functions) previewFunctions(m, data);
  else preview.textContent = decode(m, data);
}
// One line per function and byte, indented like the tree.
function previewFunctions(m, data) {
  const levels = decodeLevels(m, data);
  const line = (depth, text, cls = '') => {
    el(preview, 'div', text, 'line ' + cls).style.setProperty('--depth', depth);
  };
  levels.forEach((level, depth) => {
    if (level.truncated) return line(depth, 'The data ends before the function code and length are complete', 'issue');
    line(depth, codeOf(Number(level.code), level.layout.signals[0].bits / 4) + ' ' + (level.fn?.name ?? 'Unknown function') +
      ' · ' + countOf(Number(level.length), 'byte'), 'function');
  });
  levels.toReversed().forEach((level, i) => {
    if (level.truncated) return;
    const depth = levels.length - i;
    let unnamed = [];
    const flush = () => {
      if (unnamed.length) line(depth, (unnamed.length > 1 ? 'Bytes ' + unnamed[0].number + '–' + unnamed.at(-1).number :
        'Byte ' + unnamed[0].number) + ' = ' + bytesOf(unnamed.map(b => b.value)), 'unnamed');
      unnamed = [];
    };
    for (const b of level.bytes) {
      if (!b.field) { unnamed.push(b); continue; }
      flush();
      line(depth, b.field.name + ' = ' + (b.label ? b.label + ' [' + b.value + ']' : b.value) +
        (b.field.comment ? ' (' + b.field.comment + ')' : ''));
    }
    flush();
    if (level.available < level.length) {
      line(depth, 'Payload cut off: ' + level.available + ' of ' + countOf(Number(level.length), 'byte'), 'issue');
    }
  });
  const last = levels.at(-1);
  if (last.truncated || last.fn) return;
  const path = levels.slice(0, -1).map(l => l.fn);
  const code = Number(last.code);
  button($('unknown'), '+ Define ' + codeOf(code, last.layout.signals[0].bits / 4) + ' in ' + (path.at(-1) ?? m).name,
    () => addFunction(m, path, code));
}
function apply() {
  error('');
  $('title').textContent = filename || 'Untitled.dbc';
  $('status').textContent = dirty ? 'Unsaved changes' : filename === 'demo.dbc' ? 'Example database' : 'Ready';
  $('apply').disabled = $('save').disabled = true;
  drawMenu();
  if (current().functions) drawFrame(current());
  try {
    validate(messages);
    for (const input of fields.querySelectorAll('input')) {
      if (!input.validity.valid) throw new Error(input.validationMessage);
    }
  } catch (e) {
    error(e.message);
    $('unknown').replaceChildren();
    preview.textContent = 'Correct the definition to update the preview.';
    return;
  }
  $('save').disabled = $('apply').disabled = false;
  if (map) drawMap();
  previewData();
}
function change(rebuild = false) {
  dirty = true;
  const m = current();
  if (m?.functions && m.example && m.sample === m.example) {
    fill(m);
    sample.value = m.sample;
  }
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

// A complete example for the path. A container continues with its first function.
// The payload ends after the last named byte, the rest of the message is padding.
function sampleFor(m, path = pathOf(m)) {
  const chain = [...path];
  for (let layout = layoutOf(chain.at(-1) ?? m); layout; layout = layout.functions[0].nested) chain.push(layout.functions[0]);
  const data = new Uint8Array(Math.max(headerSize(m), sizeOf(m)));
  const leaf = chain.at(-1);
  const free = Math.max(0, data.length - payloadStart(m, chain));
  let length = leaf.fields.length ? Math.min(free, Math.max(...leaf.fields.map(f => f.index)) + 1) : free;
  const levels = levelsOf(m, chain).reverse();
  // Every length field on the way out has to be able to count the payload.
  let headers = 0;
  for (const { layout } of levels) {
    length = Math.max(0, Math.min(length, 2 ** layout.signals[1].bits - 1 - headers));
    headers += headerSize(layout);
  }
  for (const { layout, base, fn } of levels) {
    if (base + headerSize(layout) <= data.length) {
      for (const [signal, n] of [[layout.signals[0], fn.code], [layout.signals[1], length]]) {
        const at = base + (signal.start >> 3), width = signal.bits / 8;
        for (let i = 0; i < width; i++) data[at + (signal.little ? i : width - 1 - i)] = Math.floor(n / 256 ** i);
      }
    }
    length += headerSize(layout);
  }
  return bytesOf(data);
}
// Remembers the generated text, so it can follow edits without touching real frames.
function fill(m, path) {
  m.sample = m.example = sampleFor(m, path);
}
// Keep recorded or typed bytes as long as they still lead to the path.
function matches(m, path) {
  const data = bytesFrom(m.sample);
  if (!data?.length) return false;
  const found = matchFunctions(m, data);
  return path.every((fn, i) => fn === found[i]);
}
function keepSample(m, path) {
  if (!matches(m, path)) fill(m, path);
}
function open(m, path) {
  selections.set(m, path);
  showByte(firstByte(path.at(-1)));
  for (const node of path.slice(0, -1)) collapsed.delete(node);
}
function select(m, path) {
  open(m, path);
  keepSample(m, path);
  render();
}
const hasRoom = (m, path) => !!layoutOf(path.at(-1) ?? m) || payloadStart(m, path) + 2 <= m.size;

function freeCode(layout) {
  const limit = 2 ** layout.signals[0].bits;
  let n = 1;
  for (const f of layout.functions.toSorted((a, b) => a.code - b.code)) {
    if (n < f.code) break;
    n = Math.max(n, (f.end ?? f.code) + 1);
  }
  if (n < limit) return n;
  return findFunction(layout, 0) ? NaN : 0;
}
// Turns the payload of a function into a container and suggests its first code.
function nest(m, path) {
  const fn = path.at(-1);
  if (fn.fields.length && !confirm('Replace the ' + countOf(fn.fields.length, 'named byte') + ' of ' + fn.name + ' with functions?')) return;
  const start = payloadStart(m, path);
  const [code, length] = levelsOf(m, path)[path.length - 1].layout.signals;
  const wide = start + (code.bits + length.bits) / 8 <= m.size;
  fn.nested = { signals: functionHeader(wide ? code.bits / 8 : 1, wide ? length.bits / 8 : 1, code.little), functions: [] };
  fn.fields = [];
  collapsed.delete(fn);
  // A recorded frame already contains a code. Zeros come from the generated example.
  const bytes = matches(m, path) ? [...bytesFrom(m.sample).subarray(start, start + (wide ? code.bits / 8 : 1))] : [];
  if (code.little) bytes.reverse();
  return bytes.reduce((n, b) => n * 256 + b, 0) || 1;
}
function addFunction(m, path, code, stay = false) {
  const node = path.at(-1) ?? m;
  if (!layoutOf(node)) {
    code = nest(m, path);
    if (code === undefined) return;
  }
  const layout = layoutOf(node);
  code ??= freeCode(layout);
  if (Number.isNaN(code)) return error('All codes are in use. Choose a larger code size.');
  const fn = { code, end: null, name: 'Function_' + hex(code), fields: [] };
  layout.functions.push(fn);
  collapsed.delete(node);
  open(m, stay ? path : [...path, fn]);
  keepSample(m, [...path, fn]);
  change(true);
  if (stay) return;
  $('code').focus();
  $('code').select();
}
function removeFunction(m, path) {
  const fn = path.at(-1), above = path.slice(0, -1), parent = above.at(-1) ?? m;
  const inside = fn.nested ? ' and everything inside it' : '';
  if (!confirm('Remove ' + fn.name + inside + '?')) return;
  const layout = layoutOf(parent);
  layout.functions.splice(layout.functions.indexOf(fn), 1);
  if (!layout.functions.length) delete parent.nested;
  open(m, above);
  fill(m, above);
  change(true);
}
function switchLayout(m, functions) {
  if (!!m.functions === functions) return;
  if ((m.functions || m.signals.length || m.tlv) && !confirm('Replace the fields in this message with a new layout?')) return;
  delete m.tlv;
  showByte(0);
  if (functions) {
    const data = bytesFrom(sample.value);
    const code = data?.length > 1 ? data[0] * 256 + data[1] : 1;
    m.signals = functionHeader();
    m.functions = [{ code, end: null, name: 'Function_' + hex(code), fields: [] }];
    selections.set(m, m.functions.slice());
    if (!data?.length) delete m.sample;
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
  el(title, 'code', codeOf(m.id, 3));
  el(title, 'h2', m.name);
  el(title, 'span', m.size + ' bytes', 'muted');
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
  bind(line, 'Description', m, 'comment', { long: true });
  button(line, 'Remove', () => {
    if (!confirm('Remove ' + m.name + ' and its definitions?')) return;
    messages.splice(selected, 1);
    selected = 0;
    showByte(0);
    if (!messages.length) add();
    else change(true);
  }).className = 'danger';
  // How the data travels does not matter for its definition, so it stays out of the way.
  const transport = el(form, 'details');
  el(transport, 'summary', 'CAN transport · set automatically');
  const wires = row(transport);
  const split = field(wires, 'Split across several CAN frames (ISO-TP)', isSegmented(m), v => { m.segmented = v; change(); });
  const fd = field(wires, 'CAN FD', !!m.fd, v => { m.fd = v; change(); });
  const showTransport = () => {
    split.disabled = m.size > 64;
    split.checked = isSegmented(m);
    fd.disabled = m.size > 8 && !split.checked;
    fd.checked = fd.disabled || !!m.fd;
  };
  showTransport();
  form.oninput = () => {
    title.children[0].textContent = codeOf(m.id, 3);
    title.children[1].textContent = m.name;
    title.children[2].textContent = m.size + ' bytes';
    showTransport();
  };
  size.onchange = () => { if (m.functions) drawDetail(m); };
}

// The whole message in order: one group per function on the path, then its data.
function drawFrame(m) {
  const box = $('frame');
  const scroll = box.querySelector('.long .cells')?.scrollTop ?? 0;
  box.replaceChildren();
  const path = pathOf(m), fn = path.at(-1), size = sizeOf(m);
  const data = bytesFrom(matches(m, path) ? m.sample : sampleFor(m));
  const group = (title, cls, depth) => {
    const g = el(box, 'div', '', 'group ' + cls);
    const head = depth === undefined ? el(g, 'span', title, 'group-title') : button(g, title, () => select(m, path.slice(0, depth + 1)));
    head.classList.add('group-title');
    head.title = title;
    if (depth === path.length - 1) head.setAttribute('aria-current', 'true');
    return el(g, 'div', '', 'cells');
  };
  const cell = (parent, tag, i, text, cls) => {
    const c = el(parent, tag, '', 'cell ' + cls);
    el(c, 'small', i + 1);
    el(c, 'code', i < data.length ? hex(data[i]).padStart(2, '0') : '··');
    el(c, 'span', text);
    c.title = 'Byte ' + (i + 1) + ' · ' + text;
    return c;
  };
  for (const [depth, level] of levelsOf(m, path).entries()) {
    const { layout, base } = level;
    const cells = level.fn ? group(codeText(layout, level.fn) + ' ' + level.fn.name, '', depth) : group('Function inside', 'any');
    const split = base + layout.signals[0].bits / 8, end = base + headerSize(layout);
    for (let i = base; i < end; i++) {
      const part = i < split ? 'code' : 'length';
      const c = cell(cells, 'button', i, i < split ? 'Code' : 'Length', 'is-' + part);
      c.title += ' · click to change its size';
      c.onclick = () => {
        if (level.fn && level.fn !== fn) select(m, path.slice(0, depth + 1));
        const input = $((level.fn ? 'own-' : 'inside-') + part);
        input.focus();
        input.scrollIntoView({ block: 'nearest' });
      };
    }
  }
  if (!fn || fn.nested) {
    const { layout, base } = levelsOf(m, path).at(-1);
    const start = base + headerSize(layout);
    if (start < size) {
      el(group('Payload', 'any'), 'div', (start + 1 === size ? 'Byte ' : 'Bytes ' + (start + 1) + '–') + size +
        ' · depends on the function', 'rest muted small');
    }
    return;
  }
  const start = payloadStart(m, path);
  const count = Math.max(size - start, ...fn.fields.map(f => f.index + 1));
  if (count < 1) return;
  const cells = group('Data · click a byte to name it', count > 16 ? 'data long' : 'data');
  const [from, to] = pager(cells.previousSibling, count, start + 1, () => drawFrame(m));
  for (let i = from; i < to; i++) {
    const f = fn.fields.find(f => f.index === i);
    const c = cell(cells, 'button', start + i, f ? f.name : '+', 'is-data' + (f ? ' named' : ''));
    c.dataset.byte = i;
    c.setAttribute('aria-label', 'Byte ' + (start + i + 1) + (f ? ' ' + f.name : ', not named'));
    c.setAttribute('aria-pressed', String(!!f && i === byteIndex));
    c.onclick = () => {
      showByte(i);
      if (!f) {
        defineByte(fn, start, i);
        change();
      } else drawFrame(m);
      drawByte(m);
      if (f) return box.querySelector(`[data-byte="${i}"]`).focus({ preventScroll: true });
      $('byte-name').focus();
      $('byte-name').select();
    };
  }
  cells.scrollTop = scroll;
}

const codeText = (layout, f) => codeOf(f.code, layout.signals[0].bits / 4) +
  (f.end == null ? '' : '–' + codeOf(f.end, layout.signals[0].bits / 4));
const defineByte = (fn, start, index) => fn.fields.push({ index, name: 'Byte_' + (start + index + 1), comment: '', labels: [] });

function drawFunctions(m) {
  const frame = el(fields.firstElementChild, 'div', '', 'frame');
  frame.id = 'dbc-frame';
  card().id = 'dbc-detail';
  drawDetail(m);
}
function drawDetail(m) {
  const box = $('detail');
  box.replaceChildren();
  const path = pathOf(m), fn = path.at(-1);
  if (!fn) return drawContents(m, path, box);
  const { layout } = levelsOf(m, path)[path.length - 1];
  const top = between(box);
  const title = el(top, 'div', '', 'message-title');
  el(title, 'h2', fn.name);
  const above = [m, ...path.slice(0, -1)].map(n => n.name);
  if (above.length > 4) above.splice(1, above.length - 3, '…');
  el(title, 'span', 'in ' + above.join(' › '), 'muted small');
  const remove = button(top, 'Remove', () => removeFunction(m, path));
  remove.className = 'danger';
  remove.disabled = path.length === 1 && m.functions.length === 1;
  if (remove.disabled) remove.title = 'A message needs at least one function';
  const definition = row(box);
  bind(definition, 'Function name', fn, 'name', { long: true }).id = 'dbc-name';
  const recode = () => {
    keepSample(m, path);
    sample.value = m.sample;
    change();
  };
  field(definition, 'Code (hex)', hex(fn.code).padStart(layout.signals[0].bits / 4, '0'),
    v => { fn.code = fromHex(v); recode(); }).id = 'dbc-code';
  field(definition, 'Last code, for a range', fn.end == null ? '' : hex(fn.end),
    v => { fn.end = v ? fromHex(v) : null; recode(); }, { placeholder: 'Same code' });
  drawFormat(m, box, layout, 'own', 'Shared by all functions in ' + (path.at(-2) ?? m).name + '. The length counts the payload without padding.');
  definition.oninput = () => { title.firstChild.textContent = fn.name; };

  el(box, 'h3', 'What is in the payload?', 'question');
  const choices = el(box, 'div', '', 'choices');
  const choice = (name, text, active, action) => {
    const b = selectedButton(choices, '', () => { if (!active) action(); }, active);
    el(b, 'strong', name);
    el(b, 'span', text, 'muted small');
    return b;
  };
  choice('Data', 'Name each byte and its values', !fn.nested, () => {
    if (!confirm('Remove the ' + countOf(fn.nested.functions.length, 'function') + ' inside ' + fn.name + '?')) return;
    delete fn.nested;
    open(m, path);
    fill(m, path);
    change(true);
  });
  const inside = choice('More functions', 'Again a function code, length and payload', !!fn.nested,
    () => addFunction(m, path, undefined, true));
  if (!hasRoom(m, path)) {
    inside.disabled = true;
    inside.lastChild.textContent = 'Needs 2 free bytes. Increase the message length.';
  }
  if (fn.nested) return drawContents(m, path, box);
  el(box, 'div').id = 'dbc-byte';
  drawByte(m);
}

const summary = fn => fn.nested ? countOf(fn.nested.functions.length, 'function') + ' inside' :
  fn.fields.toSorted((a, b) => a.index - b.index).map(f => f.name).join(', ') || 'Nothing defined yet';
function drawContents(m, path, box) {
  const node = path.at(-1) ?? m, layout = layoutOf(node);
  const top = between(box);
  el(top, path.length ? 'h3' : 'h2', 'Functions inside ' + node.name);
  button(top, '+ Function', () => addFunction(m, path));
  const list = el(box, 'div', '', 'contents');
  for (const f of layout.functions) {
    const b = button(list, '', () => select(m, [...path, f]));
    el(b, 'code', codeText(layout, f));
    el(b, 'strong', f.name);
    el(b, 'span', summary(f), 'muted small');
    el(b, 'span', '›', 'muted');
  }
  drawFormat(m, box, layout, 'inside', 'Every function inside ' + node.name + ' starts with this code and length.');
}
// The sizes of the function code and length that all functions of a layout share.
function drawFormat(m, box, layout, id, note) {
  const [code, length] = layout.signals;
  const line = row(box);
  const add = (name, title, value, items, update) => {
    const input = field(line, title, value, v => {
      layout.signals = functionHeader(...update(+v));
      change(true);
      $(id + '-' + name)?.focus();
    }, { items });
    input.id = 'dbc-' + id + '-' + name;
  };
  const sizes = [1, 2, 3, 4].map(n => [n, countOf(n, 'byte')]);
  const c = code.bits / 8, l = length.bits / 8, little = code.little;
  add('code', 'Function code size', c, sizes, v => [v, l, little]);
  add('length', 'Length size', l, sizes, v => [c, v, little]);
  if (c + l > 2) add('order', 'Byte order', +little, [[0, 'Big endian · 00 01 = 1'], [1, 'Little endian · 01 00 = 1']], v => [c, l, !!v]);
  el(box, 'p', note, 'muted small note');
}

function drawByte(m) {
  const path = pathOf(m), fn = path.at(-1), start = payloadStart(m, path), size = sizeOf(m);
  const box = $('byte');
  box.replaceChildren();
  const f = fn.fields.find(f => f.index === byteIndex);
  const free = Array.from({ length: Math.max(0, size - start) }, (_, i) => i).filter(i => !fn.fields.some(f => f.index === i));
  const top = between(box);
  el(top, 'h3', f ? 'Byte ' + (start + f.index + 1) : 'Data bytes');
  const tools = el(top, 'div', '', 'tools');
  if (free.length) {
    const long = size - start > pageSize;
    button(tools, long ? 'Name all visible bytes' : fn.fields.length ? 'Name all other bytes' : 'Name all bytes', () => {
      const shown = free.filter(i => !long || Math.floor(i / pageSize) === page);
      for (const i of shown) defineByte(fn, start, i);
      if (shown.length) showByte(shown[0]);
      change(true);
    });
  }
  if (!f) {
    el(box, 'p', free.length ? 'Click a + byte in the frame above to give it a name and explain its values.' :
      size > start ? 'Click a byte in the frame above to edit it.' :
        'This function has no payload bytes. That is fine for a plain command. Otherwise increase the message length.', 'muted small');
    return;
  }
  button(tools, 'Clear byte', () => {
    if (f.labels.length && !confirm('Clear ' + f.name + ' and its value labels?')) return;
    fn.fields.splice(fn.fields.indexOf(f), 1);
    showByte(firstByte(fn));
    change(true);
  }).className = 'danger';
  const names = row(box);
  bind(names, 'Byte name', f, 'name', { long: true }).id = 'dbc-byte-name';
  bind(names, 'Description', f, 'comment', { long: true, placeholder: 'Optional' });
  const values = between(box);
  el(values, 'h3', 'Value labels');
  button(values, '+ Value', () => {
    let n = 0;
    while (f.labels.some(l => l.value === n)) n++;
    f.labels.push({ value: n, label: 'Value ' + n });
    change();
    drawByte(m);
    const input = box.querySelector('.value-pair:last-child label:last-of-type input');
    input.focus();
    input.select();
  }).disabled = f.labels.length >= 256;
  if (!f.labels.length) el(box, 'p', 'Shows the number until you add labels, for example 0 = Off and 1 = On.', 'muted small');
  const labels = el(box, 'div', '', 'value-labels');
  for (const l of f.labels) {
    const pair = el(labels, 'div', '', 'value-pair');
    const number = bind(pair, 'Value', l, 'value');
    number.min = 0; number.max = 255; number.step = 1;
    bind(pair, 'Meaning', l, 'label');
    const remove = button(pair, '×', () => {
      f.labels.splice(f.labels.indexOf(l), 1);
      drawByte(m);
      change();
    });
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
  const pages = map.previousSibling;
  pages.replaceChildren();
  const [from, to] = pager(pages, m.size, 0, drawMap);
  assigned.slice(from, to).forEach((signals, at) => {
    const i = from + at;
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
  el(fields, 'div');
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
  const m = current();
  drawMessage(m);
  if (m.functions) drawFunctions(m);
  else drawFixed(m);
  $('generate').hidden = !m.functions;
  if (m.functions && m.sample === undefined) fill(m);
  sample.value = m.sample ?? '';
  apply();
  revealSelection();
}

function add(frame) {
  let id = frame?.id ?? 0x123;
  if (!frame) while (messages.some(m => !m.ext && m.id === id)) id++;
  selected = messages.length;
  showByte(0);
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
  showByte(0);
  $('search').value = '';
  selected = frame ? messages.findIndex(m => key(m) === key(frame)) : Math.max(0, messages.findIndex(m => m.functions));
  if (!frame && !messages.length) return add();
  if (selected < 0) add(frame);
  const m = current();
  if (frame) {
    m.sample = bytesOf(frame.data);
  } else if (name === 'demo.dbc' && m.id === 0x557 && !m.sample) {
    m.sample = '00 01 00 04 02 01 03 2A';
  }
  if (m.functions && m.sample) open(m, matchFunctions(m, bytesFrom(m.sample)));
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
  const m = current();
  m.sample = sample.value;
  const data = m.functions && !$('save').disabled && bytesFrom(m.sample);
  // Follow the bytes to the function they select.
  const found = data ? matchFunctions(m, data) : [];
  if (found.length && found.at(-1) !== pathOf(m).at(-1)) {
    open(m, found);
    render();
  } else apply();
};
$('generate').onclick = () => {
  const m = current();
  fill(m);
  sample.value = m.sample;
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
