import { readDbcFile, validate, key, decode, isSegmented } from './dbc.js';
import { createAssembler } from './isotp.js';

const $ = id => document.getElementById('dbc-' + id);

export function setupDecoder({ refresh, example, history, catalog }) {
  let active = new Map(), filename = '';
  const editors = new WeakMap();
  // Which part of a long message a frame carries. Live frames arrive one by one.
  let parts = new WeakMap(), live = createAssembler();

  function track(f, assembler = live) {
    const m = f.dir !== 'err' && !f.rtr && active.get(key(f));
    const part = m && isSegmented(m) && assembler.push(f);
    if (part) parts.set(f, part);
  }
  function trackAll(frames) {
    const assembler = createAssembler();
    for (const f of frames) track(f, assembler);
    return assembler;
  }

  function install(messages, name) {
    validate(messages);
    active = new Map(messages.map(m => [key(m), m]));
    filename = name;
    parts = new WeakMap();
    const { recent, file } = history();
    live = trackAll(recent);
    trackAll(file);
    catalog.install(messages);
    $('enabled').checked = true;
    $('status').textContent = name + ' · ' + messages.length + ' messages';
    $('error').textContent = '';
    refresh();
  }
  async function load(file) {
    try {
      const messages = await readDbcFile(file ?? await fetch('demo.dbc'));
      if (!file) example(await (await fetch('demo.asc')).text());
      install(messages, file?.name || 'demo.dbc');
    } catch (e) { $('error').textContent = 'Could not load DBC: ' + e.message; }
  }
  $('open').onclick = () => $('file').click();
  $('file').onchange = e => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) load(file);
  };
  $('demo').onclick = () => load();
  $('enabled').onchange = refresh;
  $('edit').onclick = () => editFrame();

  // Each editor has its own draft. Only an explicit Apply replaces the live decoder.
  function editFrame(frame) {
    const tab = window.open('editor.html#analyzer', '_blank');
    if (!tab) { $('error').textContent = 'Allow pop-ups to open the DBC editor.'; return; }
    const part = frame && parts.get(frame);
    if (part) frame = { ...frame, data: part.transfer.data.slice(0, part.transfer.received) };
    editors.set(tab, { frame, messages: [...active.values()], filename });
  }
  window.addEventListener('message', e => {
    if (e.origin !== location.origin || !e.source || !editors.has(e.source)) return;
    if (e.data?.type === 'editor-ready') {
      e.source.postMessage({ type: 'edit', ...editors.get(e.source) }, location.origin);
    } else if (e.data?.type === 'apply-dbc') {
      install(e.data.messages, e.data.filename);
      editors.set(e.source, { messages: [...active.values()], filename });
      e.source.postMessage({ type: 'dbc-applied' }, location.origin);
    }
  });
  if (location.hash === '#from-editor' && window.opener) {
    editors.set(window.opener, {});
    window.opener.postMessage({ type: 'analyzer-ready' }, location.origin);
  }
  function interpret(f) {
    const m = $('enabled').checked && active.get(key(f));
    if (!m) return '';
    if (!isSegmented(m)) return decode(m, f.data);
    const part = parts.get(f);
    if (!part) return '';
    if (part.done) return decode(m, part.transfer.data);
    return m.name + ' · ' + (part.error ?? part.received + ' of ' + part.transfer.total + ' bytes');
  }
  return { interpret, editFrame, track, trackAll };
}
