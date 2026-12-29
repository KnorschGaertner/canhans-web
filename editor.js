import { functionHeader, headerSize, hasCode, hasLength, findFunction, matchFunctions, decodeLevels, isSegmented, frameSize, maxSize, sizeOfField, rawRange, writeDbc, validate, key, hex, decodeTree, positions, readDbcFile } from './dbc.js';
import { frameCount } from './isotp.js';
import { showDecoded } from './tree.js';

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
// The part of the frame the card below edits: code, length or payload. In a container,
// inside means the header of the functions in it instead of its own.
let part = 'payload', inside = false;
function showPart(name, isInside = false) {
  part = name;
  inside = isInside;
}
function shownPart(m) {
  const fn = pathOf(m).at(-1);
  return { name: part, inside: part !== 'payload' && (!fn || (inside && !!fn.nested)) };
}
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
const endOf = f => f.index + sizeOfField(f);
const dataEnd = fn => Math.max(0, ...fn.fields.map(endOf));
const fieldAt = (fn, i) => fn.fields.find(f => i >= f.index && i < endOf(f));
const firstByte = fn => fn?.fields.length ? Math.min(...fn.fields.map(f => f.index)) : 0;
const countOf = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
const bytesOf = data => Array.from(data, b => hex(b).padStart(2, '0')).join(' ');
const canReplace = () => !dirty || confirm('Discard unsaved DBC changes?');
// where is an input or a location from validate. The Show button leads to it.
const error = (message, where) => {
  const box = $('error');
  box.textContent = message;
  if (!where) return;
  const b = button(box, '', () => showError(where));
  b.id = 'dbc-error-show';
  b.title = 'Go to the place that needs a correction';
  b.setAttribute('aria-label', 'Show the error');
};
// Labels of the inputs that belong to the parts named by validate.
const inputLabels = {
  id: 'CAN ID (hex)', messageName: 'Message name', size: 'Length (bytes)',
  functionName: 'Function name', code: 'Code (hex)', codeSize: 'Function code size', lengthSize: 'Length size',
  name: 'Name', type: 'Data type', factor: 'Factor', offset: 'Offset', start: 'Start bit', bits: 'Bits', mux: 'Multiplexer',
};
function showError(where) {
  if (where instanceof Element) return highlight(where);
  const { m, path, field, signal, label, part } = where;
  if (!messages.includes(m)) return;
  if (m !== current()) {
    selected = messages.indexOf(m);
    showByte(0);
    showPart('payload');
  }
  $('search').value = '';
  if (path) {
    open(m, path);
    showPart(field ? 'payload' : part === 'lengthSize' ? 'length' : 'code');
    if (field) showByte(field.index);
  } else if (!signal) editing = m;
  render();
  let box = path ? $('detail') : $('settings'), text = inputLabels[part];
  if (signal) {
    box = fields.querySelectorAll('.signal')[m.signals.indexOf(signal)];
    if (part === 'name') text = 'Signal name';
  }
  if (label) {
    box = $('detail').querySelectorAll('.value-pair')[field.labels.indexOf(label)];
    text = label.label.trim() ? 'Value' : 'Meaning';
  }
  const found = [...box.querySelectorAll('label')].find(l => l.firstChild.textContent === text);
  highlight(found?.querySelector('input, select') ?? box);
}
// Marks the place until it is edited.
function highlight(target) {
  const details = target.closest('details');
  if (details) details.open = true;
  for (const old of document.querySelectorAll('.wrong')) old.classList.remove('wrong');
  target.classList.add('wrong');
  target.addEventListener('input', () => target.classList.remove('wrong'), { once: true });
  target.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  target.focus({ preventScroll: true });
  target.select?.();
}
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
      showPart('payload');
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
  if (isSingle(path.at(-1) ?? m)) {
    b.disabled = true;
    b.title = singleHint;
  } else if (!hasRoom(m, path)) {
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
    if (hasCode(layout)) el(b, 'code', codeText(layout, fn));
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
  else showDecoded(preview, decodeTree(m, data));
}
// One line per function and byte, indented like the tree.
function previewFunctions(m, data) {
  const levels = decodeLevels(m, data);
  const line = (depth, text, cls = '') => {
    el(preview, 'div', text, 'line ' + cls).style.setProperty('--depth', depth);
  };
  levels.forEach((level, depth) => {
    if (level.truncated) return line(depth, 'The data ends before the function code and length are complete', 'issue');
    line(depth, (hasCode(level.layout) ? codeOf(Number(level.code), level.layout.signals[0].bits / 4) + ' ' : '') + (level.fn?.name ?? 'Unknown function') +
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
    for (const item of level.items) {
      const { field, text } = item;
      if (!field) { unnamed.push(item); continue; }
      flush();
      line(depth, field.name + ' = ' + text + (field.comment ? ' (' + field.comment + ')' : ''));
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
  pushState();
  $('title').textContent = filename || 'Untitled.dbc';
  $('status').textContent = dirty ? 'Unsaved changes' : filename === 'demo.dbc' ? 'Example database' : 'Ready';
  $('apply').disabled = $('save').disabled = true;
  drawMenu();
  if (current().functions) drawFrame(current());
  try {
    validate(messages);
    for (const input of fields.querySelectorAll('input')) {
      if (!input.validity.valid) throw Object.assign(new Error(input.validationMessage), { where: input });
    }
  } catch (e) {
    error(e.message, e.where);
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
  typing = null;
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
  let length = leaf.fields.length ? Math.min(free, dataEnd(leaf)) : free;
  const levels = levelsOf(m, chain).reverse();
  // Every length field on the way out has to be able to count the payload.
  let headers = 0;
  for (const { layout } of levels) {
    if (hasLength(layout)) length = Math.max(0, Math.min(length, 2 ** layout.signals[1].bits - 1 - headers));
    headers += headerSize(layout);
  }
  for (const { layout, base, fn } of levels) {
    if (base + headerSize(layout) <= data.length) {
      for (const [signal, n] of [[layout.signals[0], fn.code], [layout.signals[1], length]]) {
        writeNumber(data, base + (signal.start >> 3), signal.bits / 8, signal.little, n);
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
  inside = false;
  selections.set(m, path);
  showByte(firstByte(path.at(-1)));
  for (const node of path.slice(0, -1)) collapsed.delete(node);
}
function select(m, path) {
  open(m, path);
  keepSample(m, path);
  render();
}
// Without a function code nothing could tell a second function apart.
const isSingle = node => !!layoutOf(node) && !hasCode(layoutOf(node));
const singleHint = 'Only one function is possible without a function code. Choose a code size of 1 byte or more.';
// A new header repeats the enclosing sizes if they fit. It always has a code, so functions can be added.
function nestedSizes(m, path) {
  const [code, length] = levelsOf(m, path)[path.length - 1].layout.signals.map(s => s.bits / 8);
  const sizes = [Math.max(1, code), length];
  return payloadStart(m, path) + sizes[0] + sizes[1] <= m.size ? sizes : [1, Math.min(1, length)];
}
const hasRoom = (m, path) => {
  if (layoutOf(path.at(-1) ?? m)) return true;
  const [code, length] = nestedSizes(m, path);
  return payloadStart(m, path) + code + length <= m.size;
};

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
  // Bytes that were only clicked hold nothing worth asking about.
  if (!fn.fields.every(untouched) && !confirm('Replace the ' + countOf(fn.fields.length, 'field') + ' of ' + fn.name + ' with functions?')) return;
  const start = payloadStart(m, path);
  const { little } = levelsOf(m, path)[path.length - 1].layout.signals[0];
  const [code, length] = nestedSizes(m, path);
  fn.nested = { signals: functionHeader(code, length, little), functions: [] };
  fn.fields = [];
  collapsed.delete(fn);
  // A recorded frame already contains a code. Zeros come from the generated example.
  const bytes = matches(m, path) ? [...bytesFrom(m.sample).subarray(start, start + code)] : [];
  if (little) bytes.reverse();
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
  showPart(stay ? 'payload' : 'code');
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
  showPart('payload');
  fill(m, above);
  change(true);
}
function switchLayout(m, functions) {
  if (!!m.functions === functions) return;
  if ((m.functions || m.signals.length || m.tlv) && !confirm('Replace the fields in this message with a new layout?')) return;
  delete m.tlv;
  showByte(0);
  showPart('code');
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
// The message whose ID, name and length are open for editing. Clicking its title opens them and
// a click anywhere else closes them. Every input is applied while typing.
let editing = null, pressedInside = false;
const inSettings = target => !!target.closest?.('#dbc-title-edit, #dbc-settings, .check:has(#dbc-fd)');
function closeSettings() {
  if (!editing || editing !== current()) return;
  // An invalid ID, name or length stays open, next to its error.
  try { validate([{ ...editing, functions: undefined, tlv: undefined, signals: [] }]); } catch { return; }
  editing = null;
  $('settings').hidden = true;
  $('title-edit').setAttribute('aria-expanded', 'false');
}
document.addEventListener('pointerdown', e => { pressedInside = inSettings(e.target); }, true);
document.addEventListener('click', e => {
  // Selecting text may end outside of the input it started in.
  if (!inSettings(e.target) && !(e.detail && pressedInside)) closeSettings();
}, true);
function drawMessage(m) {
  const box = card();
  const top = between(box);
  const title = button(el(top, 'h2'), '', e => {
    if (editing === m) return closeSettings();
    editing = m;
    form.hidden = false;
    title.setAttribute('aria-expanded', 'true');
    // Starts with what was clicked: the ID, the name or the length.
    const input = [id, name, size][Math.max(0, [...title.children].indexOf(e.target))];
    input.focus();
    input.select();
  });
  title.id = 'dbc-title-edit';
  title.className = 'message-title';
  title.title = 'Edit ID, name and length';
  title.setAttribute('aria-expanded', String(editing === m));
  el(title, 'code', codeOf(m.id, 3));
  el(title, 'strong', m.name);
  el(title, 'span', '', 'muted');
  const controls = el(top, 'div', '', 'tools');
  const fd = field(controls, 'CAN FD', !!m.fd, v => {
    m.fd = v;
    change();
    showFormat();
  });
  fd.id = 'dbc-fd';
  fd.parentElement.title = 'On: up to 64 bytes per frame. Off: classic CAN with up to 8 bytes per frame. Longer messages are split.';
  const tabs = el(controls, 'div', '', 'tabs');
  selectedButton(tabs, 'Fixed signals', () => switchLayout(m, false), !m.functions);
  selectedButton(tabs, 'Function codes', () => switchLayout(m, true), !!m.functions);
  const form = el(box, 'div', '', 'settings');
  form.id = 'dbc-settings';
  form.hidden = editing !== m;
  form.onkeydown = e => {
    if (!['Enter', 'Escape'].includes(e.key) || e.target.tagName !== 'INPUT') return;
    e.preventDefault(); // Enter would press the title right after it gets the focus.
    closeSettings();
    if (form.hidden) title.focus();
  };
  const line = row(form);
  const id = field(line, 'CAN ID (hex)', hex(m.id), v => { m.id = fromHex(v); change(); });
  const name = bind(line, 'Message name', m, 'name', { long: true });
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
  const more = el(form, 'details');
  el(more, 'summary', 'Advanced');
  const split = field(row(more), 'Use ISO-TP even if the message fits into one frame', isSegmented(m), v => {
    m.segmented = v;
    change();
    showFormat();
  });
  function showFormat() {
    title.children[0].textContent = codeOf(m.id, 3);
    title.children[1].textContent = m.name;
    const forced = m.size > frameSize(m), frames = frameCount(sizeOf(m), m.fd);
    title.children[2].textContent = countOf(m.size, 'byte') + ' · ' +
      (isSegmented(m) ? (frames > 1 ? 'split into up to ' : 'ISO-TP in ') : '') + countOf(isSegmented(m) ? frames : 1, m.fd ? 'CAN FD frame' : 'classic CAN frame');
    split.disabled = forced;
    split.checked = isSegmented(m);
  }
  showFormat();
  form.oninput = e => {
    showFormat();
    if (e.target === size && m.functions) drawDetail(m);
  };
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
    const head = depth === undefined ? el(g, 'span', title, 'group-title') : button(g, title, () => {
      showPart('code');
      select(m, path.slice(0, depth + 1));
    });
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
  const shown = shownPart(m);
  // Selects what the card below shows. The redrawn cell keeps the focus.
  const choose = (c, to, name, isInside) => {
    c.dataset.part = name + (isInside ? '-inside' : '') + to.length;
    c.setAttribute('aria-pressed', String(to.length === path.length && shown.name === name && (name === 'payload' || shown.inside === isInside)));
    const { part: id, at } = c.dataset;
    c.onclick = () => {
      if (to.length < path.length) select(m, to);
      showPart(name, isInside);
      drawFrame(m);
      drawDetail(m);
      const cells = [...$('frame').querySelectorAll(`[data-part="${id}"]`)];
      (cells.find(c => c.dataset.at === at) ?? cells[0])?.focus({ preventScroll: true });
    };
  };
  const payload = (title, text, note) => {
    const c = el(group(title, 'any'), 'button', '', 'cell is-data is-payload');
    el(c, 'code', text);
    el(c, 'span', note);
    choose(c, path, 'payload', false);
  };
  for (const [depth, level] of levelsOf(m, path).entries()) {
    const { layout, base } = level;
    const cells = level.fn ? group((codeText(layout, level.fn) + ' ' + level.fn.name).trim(), '', depth) : group('Function inside', 'any');
    const to = level.fn ? path.slice(0, depth + 1) : path;
    let at = base;
    for (const [n, name, title] of [[0, 'code', 'Code'], [1, 'length', 'Length']]) {
      const end = at + layout.signals[n].bits / 8;
      // A part without bytes keeps a place, so it can be selected and brought back.
      if (at === end) {
        const c = el(cells, 'button', '', 'cell none is-' + name);
        el(c, 'code', '–');
        el(c, 'span', 'No ' + name);
        choose(c, to, name, !level.fn);
      }
      for (; at < end; at++) {
        const c = cell(cells, 'button', at, title, 'is-' + name);
        c.dataset.at = at;
        choose(c, to, name, !level.fn);
      }
    }
  }
  if (!fn || fn.nested) {
    const { layout, base } = levelsOf(m, path).at(-1);
    const start = base + headerSize(layout);
    return payload('Payload', start < size ? (start + 1 === size ? 'Byte ' : 'Bytes ' + (start + 1) + '–') + size : 'No bytes left',
      'Depends on the function');
  }
  const start = payloadStart(m, path);
  const count = Math.max(size - start, dataEnd(fn));
  const byByte = new Map();
  for (const f of fn.fields) for (let i = f.index; i < Math.min(endOf(f), count); i++) byByte.set(i, f);
  const addCell = parent => {
    if (start + count >= maxSize) return;
    const c = el(parent, 'button', '', 'cell is-new');
    c.id = 'dbc-add-byte';
    el(c, 'code', '+');
    el(c, 'span', 'Add byte');
    c.title = 'Make the message one byte longer and name the new byte';
    c.onclick = () => addByte(m, path, count);
  };
  if (count < 1) {
    payload('Data', 'No bytes', 'Plain command');
    return addCell(box.lastChild.lastChild);
  }
  const cells = group('Data · click a byte to name it', count > 16 ? 'data long' : 'data');
  const [from, to] = pager(cells.previousSibling, count, start + 1, () => drawFrame(m));
  for (let i = from; i < to; i++) {
    const f = byByte.get(i), more = f && i > f.index;
    const c = cell(cells, 'button', start + i, f ? f.name : '+', 'is-data' + (f ? ' named' : '') + (more ? ' more' : ''));
    c.dataset.byte = i;
    c.setAttribute('aria-label', 'Byte ' + (start + i + 1) + (f ? ' ' + f.name : ', not named'));
    c.setAttribute('aria-pressed', String(shown.name === 'payload' && !!f && f.index === byteIndex));
    c.onclick = () => {
      byteIndex = f?.index ?? i;
      showPart('payload');
      if (!f) {
        defineByte(fn, start, i);
        change();
      } else drawFrame(m);
      drawDetail(m);
      if (f) return box.querySelector(`[data-byte="${i}"]`).focus({ preventScroll: true });
      $('byte-name').focus();
      $('byte-name').select();
    };
  }
  if (to === count) addCell(cells);
  cells.scrollTop = scroll;
}

const codeText = (layout, f) => !hasCode(layout) ? '' : codeOf(f.code, layout.signals[0].bits / 4) +
  (f.end == null ? '' : '–' + codeOf(f.end, layout.signals[0].bits / 4));
const defineByte = (fn, start, index) => fn.fields.push({ index, name: 'Byte_' + (start + index + 1), comment: '', labels: [],
  size: 1, little: false, signed: false, float: false, factor: 1, offset: 0, unit: '' });
// Appends a named byte to the message. The length fields count it right away.
function addByte(m, path, index) {
  const fn = path.at(-1), start = payloadStart(m, path);
  defineByte(fn, start, index);
  m.size = start + index + 1;
  if (m.sample !== m.example) growSample(m, path, index, 1, index + 1);
  showByte(index);
  showPart('payload');
  change(true);
  $('frame').querySelector(`[data-byte="${index}"]`).scrollIntoView({ block: 'nearest' });
  $('byte-name').focus();
  $('byte-name').select();
}
// The bytes a message has to keep for its headers and the fields of all functions.
function neededSize(layout, base = 0) {
  const start = base + headerSize(layout);
  return Math.max(start, ...layout.functions.map(fn => fn.nested ? neededSize(fn.nested, start) : start + dataEnd(fn)));
}
// Moves the fields from a payload index on. Automatic names follow their byte number.
function moveFields(fn, start, from, by) {
  for (const f of fn.fields) {
    if (f.index < from) continue;
    if (f.name === 'Byte_' + (start + f.index + 1)) f.name = 'Byte_' + (start + f.index + by + 1);
    f.index += by;
  }
}
// Removes bytes and what they define. Later fields move up, and the message gets shorter
// unless another function needs the space. Returns false if the user keeps them.
function removeBytes(m, path, index, bytes) {
  const fn = path.at(-1), start = payloadStart(m, path), gone = fn.fields.find(f => f.index === index);
  if (gone && (gone.labels.length || gone.comment) &&
    !confirm('Remove ' + gone.name + ' with its description and value labels?')) return false;
  fn.fields = fn.fields.filter(f => f !== gone);
  moveFields(fn, start, index + bytes, -bytes);
  m.size = Math.max(m.size - bytes, neededSize(m));
  if (m.sample !== m.example) cutSample(m, path, start + index, bytes);
  return true;
}
// Takes the bytes out of typed or recorded data and out of every length that counted them.
function cutSample(m, path, at, bytes) {
  if (!matches(m, path)) return fill(m, path);
  const old = bytesFrom(m.sample), found = decodeLevels(m, old), rest = [...old];
  rest.splice(at, bytes);
  const data = new Uint8Array(Math.min(old.length, m.size));
  data.set(rest.slice(0, data.length));
  for (const [i, { layout, base }] of levelsOf(m, path).entries()) {
    const signal = layout.signals[1], from = base + headerSize(layout), end = from + Number(found[i].length);
    const cut = Math.max(0, Math.min(end, at + bytes) - Math.max(from, at));
    writeNumber(data, base + (signal.start >> 3), signal.bits / 8, signal.little, end - from - cut);
  }
  m.sample = bytesOf(data);
}
// Fits typed or recorded bytes to a payload that got `added` bytes at index `at`, and makes
// every length on the way count at least up to index `end`. The known values stay.
function growSample(m, path, at, added, end) {
  if (!matches(m, path)) return fill(m, path);
  const start = payloadStart(m, path), old = bytesFrom(m.sample), found = decodeLevels(m, old);
  let used = start + end;
  const lengths = levelsOf(m, path).map(({ layout, base }, i) => {
    const from = base + headerSize(layout), length = Number(found[i].length);
    const grown = from + length + (from + length >= start + at ? added : 0);
    const last = Math.min(m.size, Math.max(grown, start + end));
    if (hasLength(layout)) used = Math.max(used, last);
    return last - from;
  });
  const data = new Uint8Array(Math.max(used, Math.min(m.size, old.length + added)));
  data.set(old.subarray(0, start + at));
  const tail = start + at + added;
  if (tail < data.length) data.set(old.subarray(start + at, start + at + data.length - tail), tail);
  for (const [i, { layout, base }] of levelsOf(m, path).entries()) {
    const signal = layout.signals[1], width = signal.bits / 8;
    if (width && lengths[i] >= 256 ** width) return fill(m, path);
    writeNumber(data, base + (signal.start >> 3), width, signal.little, lengths[i]);
  }
  m.sample = bytesOf(data);
}
function writeNumber(data, at, width, little, n) {
  for (let i = 0; i < width; i++) data[at + (little ? i : width - 1 - i)] = Math.floor(n / 256 ** i);
}
// Growing a field may absorb neighbors that were only named automatically.
const untouched = f => /^Byte_\d+$/.test(f.name) && !f.comment && !f.labels.length && sizeOfField(f) === 1;
function largestSize(fn, f, count) {
  let size = 1;
  while (size < 8 && f.index + size < count) {
    const next = fieldAt(fn, f.index + size);
    if (next && next !== f && !untouched(next)) break;
    size++;
  }
  return Math.max(size, sizeOfField(f));
}
// The usual names for size and number type together, from uint8 to float64.
const fieldTypes = [1, 2, 3, 4, 5, 6, 7, 8].flatMap(size =>
  ['uint', 'int', ...([4, 8].includes(size) ? ['float'] : [])].map(kind => [kind + size * 8, size]));
const typeOf = f => (f.float ? 'float' : f.signed ? 'int' : 'uint') + sizeOfField(f) * 8;
function resizeField(fn, f, size) {
  fn.fields = fn.fields.filter(other => other === f || other.index < f.index || other.index >= f.index + size);
  f.size = size;
}

// The state before the first of several type choices in a row. Each choice starts from it,
// so trying a large type and going back leaves no extra bytes behind.
let typing = null;
function setType(m, path, f, name) {
  const fn = path.at(-1), start = payloadStart(m, path), size = fieldTypes.find(([type]) => type === name)[1];
  if (typing?.f === f) {
    fn.fields = typing.fields.map(([other, copy]) => Object.assign(other, copy));
    Object.assign(m, typing.message);
  } else {
    typing = { f, fields: fn.fields.map(other => [other, { ...other }]), message: { size: m.size, sample: m.sample, example: m.example } };
  }
  // Missing bytes are inserted. The fields behind move back and the message grows if it has to.
  const room = largestSize(fn, f, sizeOf(m) - start), added = Math.max(0, size - room), at = f.index + room;
  if (added) moveFields(fn, start, at, added);
  resizeField(fn, f, size);
  f.float = name.startsWith('float');
  f.signed = name.startsWith('int');
  m.size = Math.max(sizeOf(m), start + dataEnd(fn));
  if (m.sample !== m.example) growSample(m, path, at, added, endOf(f));
  const before = typing;
  change(true);
  typing = before;
  $('frame').querySelector(`[data-byte="${f.index}"]`)?.scrollIntoView({ block: 'nearest' });
  $('field-type').focus();
}

function drawFunctions(m) {
  const frame = el(fields.firstElementChild, 'div', '', 'frame');
  frame.id = 'dbc-frame';
  card().id = 'dbc-detail';
  drawDetail(m);
}
// Shows only the part selected in the frame: function code, length or payload.
function drawDetail(m) {
  const box = $('detail');
  box.replaceChildren();
  const path = pathOf(m), fn = path.at(-1), { name, inside } = shownPart(m);
  const top = between(box);
  const title = el(top, 'div', '', 'message-title');
  el(title, 'h2', { code: 'Function code', length: 'Length', payload: 'Payload' }[name]);
  const names = [m, ...path].map(n => n.name);
  if (names.length > 5) names.splice(1, names.length - 4, '…');
  const where = el(title, 'span', (inside ? 'of the functions inside ' : 'of ') + names.join(' › '), 'muted small');
  if (name === 'payload') return drawPayload(m, path, box);
  const node = inside ? fn ?? m : path.at(-2) ?? m, layout = layoutOf(node), id = inside ? 'inside' : 'own';
  if (name === 'length') return drawFormat(m, box, layout, id, name, node);
  if (inside) {
    drawFormat(m, box, layout, id, name, node);
    return drawContents(m, path, box);
  }
  const remove = button(top, 'Remove function', () => removeFunction(m, path));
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
  if (hasCode(layout)) {
    field(definition, 'Code (hex)', hex(fn.code).padStart(layout.signals[0].bits / 4, '0'),
      v => { fn.code = fromHex(v); recode(); }).id = 'dbc-code';
    field(definition, 'Last code, for a range', fn.end == null ? '' : hex(fn.end),
      v => { fn.end = v ? fromHex(v) : null; recode(); }, { placeholder: 'Same code' });
  }
  definition.oninput = () => {
    names[names.length - 1] = fn.name;
    where.textContent = 'of ' + names.join(' › ');
  };
  drawFormat(m, box, layout, id, name, node);
}
function drawPayload(m, path, box) {
  const fn = path.at(-1);
  if (!fn) return drawContents(m, path, box);
  const choices = el(box, 'div', '', 'choices');
  const choice = (name, text, active, action) => {
    const b = selectedButton(choices, '', () => { if (!active) action(); }, active);
    el(b, 'strong', name);
    el(b, 'span', text, 'muted small');
    return b;
  };
  choice('Data', 'Name the bytes and explain their values', !fn.nested, () => {
    if (!confirm('Remove the ' + countOf(fn.nested.functions.length, 'function') + ' inside ' + fn.name + '?')) return;
    delete fn.nested;
    open(m, path);
    fill(m, path);
    change(true);
  });
  const more = choice('More functions', 'Again a function code, length and payload', !!fn.nested,
    () => addFunction(m, path, undefined, true));
  if (!hasRoom(m, path)) {
    const [code, length] = nestedSizes(m, path);
    more.disabled = true;
    more.lastChild.textContent = 'Needs ' + countOf(code + length, 'free byte') + '. Increase the message length.';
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
  top.classList.add('section');
  el(top, 'h3', 'Functions inside ' + node.name);
  const more = button(top, '+ Function', () => addFunction(m, path));
  more.disabled = isSingle(node);
  if (more.disabled) more.title = singleHint;
  const list = el(box, 'div', '', 'contents');
  for (const f of layout.functions) {
    const b = button(list, '', () => select(m, [...path, f]));
    if (hasCode(layout)) el(b, 'code', codeText(layout, f));
    el(b, 'strong', f.name);
    el(b, 'span', summary(f), 'muted small');
    el(b, 'span', '›', 'muted');
  }
}
// The size of the function code or length. All functions of a layout share it.
function drawFormat(m, box, layout, id, part, node) {
  const line = row(box);
  const add = (name, title, value, items, update) => {
    const input = field(line, title, value, v => {
      const sizes = update(+v);
      if (sizes[0] || !c || dropCode(m, layout, id)) {
        layout.signals = functionHeader(...sizes);
        change(true);
      } else drawDetail(m);
      $(id + '-' + name)?.focus();
    }, { items });
    input.id = 'dbc-' + id + '-' + name;
  };
  const sizes = [0, 1, 2, 3, 4].map(n => [n, n ? countOf(n, 'byte') : '0 bytes · none']);
  const [c, l] = layout.signals.map(s => s.bits / 8), { little } = layout.signals[0], isCode = part === 'code';
  if (isCode) add('code', 'Function code size', c, sizes, v => [v, l, little]);
  else add('length', 'Length size', l, sizes, v => [c, v, little]);
  const ordered = (isCode ? c : l) > 1;
  if (ordered) add('order', 'Byte order', +little, [[0, 'Big endian · 00 01 = 1'], [1, 'Little endian · 01 00 = 1']], v => [c, l, !!v]);
  el(box, 'p', [
    isCode ? !c && 'Without a function code there is exactly one function, and it always applies.' :
      l ? 'The length counts the payload without padding.' : 'Without a length, the payload reaches to the end of the data.',
    'Shared by all functions in ' + node.name + '.',
    ordered && (isCode ? l : c) > 1 && 'The byte order also applies to the ' + (isCode ? 'length.' : 'function code.'),
  ].filter(Boolean).join(' '), 'muted small note');
}
// Without a code only one function can stay: the open one, or the first of a container.
function dropCode(m, layout, id) {
  const keep = id === 'own' ? pathOf(m).at(-1) : layout.functions[0], others = layout.functions.length - 1;
  if (others && !confirm('Without a function code only one function is possible. Keep ' + keep.name + ' and remove the other ' +
    countOf(others, 'function') + '?')) return false;
  layout.functions = [keep];
  // The code is hidden now, but comes back with its field. It must not stay invalid.
  if (!Number.isSafeInteger(keep.code)) keep.code = 1;
  return true;
}

function drawByte(m) {
  const path = pathOf(m), fn = path.at(-1), start = payloadStart(m, path), size = sizeOf(m);
  const box = $('byte');
  box.replaceChildren();
  const f = fn.fields.find(f => f.index === byteIndex);
  const free = Array.from({ length: Math.max(0, size - start) }, (_, i) => i).filter(i => !fieldAt(fn, i));
  const top = between(box);
  el(top, 'h3', !f ? 'Data bytes' : sizeOfField(f) === 1 ? 'Byte ' + (start + f.index + 1) : 'Bytes ' + (start + f.index + 1) + '–' + (start + endOf(f)));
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
  const bytes = sizeOfField(f), remove = button(tools, bytes === 1 ? 'Remove byte' : 'Remove ' + countOf(bytes, 'byte'), () => {
    const index = f.index;
    if (!removeBytes(m, path, index, bytes)) return;
    showByte(fieldAt(fn, index)?.index ?? fieldAt(fn, index - 1)?.index ?? 0);
    change(true);
    ($('frame').querySelector('.is-data[aria-pressed=true]') ?? $('add-byte'))?.focus();
  });
  remove.className = 'danger';
  remove.title = 'Take ' + f.name + ' out of the message. The bytes behind it move up.';
  const clear = button(tools, 'Clear field', () => {
    if (f.labels.length && !confirm('Clear ' + f.name + ' and its value labels?')) return;
    fn.fields.splice(fn.fields.indexOf(f), 1);
    showByte(firstByte(fn));
    change(true);
  });
  clear.className = 'danger';
  clear.title = 'Remove only the definition. The byte stays in the message.';
  const names = row(box);
  const largest = largestSize(fn, f, size - start);
  bind(names, 'Name', f, 'name', { long: true }).id = 'dbc-byte-name';
  bind(names, 'Description', f, 'comment', { long: true, placeholder: 'Optional' });
  const numbers = row(box);
  const type = field(numbers, 'Data type', typeOf(f), v => setType(m, path, f, v),
    { items: fieldTypes.map(([name, size]) => [name, name + ' · ' + countOf(size, 'byte')]), long: true });
  type.id = 'dbc-field-type';
  // Only the maximum message size limits the choice.
  const last = start + Math.max(dataEnd(fn), f.index + largest);
  fieldTypes.forEach(([, size], i) => { type.options[i].disabled = size > largest && last + size - largest > maxSize; });
  if (sizeOfField(f) > 1) {
    field(numbers, 'Byte order', +!!f.little, v => { f.little = v === '1'; change(); },
      { items: [[0, 'Big endian · 00 01 = 1'], [1, 'Little endian · 01 00 = 1']], long: true });
  }
  f.factor ??= 1;
  f.offset ??= 0;
  bind(numbers, 'Factor', f, 'factor');
  bind(numbers, 'Offset', f, 'offset');
  bind(numbers, 'Unit', f, 'unit', { placeholder: 'e.g. °C' });
  const [low, high] = rawRange(f);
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
  }).disabled = f.labels.length > high;
  if (!f.labels.length) el(box, 'p', 'Shows raw value × factor + offset. Labels name single raw values, for example 0 = Off and 1 = On.', 'muted small');
  const labels = el(box, 'div', '', 'value-labels');
  for (const l of f.labels) {
    const pair = el(labels, 'div', '', 'value-pair');
    const number = bind(pair, 'Value', l, 'value');
    number.min = low; number.max = high; number.step = 1;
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
    size: frame?.data.length ?? 8, fd: !!frame?.fd, signals: [] });
  if (!frame) editing = current();
  $('search').value = '';
  dirty = true;
  if (!frame) render();
}

function install(db, name, frame) {
  messages = db;
  filename = name;
  dirty = false;
  showByte(0);
  showPart('payload');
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
  typing = null;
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
  typing = null;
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

// Live connection to mcp/server.mjs on this computer. The server holds the shared database. Edits
// here go there, edits by the AI arrive as events. It serves this page itself as editor.html#mcp,
// the hosted page finds it at the port in #mcp=8155 or through the Connect button.
// The site is always current, but the server is installed. latest is its newest release, and
// servers from the protocol oldest on can still connect. Raise protocol with an incompatible change.
const bridge = { latest: '1.0.0', protocol: 1, oldest: 1 };
const setup = 'connect.html';
let link = null;
const snapshot = () => JSON.stringify({ messages, filename, dirty, selected: current()?.name ?? null });
async function pushState() {
  const active = link;
  if (!active?.instance || active.busy || active.receiving) return;
  const state = snapshot();
  if (state === active.synced) return;
  active.busy = true;
  let sent = false;
  try {
    const response = await fetch(active.address + 'mcp/state', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: `{"client":"${active.client}","base":${active.revision},"state":${state}}` });
    if (response.ok) {
      const { revision } = await response.json();
      if (revision > active.revision) Object.assign(active, { revision, synced: state });
      sent = true;
    }
  } catch { /* The next event brings both sides together again. */ }
  active.busy = false;
  // Something may have been typed meanwhile. After a conflict, the newer state is already on its way.
  if (sent && active === link) pushState();
}
function receive(state) {
  if (state.protocol < bridge.oldest) return disconnect('Update the MCP server to connect', true);
  if (state.protocol > bridge.protocol) return disconnect('This page is older than the MCP server · Reload it');
  link.outdated = isOlder(state.version, bridge.latest);
  const fresh = link.instance !== state.instance;
  // A server nobody has used yet takes over what is open here, also after the AI client was restarted.
  const own = dirty || (!!filename && filename !== 'demo.dbc') || !!link.instance;
  if (fresh && own && !state.revision) {
    Object.assign(link, { instance: state.instance, revision: 0, synced: '' });
    showLink();
    return pushState();
  }
  if (fresh && link.instance) return disconnect('Disconnected · Another AI session uses this address');
  if (fresh && own && !confirm('Replace what is open here with the messages of the AI session?')) return disconnect('');
  if (!fresh && state.revision <= link.revision) {
    showLink();
    return pushState();
  }
  Object.assign(link, { instance: state.instance, revision: state.revision, receiving: true });
  const old = current(), path = old?.functions ? pathOf(old).map(fn => fn.code) : [];
  // Unchanged messages stay the same objects, which keeps selections and focused inputs alive.
  const known = new Map(messages.map(m => [JSON.stringify(m), m]));
  messages = state.messages.map(m => known.get(JSON.stringify(m)) ?? m);
  filename = state.filename;
  if (!messages.length) add();
  dirty = state.dirty;
  const editing = fields.contains(document.activeElement) && document.activeElement.matches('input, select');
  const find = k => messages.findIndex(m => key(m) === k);
  const wanted = editing || state.focus === undefined ? -1 : find(state.focus);
  selected = Math.max(0, wanted >= 0 ? wanted : old ? find(key(old)) : 0);
  const m = current();
  if (m === old) apply();
  else {
    typing = null;
    if (m.functions) {
      // Reopen the same function if it still exists.
      const chain = [];
      if (old && key(old) === key(m)) for (const code of path) {
        const fn = layoutOf(chain.at(-1) ?? m)?.functions.find(f => f.code === code);
        if (!fn) break;
        chain.push(fn);
      }
      open(m, chain);
    }
    if (!old || key(old) !== key(m)) {
      showByte(0);
      showPart('payload');
    }
    render();
  }
  Object.assign(link, { receiving: false, synced: snapshot() });
  showLink();
}
// Compares versions such as 1.10.0 number by number.
function isOlder(version, other) {
  const a = version.split('.').map(Number), b = other.split('.').map(Number);
  const i = b.findIndex((n, at) => n !== a[at]);
  return i >= 0 && !(a[i] > b[i]);
}
function linkStatus(text, update = false) {
  const box = $('link');
  box.textContent = text;
  if (update) {
    box.append(text ? ' · ' : '');
    const a = el(box, 'a', 'Update');
    Object.assign(a, { href: setup, target: '_blank', rel: 'noopener' });
  }
  $('connect').textContent = link ? 'Disconnect from AI' : 'Connect to AI';
}
const showLink = () => linkStatus(link.outdated ? '● Connected to AI · New version ' + bridge.latest : '● Connected to AI', link.outdated);
function disconnect(text, update) {
  link?.events.close();
  link = null;
  if (!messages.length) startEmpty();
  linkStatus(text, update);
}
// Something to edit while there is no database yet.
function startEmpty() {
  install([], '');
  dirty = false;
  apply();
}
function connect(address) {
  link = { address, client: crypto.randomUUID(), revision: -1, synced: '' };
  linkStatus('Connecting to AI…');
  listen(link);
}
function listen(mine) {
  const events = mine.events = new EventSource(mine.address + 'mcp/events?client=' + mine.client);
  events.onmessage = e => { if (link === mine) receive(JSON.parse(e.data)); };
  events.onerror = () => {
    if (link !== mine) return;
    if (events.readyState === EventSource.CLOSED) return disconnect('AI not reachable');
    if (!messages.length) startEmpty();
    linkStatus('○ AI not reachable · Trying again…');
  };
}
// The browser can keep a page it left for the Back button. The AI must not count it as open.
window.addEventListener('pagehide', () => link?.events.close());
window.addEventListener('pageshow', e => { if (e.persisted && link) listen(link); });
const local = port => `http://127.0.0.1:${port}/`;
// Every AI session has its own server. Prefer one without an editor.
async function findServer() {
  linkStatus('Looking for your AI…');
  const found = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
    try {
      const info = await (await fetch(local(8155 + i) + 'mcp/info')).json();
      return info.name === 'canhans-dbc' ? info : null;
    } catch { return null; }
  }));
  const servers = found.filter(Boolean);
  if (link) return;
  const server = servers.find(s => !s.editors) ?? servers[0];
  if (server) {
    connect(local(server.port));
    // Reloading the page connects again. A tab of the analyzer keeps its own address.
    if (!analyzer) history.replaceState(null, '', '#mcp=' + server.port);
  } else linkStatus('No AI session found. Start your AI app, or choose “How to connect an AI” below. Allow access to this device if the browser asks.');
}
$('connect').onclick = () => {
  if (!link) return findServer();
  disconnect('');
  if (!analyzer) history.replaceState(null, '', location.pathname);
};
const linkPort = location.hash.match(/^#mcp(?:=(\d{1,5}))?$/);
if (linkPort) connect(linkPort[1] ? local(linkPort[1]) : '');
else if (analyzer && !analyzer.closed) analyzer.postMessage({ type: 'editor-ready' }, location.origin);
else await load();
