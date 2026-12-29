// Lists every function and message of the loaded DBC and sends them with entered values.
import { decodeTree, fieldSignal, headerSize, hasCode, hasLength, hex, isSegmented, sizeOfField } from './dbc.js';
import { encodeFunction, pack, toRaw } from './encode.js';
import { splitMessage } from './isotp.js';
import { dlcToLen, lenToDlc } from './gs_usb.js';
import { showDecoded } from './tree.js';

const replyKey = 'canhans.replies';
function readReplies() {
  try { return JSON.parse(localStorage.getItem(replyKey)) ?? {}; } catch { return {}; }
}
const $ = id => document.getElementById('catalog-' + id);
const codeText = (n, width = 3) => '0x' + hex(n).padStart(width, '0');
const bytesText = data => Array.from(data, b => hex(b).padStart(2, '0')).join(' ');
const normalized = text => text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f_\s-]/g, '');

function element(parent, tag, text = '', cls = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = cls;
  parent.append(node);
  return node;
}

// One entry per function that carries data. Containers only lead to them.
function entriesFor(m) {
  const id = codeText(m.id, m.ext ? 8 : 3) + (m.ext ? 'x' : '');
  const entry = (path, codes, fields) => {
    const names = [m, ...path].map(n => n.name), terms = [...names, id, ...codes, m.comment];
    for (const f of fields) terms.push(f.name, f.comment, f.unit, ...(f.labels?.map(l => l.label) ?? Object.values(f.values)));
    const words = terms.filter(Boolean);
    return { m, id, path, codes, fields, name: names.at(-1), names, terms: words, words: words.map(normalized) };
  };
  if (!m.functions) return [entry([], [], m.signals)];
  const list = [];
  (function walk(layout, path, codes) {
    const width = layout.signals[0].bits / 4;
    for (const fn of layout.functions) {
      const code = !hasCode(layout) ? '' : codeText(fn.code, width) + (fn.end > fn.code ? '–' + codeText(fn.end, width) : '');
      const at = [...path, fn], all = [...codes, code];
      if (fn.nested) walk(fn.nested, at, all);
      else list.push(entry(at, all, fn.fields));
    }
  })(m, [], []);
  return list;
}

// Prefers exact names, prefixes and substrings over scattered letters.
function score(word, token) {
  if (word === token) return 100;
  const start = word.indexOf(token);
  if (start >= 0) return start === 0 ? 80 : 60;
  let pos = -1;
  for (const letter of token) {
    pos = word.indexOf(letter, pos + 1);
    if (pos < 0) return 0;
  }
  return 30 / (pos - token.length + 2);
}
const inRange = (fn, token) => /^(0x)?[\da-f]+$/.test(token) && parseInt(token, 16) >= fn.code && parseInt(token, 16) <= (fn.end ?? fn.code);
function rank(entry, tokens) {
  entry.match = '';
  let total = 0;
  for (const token of tokens) {
    let best = 0, term;
    entry.words.forEach((word, i) => {
      const points = score(word, token);
      if (points > best) { best = points; term = entry.terms[i]; }
    });
    if (entry.path.some((fn, i) => entry.codes[i] && inRange(fn, token))) { best = 100; term = undefined; }
    if (!best) return 0;
    if (term && ![...entry.names, ...entry.codes, entry.id].includes(term)) entry.match = term;
    total += best;
  }
  return total;
}

