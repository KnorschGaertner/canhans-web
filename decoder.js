import { readDbcFile, validate, key, decodeTree, isSegmented } from './dbc.js';
import { createAssembler } from './isotp.js';

const $ = id => document.getElementById('dbc-' + id);

export function setupDecoder({ refresh, example, history, catalog }) {
  let active = new Map(), filename = '';
  const editors = new WeakMap();
  // The split message each frame belongs to. Live frames arrive one by one.
  let transfers = new WeakMap(), live = createAssembler();

  function track(f, assembler = live) {
    const m = f.dir !== 'err' && !f.rtr && active.get(key(f));
    const part = m && isSegmented(m) && assembler.push(f);
    if (!part) return;
    transfers.set(f, part.transfer);
    (part.transfer.frames ??= []).push(f);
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
    transfers = new WeakMap();
    const { recent, file } = history();
    live = trackAll(recent);
    trackAll(file);
    catalog.install(messages);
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
  $('edit').onclick = () => editFrame();

  // Each editor has its own draft. Only an explicit Apply replaces the live decoder.
  function editFrame(frame) {
    const tab = window.open('editor.html#analyzer', '_blank');
    if (!tab) { $('error').textContent = 'Allow pop-ups to open the DBC editor.'; return; }
    const transfer = frame && transfers.get(frame);
    if (transfer) frame = { ...frame, data: transfer.data.slice(0, transfer.received) };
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
  // All frames of the message f belongs to, in order.
  const framesOf = f => transfers.get(f)?.frames ?? [f];
  // Returns decoded for showDecoded in tree.js and, for a split message, its transfer with all frames so far.
  function inspect(f) {
    const m = active.get(key(f));
    if (!m) return { decoded: active.size ? 'The loaded DBC does not define this CAN ID.' : 'No DBC loaded. Choose Open .dbc to decode this frame.' };
    if (!isSegmented(m)) return { decoded: decodeTree(m, f.data) };
    const transfer = transfers.get(f);
    if (!transfer) return { decoded: m.name + ' · ' + (f.data[0] >> 4 === 3 ? 'Flow control from the receiver' : 'The first frame of this message is missing') };
    const { data, received, total, error } = transfer, done = !error && received === total;
    return { transfer, done, decoded: done ? decodeTree(m, data) : m.name + ' · ' + (error ? error + ' · ' : '') + received + ' of ' + total + ' bytes' };
  }
  return { inspect, framesOf, editFrame, track, trackAll };
}
