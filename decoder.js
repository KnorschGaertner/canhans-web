import { readDbcFile, validate, key, decode } from './dbc.js';

const $ = id => document.getElementById('dbc-' + id);

export function setupDecoder({ refresh, example }) {
  let active = new Map(), filename = '';
  const editors = new WeakMap();

  function install(messages, name) {
    validate(messages);
    active = new Map(messages.map(m => [key(m), m]));
    filename = name;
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
    return m ? decode(m, f.data) : '';
  }
  return { interpret, editFrame };
}