function input(parent, title, value, type = 'text') {
  const label = element(parent, 'label');
  element(label, 'span', title);
  const control = element(label, 'input');
  control.type = type;
  control.value = value;
  control.autocomplete = 'off';
  control.spellcheck = false;
  return control;
}
// A value with a unit, or a choice of its labels. s is the signal that gets packed.
function valueInput(parent, s, labels, isSelector) {
  const title = s.name + (isSelector ? ' · selector' : s.unit ? ' · ' + s.unit : '');
  const scale = isSelector ? { ...s, factor: 1, offset: 0 } : s;
  const control = input(parent, title, Number((scale.offset).toPrecision(14)));
  const label = control.parentElement;
  label.title = s.comment || title;
  let choices;
  if (labels.length) {
    choices = element(label, 'select');
    choices.setAttribute('aria-label', title);
    for (const [v, name] of labels) choices.add(new Option(name + ' · ' + v, v));
    choices.add(new Option('Other value…', ''));
    choices.value = labels.some(([v]) => String(v) === '0') ? '0' : String(labels[0][0]);
    choices.oninput = () => { control.hidden = choices.value !== ''; };
    choices.oninput();
  }
  return { label, write(data) {
    const raw = choices?.value ? BigInt(choices.value) : toRaw(scale, control.value);
    pack(data, s, raw);
    return raw;
  } };
}
function hexInput(parent, title, size) {
  const control = input(parent, title, bytesText(new Uint8Array(size)));
  control.className = 'catalog-hex';
  control.parentElement.className = 'catalog-wide';
  return () => {
    const text = control.value.replace(/\s/g, '');
    if (!/^(?:[\da-f]{2})*$/i.test(text) || text.length > size * 2) throw new Error('Enter up to ' + size + ' complete hex bytes');
    return Uint8Array.from(text.match(/../g) ?? [], b => parseInt(b, 16));
  };
}
const named = (name, action) => {
  try { return action(); } catch (e) { throw new Error(name + ': ' + e.message); }
};

// Draws the inputs and returns a function that builds the data from them.
function functionInputs(panel, { m, path, codes, fields }, tokens) {
  const layouts = [m, ...path.slice(0, -1).map(fn => fn.nested)];
  const inputs = path.map((fn, i) => {
    if (!codes[i] || !(fn.end > fn.code)) return;
    const wanted = tokens.find(t => inRange(fn, t));
    const control = input(panel, fn.name + ' code · ' + codes[i], hex(wanted ? parseInt(wanted, 16) : fn.code));
    control.className = 'catalog-hex';
    return control;
  });
  const free = m.size - layouts.reduce((sum, layout) => sum + headerSize(layout), 0);
  const used = Math.max(0, ...fields.map(f => f.index + sizeOfField(f)));
  let length;
  if (layouts.some(hasLength)) {
    length = input(panel, 'Payload length · bytes', fields.length ? used : free, 'number');
    length.min = 0;
    length.max = free;
  }
  const controls = fields.toSorted((a, b) => a.index - b.index).map(f => ({ f,
    ...valueInput(panel, fieldSignal(f, f.index), f.labels.map(l => [l.value, l.label])) }));
  const raw = !fields.length && free ? hexInput(panel, 'Data · hex', free) : null;
  return () => {
    const count = length ? length.valueAsNumber : free;
    if (!Number.isInteger(count) || count < 0 || count > free) throw new Error('Payload length must be 0 to ' + free);
    const sent = path.map((fn, i) => {
      if (!inputs[i]) return fn.code;
      const text = inputs[i].value.trim();
      if (!/^(0x)?[\da-f]+$/i.test(text) || !inRange(fn, text.toLowerCase())) throw new Error(fn.name + ': Enter a hexadecimal code in ' + codes[i]);
      return parseInt(text, 16);
    });
    const payload = new Uint8Array(count);
    if (raw) {
      const bytes = raw();
      if (bytes.subarray(count).some(Boolean)) throw new Error('The data is longer than the payload length');
      payload.set(bytes.subarray(0, count));
    }
    for (const { f, label, write } of controls) {
      label.hidden = f.index >= count;
      if (label.hidden) continue;
      if (f.index + sizeOfField(f) > count) throw new Error('The payload ends inside ' + f.name);
      named(f.name, () => write(payload));
    }
    const data = encodeFunction(m, path, sent, payload);
    // A split message has its own length and needs no padding behind the payload.
    return isSegmented(m) ? data.subarray(0, m.size - free + count) : data;
  };
}
const casesOf = s => s.ranges ?? (/^m\d+$/.test(s.mux) ? [[+s.mux.slice(1), +s.mux.slice(1)]] : null);
function signalInputs(panel, { m }) {
  const selector = m.signals.find(s => s.mux === 'M');
  // Cases without a label are offered too, named after their first signal.
  const cases = new Map(Object.entries(selector?.values ?? {}));
  if (selector) for (const s of m.signals) for (const [low] of casesOf(s) ?? []) if (!cases.has(String(low))) cases.set(String(low), s.name);
  const controls = m.signals.toSorted((a, b) => (b === selector) - (a === selector) || a.start - b.start).map(s => ({ s,
    ...valueInput(panel, s, s === selector ? [...cases] : Object.entries(s.values), s === selector) }));
  const start = m.tlv?.start ?? 0;
  const raw = (m.tlv || !m.signals.length) && m.size > start ? hexInput(panel, m.tlv ? 'TLV data · hex' : 'Data · hex', m.size - start) : null;
  return () => {
    const data = new Uint8Array(m.size);
    if (raw) data.set(raw(), start);
    let mode;
    for (const { s, label, write } of controls) {
      const ranges = s === selector ? null : casesOf(s);
      label.hidden = !!ranges && !ranges.some(([a, b]) => mode >= a && mode <= b);
      if (label.hidden) continue;
      const value = named(s.name, () => write(data));
      if (s === selector) mode = value;
    }
    return data;
  };
}

// state tells why sending is not possible. send and prepare receive a complete frame. A frame with
// split holds the data of a whole message, which goes out in several frames with these options.
export function setupCatalog({ state, send, stop, prepare }) {
  const list = $('list'), search = $('search'), panel = $('fields');
  let entries = [], selected, build, frame, busy = false;
  const replies = readReplies();
  const tokensOf = text => text.toLowerCase().split(/\s+/).map(normalized).filter(Boolean);
  const controls = () => [...panel.querySelectorAll('input, select')];

  function refresh() {
    const { reason, cyclic, channel } = state(frame);
    const long = selected && isSegmented(selected.m);
    const stopping = busy && !!busy.split;
    $('send').disabled = !stopping && (!!busy || !frame || !!reason);
    $('send').textContent = stopping ? 'Stop' : 'Send once on ' + channel;
    $('prepare').hidden = long;
    $('prepare').disabled = !frame || long || cyclic;
    $('hint').textContent = stopping ? '' : reason;
    $('split').hidden = !long;
    $('gap').disabled = !!$('reply').value.trim();
  }
  // The CAN ID that answers and the gap belong to a message and are remembered in this browser.
  function splitOptions(m) {
    const text = $('reply').value.trim().replace(/^0x/i, ''), gap = $('gap').valueAsNumber;
    if (!text) {
      if (!(gap >= 0 && gap <= 1000)) throw new Error('The gap must be 0 to 1000 ms');
      return { gap };
    }
    const id = parseInt(text, 16), ext = !!m.ext || id > 0x7ff;
    if (!/^[\da-f]{1,8}$/i.test(text) || id > 0x1fffffff) throw new Error('Enter the reply ID as a hexadecimal CAN ID');
    if (id === m.id && ext === !!m.ext) throw new Error('The reply needs another CAN ID than the message');
    return { reply: { id, ext } };
  }
  function preview() {
    frame = null;
    $('feedback').textContent = '';
    if (!selected) return refresh();
    const { m } = selected;
    try {
      let data = build();
      const fd = !!m.fd;
      if (fd && !isSegmented(m)) {
        const padded = new Uint8Array(dlcToLen(lenToDlc(data.length)));
        padded.set(data);
        data = padded;
      }
      frame = { id: m.id, ext: !!m.ext, fd, brs: fd && $('brs').checked, rtr: false, data };
      if (isSegmented(m)) frame.split = { frames: splitMessage(data, fd), ...splitOptions(m) };
      $('bytes').textContent = bytesText(data);
      const count = frame.split?.frames.length;
      $('count-frames').textContent = count ? data.length + ' bytes in ' + count + (fd ? ' CAN FD' : ' classic CAN') + (count === 1 ? ' frame' : ' frames') : '';
      showDecoded($('decoded'), decodeTree(m, data));
    } catch (e) {
      $('bytes').textContent = '';
      $('decoded').textContent = e.message;
    }
    $('decoded').classList.toggle('issue', !frame);
    refresh();
  }
  function choose(entry) {
    if (selected) selected.draft = controls().map(c => c.value);
    selected = entry;
    $('detail').hidden = !entry;
    for (const b of list.querySelectorAll('button')) b.setAttribute('aria-pressed', String(!!entry && b.entry === entry));
    panel.replaceChildren();
    if (!entry) return preview();
    const { m, id, path, codes, names } = entry;
    const fd = !!m.fd;
    $('title').textContent = entry.name;
    $('meta').textContent = [id + ' ' + m.name, ...path.map((fn, i) => (codes[i] + ' ' + fn.name).trim())].join(' › ') +
      ' · ' + m.size + ' bytes' + (fd ? ' · CAN FD' : '');
    $('brs').parentElement.hidden = !fd;
    const saved = replies[id] ?? {};
    $('reply').value = saved.reply ?? '';
    $('gap').value = saved.gap ?? 1;
    build = (m.functions ? functionInputs : signalInputs)(panel, entry, tokensOf(search.value));
    entry.draft?.forEach((value, i) => {
      const control = controls()[i];
      control.value = value;
      control.oninput?.();
    });
    preview();
  }
  function draw() {
    const tokens = tokensOf(search.value);
    const results = tokens.length ? entries.map(entry => ({ entry, points: rank(entry, tokens) }))
      .filter(r => r.points).sort((a, b) => b.points - a.points).map(r => r.entry) : entries;
    if (!tokens.length) for (const entry of entries) entry.match = '';
    list.replaceChildren();
    $('count').textContent = tokens.length ? results.length + ' of ' + entries.length : entries.length;
    if (!results.length) element(list, 'p', 'No matches. Try a name, CAN ID, code or value.', 'muted small');
    if (!results.includes(selected)) choose(results[0]);
    // Large databases appear in steps.
    let shown = 0;
    (function more() {
      const end = Math.min(results.length, Math.max(shown + 100, results.indexOf(selected) + 1));
      for (; shown < end; shown++) {
        const entry = results[shown];
        const b = element(list, 'button');
        b.entry = entry;
        b.setAttribute('aria-pressed', String(entry === selected));
        element(b, 'code', entry.id);
        element(b, 'strong', entry.name);
        element(b, 'small', [entry.path.length ? entry.names.slice(0, -1).join(' › ') : entry.fields.length + ' signals',
          entry.codes.at(-1), entry.match].filter(Boolean).join(' · '));
        b.title = entry.names.join(' › ');
        b.onclick = () => { if (selected !== entry) choose(entry); };
      }
      if (shown === results.length) return;
      const next = element(list, 'button', 'Show more…', 'more');
      next.onclick = () => { next.remove(); more(); };
    })();
  }
  panel.oninput = preview;
  $('brs').onchange = preview;
  $('split').oninput = () => {
    replies[selected.id] = { reply: $('reply').value.trim(), gap: $('gap').value };
    localStorage.setItem(replyKey, JSON.stringify(replies));
    preview();
  };
  search.oninput = draw;
  $('prepare').onclick = () => { if (frame) prepare(frame); };
  $('send').onclick = async () => {
    if (busy) return stop();
    if (!frame) return;
    const current = frame, count = current.split?.frames.length;
    let text, failed = false, shown = 0;
    busy = current;
    $('feedback').textContent = '';
    $('feedback').classList.remove('issue');
    refresh();
    const progress = n => {
      if (current !== frame || (n < count && performance.now() - shown < 100)) return;
      shown = performance.now();
      $('feedback').textContent = n + ' of ' + count + ' frames';
    };
    try { text = await send(current, progress); } catch (e) { text = e.message; failed = true; }
    busy = false;
    refresh();
    // Values changed meanwhile belong to another frame.
    if (current !== frame) return;
    $('feedback').textContent = text;
    $('feedback').classList.toggle('issue', failed);
  };
  return {
    refresh,
    install(messages) {
      // A database edited in the other tab keeps the open function and what was typed.
      const old = selected, draft = old && controls().map(c => c.value), same = JSON.stringify;
      selected = null;
      entries = messages.flatMap(entriesFor);
      $('panel').hidden = !entries.length;
      const next = old && entries.find(e => e.id === old.id && same(e.names) === same(old.names));
      if (next && same([next.m.size, next.codes, next.fields]) === same([old.m.size, old.codes, old.fields])) next.draft = draft;
      if (!next) search.value = '';
      choose(next ?? entries[0]);
      draw();
    },
  };
}
