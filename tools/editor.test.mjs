// Drives the DBC editor in headless Chromium over the DevTools protocol.
// Run: node tools/editor.test.mjs (set CHROME to use another browser binary)
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
let server, chrome, profile, socket, base, nextId = 0;
const pending = new Map(), problems = [];

const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextId;
  const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')); }, 10_000);
  pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v); }, reject: e => { clearTimeout(timer); reject(e); } });
  socket.send(JSON.stringify({ id, method, params }));
});
async function run(expression) {
  const { result, exceptionDetails } = await send('Runtime.evaluate',
    { expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}
// Helpers inside the page. Buttons are found by the text a user sees.
const helpers = `
  window.confirm = () => true;
  window.byId = id => document.getElementById('dbc-' + id);
  window.press = (text, root = document) => {
    const b = [...root.querySelectorAll('button')].find(b => b.textContent.includes(text));
    if (!b) throw new Error('No button: ' + text);
    b.click();
  };
  window.type = (label, value) => {
    const l = [...document.querySelectorAll('#dbc-fields label')].find(l => l.firstChild.textContent === label);
    if (!l) throw new Error('No field: ' + label);
    const input = l.querySelector('input, select');
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
  window.setSize = (id, value) => {
    byId(id).value = value;
    byId(id).dispatchEvent(new Event('input', { bubbles: true }));
  };
  window.sampleBytes = text => {
    byId('sample').value = text;
    byId('sample').dispatchEvent(new Event('input', { bubbles: true }));
  };
  // Clicks the last visible code, length or payload cell, or the one at the given index.
  window.part = (name, i = -1) => [...document.querySelectorAll('.cell.is-' + name)].at(i).click();
  window.view = () => ({ error: byId('error').textContent, sample: byId('sample').value,
    preview: [...byId('preview').children].map(l => l.textContent),
    selected: document.querySelector('#dbc-messages [aria-pressed=true] strong').textContent,
    tree: [...document.querySelectorAll('.tree strong')].map(s => s.textContent),
    groups: [...document.querySelectorAll('.group-title')].map(g => g.textContent),
    cells: [...document.querySelectorAll('.cell:not(.is-new)')].map(c => c.querySelector('code').textContent + ' ' + c.querySelector('span').textContent),
    detail: byId('detail')?.innerText });
`;
async function open(page) {
  await send('Page.navigate', { url: base + page });
  for (let i = 0; i < 100; i++) {
    await new Promise(r => setTimeout(r, 50));
    if (await run(`return location.href === ${JSON.stringify(base + page)} && document.readyState === 'complete' &&
      (!location.pathname.endsWith('editor.html') || !!document.querySelector('#dbc-fields .card'))`).catch(() => false)) {
      return run(helpers);
    }
  }
  throw new Error('Page did not load');
}

before(async () => {
  server = createServer(async (req, res) => {
    const name = new URL(req.url, 'http://x').pathname.slice(1);
    try {
      const body = await readFile(join(root, name));
      res.writeHead(200, { 'content-type': mime[extname(name)] ?? 'text/plain' }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://localhost:${server.address().port}/`;
  profile = await mkdtemp(join(tmpdir(), 'canhans-'));
  chrome = spawn(process.env.CHROME || 'chromium', ['--headless=new', '--remote-debugging-port=0', '--window-size=1280,1100',
    '--disable-popup-blocking', '--user-data-dir=' + profile, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const port = await new Promise((resolve, reject) => {
    chrome.on('error', reject);
    chrome.on('exit', code => reject(new Error('Browser exited: ' + code)));
    let log = '';
    chrome.stderr.on('data', d => {
      log += d;
      const match = log.match(/ws:\/\/[^:]+:(\d+)/);
      if (match) resolve(match[1]);
    });
  });
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  socket = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise(r => { socket.onopen = r; });
  socket.onmessage = e => {
    const { id, result, error, method, params } = JSON.parse(e.data);
    if (method === 'Runtime.exceptionThrown') problems.push(params.exceptionDetails.exception?.description);
    if (method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: true });
    if (!pending.has(id)) return;
    const { resolve, reject } = pending.get(id);
    pending.delete(id);
    if (error) reject(new Error(error.message));
    else resolve(result);
  };
  await send('Runtime.enable');
  await send('Page.enable');
});
after(async () => {
  socket?.close();
  if (chrome && chrome.exitCode === null) {
    const exited = new Promise(r => chrome.once('exit', r));
    chrome.kill();
    await exited;
  }
  server?.close();
  if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 5 });
  assert.deepEqual(problems, []);
});

const tree = name => `document.querySelector('#dbc-messages .node > [title="${name}"]')`;
const plus = name => `document.querySelector('[aria-label="Add a function inside ${name}"]')`;

test('builds four levels with + in the tree and exports them', async () => {
  await open('editor.html');
  await run(`press('+ Add'); type('Message name', 'Mine'); type('Length (bytes)', 24); press('Function codes', byId('fields'));
    type('Function name', 'Outer')`);
  for (const [parent, name] of [['Outer', 'Middle'], ['Middle', 'Inner'], ['Inner', 'Leaf']]) {
    await run(`${plus(parent)}.click()`);
    assert.equal(await run(`return document.activeElement.id`), 'dbc-code');
    await run(`type('Function name', '${name}')`);
  }
  await run(`document.querySelector('.cell.is-data').click()`);
  assert.equal(await run(`return document.activeElement.id`), 'dbc-byte-name');
  await run(`type('Name', 'Value'); press('+ Value'); type('Meaning', 'Off')`);
  let view = await run('return view()');
  assert.equal(view.error, '');
  assert.deepEqual(view.tree, ['Outer', 'Middle', 'Inner', 'Leaf']);
  assert.equal(view.selected, 'Leaf');
  assert.deepEqual(view.groups.slice(0, 4), ['0x0001 Outer', '0x0001 Middle', '0x0001 Inner', '0x0001 Leaf']);
  assert.equal(view.cells[16], '00 Value');
  assert.equal(view.sample, '00 01 00 0D 00 01 00 09 00 01 00 05 00 01 00 01 00 00 00 00 00 00 00 00');
  assert.deepEqual(view.preview, ['0x0001 Outer · 13 bytes', '0x0001 Middle · 9 bytes', '0x0001 Inner · 5 bytes',
    '0x0001 Leaf · 1 byte', 'Value = Off [0]']);

  // The header format of an outer container shifts the inner ones and keeps them.
  await run(`${tree('Outer')}.click(); part('code'); setSize('inside-code', 1); part('length'); setSize('inside-length', 1)`);
  view = await run('return view()');
  assert.equal(view.error, '');
  assert.match(view.sample, /^00 01 00 0B 01 09 00 01 00 05 00 01 00 01 00/);

  const text = await run(`let blob; const url = URL.createObjectURL; URL.createObjectURL = b => { blob = b; return url.call(URL, b); };
    HTMLAnchorElement.prototype.click = () => {}; byId('save').click(); return blob.text()`);
  const { readDbc } = await import('../dbc.js');
  let layout = readDbc(text).find(m => m.name === 'Mine');
  for (const name of ['Outer', 'Middle', 'Inner', 'Leaf']) {
    assert.equal(layout.functions[0].name, name);
    if (name === 'Leaf') assert.equal(layout.functions[0].fields[0].name, 'Value');
    layout = layout.functions[0].nested;
  }
});

test('the payload choice nests in place and removing the last function reverts it', async () => {
  await open('editor.html');
  await run(`press('+ Add'); type('Length (bytes)', 5); press('Function codes', byId('fields')); part('data')`);
  const choice = `[...document.querySelectorAll('.choices button')].at(-1)`;
  assert.equal(await run(`return ${choice}.disabled`), true);
  await run(`byId('title-edit').click(); type('Length (bytes)', 12); part('data')`);
  assert.equal(await run(`return ${choice}.disabled`), false);
  await run(`${choice}.click()`);
  let view = await run('return view()');
  assert.equal(view.selected, 'Function_1');
  assert.match(view.detail, /Functions inside Function_1/);
  assert.deepEqual(view.groups, ['0x0001 Function_1', 'Function inside', 'Payload']);
  await run(`${plus('Function_1')}.click()`);
  view = await run('return view()');
  assert.deepEqual(view.tree, ['Function_1', 'Function_1', 'Function_2']);
  assert.equal(view.error, '');
  await run(`press('Remove', byId('detail')); document.querySelector('.contents button').click(); part('code'); press('Remove', byId('detail')); part('data')`);
  view = await run('return view()');
  assert.deepEqual(view.tree, ['Function_1']);
  assert.equal(view.error, '');
  assert.equal(await run(`return ${choice}.getAttribute('aria-pressed')`), 'false');
});

test('pasted bytes select their function and unknown codes can be defined', async () => {
  await open('editor.html');
  await run(`press('Gateway'); byId('sample').focus(); sampleBytes('00 01 00 05 10 03 01 01 2A')`);
  let view = await run('return view()');
  assert.equal(view.selected, 'Climate');
  assert.equal(await run(`return document.activeElement.id`), 'dbc-sample');
  assert.ok(view.cells.includes('2A Temperature'));
  assert.deepEqual(view.preview.slice(-1), ['Temperature = 42']);
  await run(`sampleBytes('00 01 00 05 10 03 07 01 2A')`);
  view = await run('return view()');
  assert.equal(view.selected, 'Sensor');
  await run(`press('+ Define 0x07 in Sensor')`);
  view = await run('return view()');
  assert.equal(view.selected, 'Function_7');
  assert.equal(view.sample, '00 01 00 05 10 03 07 01 2A');
  // Looking around keeps the pasted bytes while they fit, and invalid input never breaks the page.
  await run(`${tree('Sensor')}.click()`);
  assert.equal((await run('return view()')).sample, '00 01 00 05 10 03 07 01 2A');
  await run(`${tree('Function_7')}.click(); part('code'); type('Code (hex)', 'zz')`);
  assert.match((await run('return view()')).error, /Forward › Sensor › Enter a valid function code/);
  await run(`type('Code (hex)', '7'); sampleBytes('0'); sampleBytes('')`);
  assert.equal((await run('return view()')).error, '');
});

test('a frame from the analyzer opens its function and applies back', async () => {
  await open('index.html');
  // The analyzer keeps the popup handle. Load the editor in it and read it from here.
  await run(`const real = window.open; window.open = (...a) => window.popup = real.apply(window, a); byId('demo').click();
    for (let i = 0; i < 100 && !document.querySelector('.inspectable'); i++) await new Promise(r => setTimeout(r, 50));
    window.line = [...document.querySelectorAll('.inspectable')].find(d => d.textContent.includes('558')); line.click(); line.querySelector('.details button').click();
    for (let i = 0; i < 100 && !popup.document.querySelector('.cell'); i++) await new Promise(r => setTimeout(r, 50));`);
  assert.match(await run(`return popup.document.querySelector('.tree [aria-pressed=true]').textContent`), /0x02Door/);
  assert.match(await run(`return popup.document.querySelector('.cell.named').textContent`), /01DoorState/);
  await run(`const input = popup.document.getElementById('dbc-byte-name'); input.value = 'Hatch';
    input.dispatchEvent(new popup.Event('input', { bubbles: true })); popup.document.getElementById('dbc-apply').click();
    for (let i = 0; i < 100 && !/Hatch/.test(document.body.innerText); i++) await new Promise(r => setTimeout(r, 50));`);
  assert.match(await run('return document.body.innerText'), /Payload:[^]*Hatch: Open \[1\]/);
  await run('popup.close()');
  await send('Page.bringToFront');
});

test('code and length bytes are clickable and resize from 1 to 4 bytes', async () => {
  await open('editor.html');
  await run(`press('Gateway'); ${tree('Door')}.click(); document.querySelectorAll('.cell.is-length')[2].click()`);
  // The third length byte belongs to Sensor, so the click opens it.
  let view = await run('return view()');
  assert.equal(view.selected, 'Sensor');
  assert.equal(await run('return document.activeElement.dataset.at'), '5');
  await run(`setSize('own-length', 3)`);
  assert.equal(await run('return document.activeElement.id'), 'dbc-own-length');
  await run(`part('code', 0)`);
  assert.equal(await run('return document.activeElement.dataset.at'), '0');
  await run(`setSize('own-code', 4); setSize('own-order', 1)`);
  view = await run('return view()');
  assert.equal(view.selected, 'Forward');
  assert.equal(view.error, '');
  assert.match(view.sample, /^01 00 00 00 08 00 10 00 00 04 01 02/);
  assert.equal(view.cells.filter(c => /Code/.test(c)).length, 5);
});

test('the card shows only the part selected in the frame', async () => {
  await open('editor.html');
  const labels = () => run(`return [...document.querySelectorAll('#dbc-detail label')].map(l => l.firstChild.textContent)`);
  const pressed = () => run(`return [...document.querySelectorAll('.cell[aria-pressed=true]')].map(c => c.querySelector('small')?.textContent ?? 'payload')`);
  const contents = () => run(`return !!document.querySelector('.contents, .choices')`);
  await run(`press('Gateway'); ${tree('Forward')}.click()`);
  assert.deepEqual([await labels(), await pressed(), await contents()], [[], ['payload'], true]);
  await run(`part('code', 0)`);
  assert.deepEqual(await labels(), ['Function name', 'Code (hex)', 'Last code, for a range', 'Function code size', 'Byte order']);
  assert.deepEqual([await pressed(), await contents()], [['1', '2'], false]);
  await run(`part('length', 0)`);
  assert.deepEqual([await labels(), await pressed(), await contents()], [['Length size', 'Byte order'], ['3', '4'], false]);
  // The dashed cells set the header of the functions inside.
  await run(`part('code')`);
  assert.deepEqual([await labels(), await pressed()], [['Function code size'], ['5']]);
  await run(`part('length')`);
  assert.deepEqual([await labels(), await pressed()], [['Length size'], ['6']]);
  await run(`${tree('Door')}.click()`);
  assert.deepEqual([await labels(), await pressed()], [['Length size'], ['8']]);
  await run(`part('data')`);
  assert.deepEqual((await labels()).slice(0, 3), ['Name', 'Description', 'Data type']);
  assert.equal((await labels()).some(l => /code|Length/i.test(l)), false);
  assert.equal(await contents(), true);
  // Only edited fields need a confirmation before functions replace them.
  await run(`window.confirm = () => false; press('More functions')`);
  assert.equal((await run('return view()')).selected, 'Door');
  assert.ok((await run('return view()')).cells.some(c => c.endsWith('DoorState')));
  await run(`${plus('Sensor')}.click(); part('data', 0); press('More functions')`);
  assert.match((await run('return view()')).detail, /Functions inside Function_3/);
});

test('code and length can be set to 0 bytes and back', async () => {
  await open('editor.html');
  await run(`press('+ Add'); type('Message name', 'Bare'); type('Length (bytes)', 8); press('Function codes', byId('fields'));
    type('Function name', 'Keep'); document.querySelector('.cell.is-data').click(); type('Name', 'Value');
    part('length'); setSize('own-length', 0)`);
  let view = await run('return view()');
  assert.equal(view.error, '');
  assert.equal(await run('return document.activeElement.id'), 'dbc-own-length');
  assert.deepEqual(view.cells.slice(0, 4), ['00 Code', '01 Code', '– No length', '00 Value']);
  // Removing the code has to ask before it drops other functions.
  await run(`${plus('Bare')}.click(); ${tree('Keep')}.click(); part('code'); window.confirm = () => false; setSize('own-code', 0)`);
  view = await run('return view()');
  assert.equal(view.tree.length, 2);
  assert.equal(await run(`return byId('own-code').value`), '2');
  await run(`window.confirm = () => true; setSize('own-code', 0)`);
  view = await run('return view()');
  assert.equal(view.error, '');
  assert.deepEqual(view.tree, ['Keep']);
  assert.equal(view.cells.length, 2 + 8);
  assert.deepEqual(view.cells.slice(0, 3), ['– No code', '– No length', '00 Value']);
  assert.equal(await run(`return !!byId('code')`), false);
  assert.equal(await run(`return ${plus('Bare')}.disabled`), true);
  await run(`sampleBytes('2A 01')`);
  assert.deepEqual((await run('return view()')).preview, ['Keep · 2 bytes', 'Value = 42', 'Byte 2 = 01']);
  if (process.env.SHOTS) await writeFile(join(process.env.SHOTS, 'zero.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
  // A function inside gets a code again, and the container can grow.
  await run(`${plus('Keep')}.click(); type('Function name', 'Inner'); ${plus('Keep')}.click()`);
  view = await run('return view()');
  assert.equal(view.error, '');
  assert.equal(view.tree.length, 3);
  await run(`${tree('Keep')}.click(); part('code', 0); setSize('own-code', 1)`);
  view = await run('return view()');
  assert.equal(view.error, '');
  assert.equal(await run(`return byId('code').value`), '01');
  assert.match(view.groups[0], /0x01 Keep/);
});

test('a field grows over free bytes, scales its value and keeps the next field', async () => {
  await open('editor.html');
  await run(`press('+ Add'); type('Length (bytes)', 12); press('Function codes', byId('fields')); part('data'); press('Name all other bytes');
    document.querySelectorAll('.cell.is-data')[4].click(); type('Name', 'Status');
    document.querySelector('.cell.is-data').click(); type('Name', 'Temperature')`);
  // Status keeps its byte, automatic names in between do not block.
  assert.equal(await run(`return [...byId('field-type').options].some(o => o.disabled)`), false);
  await run(`setSize('field-type', 'uint16')`);
  assert.equal(await run('return document.activeElement.id'), 'dbc-field-type');
  await run(`setSize('field-type', 'int16'); type('Factor', 0.1); type('Unit', '°C'); sampleBytes('00 01 00 05 FF 9C 01 02 03')`);
  let view = await run('return view()');
  assert.equal(view.error, '');
  assert.deepEqual(view.cells.slice(4, 9), ['FF Temperature', '9C Temperature', '01 Byte_7', '02 Byte_8', '03 Status']);
  assert.deepEqual(view.preview.slice(1), ['Temperature = -10 °C', 'Byte_7 = 1', 'Byte_8 = 2', 'Status = 3']);
  assert.match(view.detail, /Bytes 5–6/);
  // The second byte opens the same field.
  await run(`document.querySelectorAll('.cell.is-data')[4].click(); document.querySelectorAll('.cell.is-data')[1].click()`);
  assert.equal(await run(`return byId('byte-name').value`), 'Temperature');
  assert.equal(await run(`return document.querySelectorAll('.cell.is-data[aria-pressed=true]').length`), 2);
  await run(`setSize('field-type', 'float32'); sampleBytes('00 01 00 05 3F C0 00 00 03'); type('Factor', 1)`);
  assert.equal((await run('return view()')).preview[1], 'Temperature = 1.5 °C');
  await run(`setSize('field-type', 'uint8')`);
  view = await run('return view()');
  assert.equal(view.error, '');
  assert.equal(view.cells[5], 'C0 +');
});

test('add byte extends the message and every length on the way', async () => {
  await open('editor.html');
  // Typed bytes keep their values, only the lengths change.
  await run(`press('Device'); sampleBytes('00 01 00 04 02 01 03 2A'); byId('add-byte').click()`);
  let view = await run('return view()');
  assert.equal(view.error, '');
  assert.equal(view.sample, '00 01 00 05 02 01 03 2A 00');
  assert.equal(view.cells.at(-1), '00 Byte_9');
  assert.equal(await run('return document.activeElement.id'), 'dbc-byte-name');
  assert.match(await run(`return document.querySelector('.message-title').textContent`), /9 bytes/);
  await run(`type('Name', 'Extra'); byId('add-byte').click()`);
  view = await run('return view()');
  assert.equal(view.sample, '00 01 00 06 02 01 03 2A 00 00');
  assert.deepEqual(view.cells.slice(-2), ['00 Extra', '00 Byte_10']);
  // Nested functions update the outer lengths too, in generated bytes as well.
  await run(`press('Gateway'); sampleBytes('00 01 00 05 10 03 02 01 01'); byId('add-byte').click()`);
  view = await run('return view()');
  assert.equal(view.error, '');
  assert.equal(view.selected, 'Door');
  assert.equal(view.sample, '00 01 00 0D 10 0B 02 09 01 00 00 00 00 00 00 00 00');
  await run(`byId('generate').click(); byId('add-byte').click()`);
  assert.match((await run('return view()')).sample, /^00 01 00 0E 10 0C 02 0A /);
  // A function without any payload can start one, and long messages add on the last page.
  await run(`press('+ Add'); type('Length (bytes)', 4); press('Function codes', byId('fields')); byId('add-byte').click()`);
  view = await run('return view()');
  assert.deepEqual([view.error, view.sample], ['', '00 01 00 01 00']);
  await run(`byId('title-edit').click(); type('Length (bytes)', 68)`);
  await run(`byId('add-byte').click()`);
  assert.equal(await run(`return byId('page').value`), '1');
  assert.equal((await run('return view()')).cells.at(-1), '00 Byte_69');
  await run(`byId('title-edit').click(); type('Length (bytes)', 4095); setSize('page', 63); byId('page').dispatchEvent(new Event('change'))`);
  assert.equal(await run(`return !!byId('add-byte')`), false);
});

test('a larger type adds the missing bytes and going back removes them', async () => {
  await open('editor.html');
  // The last field: the message and its length grow.
  await run(`press('Device'); sampleBytes('00 01 00 04 02 01 03 2A'); part('data'); setSize('field-type', 'int32')`);
  let view = await run('return view()');
  assert.deepEqual([view.error, view.sample], ['', '00 01 00 07 02 01 03 2A 00 00 00']);
  assert.equal(await run('return document.activeElement.id'), 'dbc-field-type');
  assert.match(await run(`return document.querySelector('.message-title').textContent`), /11 bytes/);
  await run(`setSize('field-type', 'float64'); setSize('field-type', 'uint16')`);
  assert.equal((await run('return view()')).sample, '00 01 00 05 02 01 03 2A 00');
  await run(`setSize('field-type', 'uint8')`);
  assert.equal((await run('return view()')).sample, '00 01 00 04 02 01 03 2A');
  // In the middle: the fields behind move back with their values.
  await run(`part('data', 1); setSize('field-type', 'uint16')`);
  view = await run('return view()');
  assert.deepEqual([view.error, view.sample], ['', '00 01 00 05 02 01 00 03 2A']);
  assert.deepEqual(view.cells.slice(-4), ['01 Connection', '00 Connection', '03 Attempts', '2A DeviceID']);
  // Any other edit makes the size final.
  await run(`type('Name', 'Link'); setSize('field-type', 'uint8')`);
  view = await run('return view()');
  assert.deepEqual([view.error, view.cells.length], ['', 9]);
  // Nested lengths follow, and free bytes at the end are used before the message grows.
  await run(`press('Gateway'); sampleBytes('00 01 00 06 10 04 01 02 2A 37'); part('data', 0); setSize('field-type', 'uint32')`);
  view = await run('return view()');
  assert.deepEqual([view.error, view.sample], ['', '00 01 00 09 10 07 01 05 2A 00 00 00 37']);
  assert.match(await run(`return document.querySelector('.message-title').textContent`), /16 bytes/);
});

test('the CAN FD checkbox alone decides how a message travels', async () => {
  await open('editor.html');
  const shown = () => run(`return document.querySelector('.message-title .muted').textContent + ' | ' + byId('fd').checked`);
  await run(`press('+ Add')`);
  assert.equal(await shown(), '8 bytes · 1 classic CAN frame | false');
  await run(`type('Length (bytes)', 20)`);
  assert.equal(await shown(), '20 bytes · split into up to 3 classic CAN frames | false');
  await run(`byId('fd').click()`);
  assert.equal(await shown(), '20 bytes · 1 CAN FD frame | true');
  await run(`type('Length (bytes)', 100)`);
  assert.equal(await shown(), '100 bytes · split into up to 2 CAN FD frames | true');
  // The choice survives a new layout and more bytes.
  await run(`type('Length (bytes)', 8); byId('fd').click(); press('Function codes', byId('fields')); byId('add-byte').click()`);
  assert.equal(await shown(), '9 bytes · split into up to 2 classic CAN frames | false');
  await run(`press('Packet')`);
  assert.equal(await shown(), '12 bytes · 1 CAN FD frame | true');
  await run(`press('Report')`);
  assert.match(await shown(), /^100 bytes · split into up to 15 classic CAN frames/);
});

test('the message title opens its settings and any click elsewhere closes them', async () => {
  await open('editor.html');
  const click = async (selector, to = selector) => {
    const [from, end] = await run(`return ${JSON.stringify([selector, to])}.map(s => {
      const r = document.querySelector(s).getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })`);
    for (const [type, at] of [['mousePressed', from], ['mouseMoved', end], ['mouseReleased', end]]) {
      await send('Input.dispatchMouseEvent', { type, ...at, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
    }
  };
  const closed = () => run(`return byId('settings').hidden`);
  const focused = () => run(`return document.activeElement.parentElement.firstChild.textContent`);
  await run(`press('Device'); document.querySelector('.contents button').click()`);
  assert.equal(await closed(), true);
  assert.equal(await run(`return document.body.innerText.includes('Edit message')`), false);
  await click('.message-title strong');
  assert.deepEqual([await closed(), await focused()], [false, 'Message name']);
  // A click on a byte is not lost: it closes the settings, keeps the values and selects the byte.
  await run(`type('Message name', 'Renamed'); type('Length (bytes)', 10)`);
  await click('.cell.is-code');
  assert.deepEqual([await closed(), await run(`return byId('detail').querySelector('h2').textContent`)], [true, 'Function code']);
  assert.match(await run(`return document.querySelector('.message-title').textContent`), /Renamed10 bytes/);
  await click('.message-title code');
  assert.deepEqual([await closed(), await focused()], [false, 'CAN ID (hex)']);
  // Selecting text beyond the input, the CAN FD box and the settings themselves keep it open.
  await click('#dbc-settings input', '#dbc-detail h2');
  await click('#dbc-fd');
  await click('#dbc-settings summary');
  assert.equal(await closed(), false);
  // An invalid ID stays open until it is corrected.
  await run(`type('CAN ID (hex)', 'zz')`);
  await click('#dbc-detail h2');
  assert.equal(await closed(), false);
  await run(`type('CAN ID (hex)', '55A')`);
  await click('#dbc-detail h2');
  assert.equal(await closed(), true);
  assert.equal((await run('return view()')).error, '');
  await click('.message-title .muted');
  assert.equal(await focused(), 'Length (bytes)');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  assert.deepEqual([await closed(), await run('return document.activeElement.id')], [true, 'dbc-title-edit']);
  // The title stays on one line while there is room.
  assert.ok(await run(`return byId('title-edit').offsetHeight`) < 50);
  // New messages start open.
  await run(`press('+ Add')`);
  assert.equal(await closed(), false);
  if (process.env.SHOTS) await writeFile(join(process.env.SHOTS, 'settings.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
});

test('remove byte undoes add byte and takes out any field', async () => {
  await open('editor.html');
  const state = () => run(`const v = view(); return [v.error, v.sample, v.cells.filter(c => !/Code|Length/.test(c))]`);
  await run(`press('Device'); sampleBytes('00 01 00 04 02 01 03 2A'); byId('add-byte').click(); byId('add-byte').click()`);
  assert.equal((await state())[1], '00 01 00 06 02 01 03 2A 00 00');
  // The new byte is selected, so removing it again is one click.
  await run(`press('Remove byte', byId('detail'))`);
  assert.equal(await run(`return document.activeElement.querySelector('span').textContent`), 'Byte_9');
  await run(`press('Remove byte', byId('detail'))`);
  assert.equal((await state())[1], '00 01 00 04 02 01 03 2A');
  // A field in the middle: the values behind it move up. Labels ask first.
  await run(`window.confirm = () => false; part('data', 1); press('Remove byte', byId('detail'))`);
  assert.equal((await state())[1], '00 01 00 04 02 01 03 2A');
  await run(`window.confirm = () => true; press('Remove byte', byId('detail'))`);
  assert.deepEqual(await state(), ['', '00 01 00 03 02 03 2A', ['02 PairingStatus', '03 Attempts', '2A DeviceID']]);
  assert.equal(await run(`return byId('byte-name').value`), 'Attempts');
  // A field of several bytes goes as a whole.
  await run(`part('data'); setSize('field-type', 'uint16')`);
  assert.equal((await state())[1], '00 01 00 04 02 03 2A 00');
  await run(`press('Remove 2 bytes', byId('detail'))`);
  assert.deepEqual(await state(), ['', '00 01 00 02 02 03', ['02 PairingStatus', '03 Attempts']]);
  // Power needs two bytes, so the message keeps them.
  await run(`part('data'); press('Remove byte', byId('detail'))`);
  assert.deepEqual(await state(), ['', '00 01 00 01 02 00', ['02 PairingStatus', '00 +']]);
  // Every length on the way counts the removed byte, down to an empty payload.
  await run(`press('+ Add'); type('Length (bytes)', 8); press('Function codes', byId('fields')); byId('title-edit').click();
    ${plus('Function_1')}.click(); type('Function name', 'Inner'); part('data', 0)`);
  await run(`while (!document.querySelector('.cell.is-payload')) { part('data'); press('Remove byte', byId('detail')); }`);
  const view = await run('return view()');
  assert.deepEqual([view.error, view.sample, view.cells.at(-1)], ['', '00 01 00 04 00 01 00 00', 'No bytes Plain command']);
  await run(`byId('add-byte').click()`);
  assert.equal((await run('return view()')).sample, '00 01 00 05 00 01 00 01 00');
  await run(`sampleBytes('00 01 00 05 00 01 00 01 7F'); part('data'); press('Remove byte', byId('detail'))`);
  assert.equal((await run('return view()')).sample, '00 01 00 04 00 01 00 00');
});

test('the symbol next to an error leads to the input at fault and marks it', async () => {
  await open('editor.html');
  // Goes somewhere else first, then follows the symbol. Returns the label of the marked input.
  const follow = async away => {
    await run(away);
    assert.notEqual(await run(`return byId('error').textContent`), '');
    await run(`byId('error-show').click()`);
    return run(`const w = document.querySelectorAll('.wrong'); if (w.length !== 1 || w[0] !== document.activeElement) throw new Error('Not marked');
      const r = w[0].getBoundingClientRect(); if (!r.width) throw new Error('Hidden');
      return [w[0].closest('label').firstChild.textContent, w[0].value, document.querySelector('.message-title strong').textContent]`);
  };
  const fine = async () => {
    assert.equal((await run('return view()')).error, '');
    assert.equal(await run(`return !!byId('error-show') || !!document.querySelector('.wrong')`), false);
  };
  // Nested field with an invalid name, seen from another message.
  await run(`press('Gateway'); ${tree('Door')}.click(); part('data', 0); type('Name', 'door state')`);
  assert.match((await run('return view()')).error, /Forward › Sensor › “door state”: Use a unique signal name/);
  assert.deepEqual(await follow(`press('Packet')`), ['Name', 'door state', 'Gateway']);
  assert.equal((await run('return view()')).selected, 'Door');
  if (process.env.SHOTS) {
    await new Promise(r => setTimeout(r, 250));
    await writeFile(join(process.env.SHOTS, 'wrong.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
  }
  // The button sits at the right end of the bar, also on a phone and in the dark theme.
  const right = `const b = byId('error-show').getBoundingClientRect(), box = byId('error').getBoundingClientRect();
    return box.right - b.right < 12 && b.top >= box.top && b.bottom <= box.bottom && document.documentElement.scrollWidth <= innerWidth`;
  assert.equal(await run(right), true);
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await send('Emulation.setDeviceMetricsOverride', { width: 400, height: 900, deviceScaleFactor: 1, mobile: true });
  assert.equal(await run(right), true);
  if (process.env.SHOTS) {
    await run(`byId('error').scrollIntoView()`);
    await writeFile(join(process.env.SHOTS, 'wrong-narrow.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
    await send('Emulation.clearDeviceMetricsOverride');
    await run('scrollTo(0, 0)');
    await writeFile(join(process.env.SHOTS, 'wrong-dark.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
  }
  await send('Emulation.clearDeviceMetricsOverride');
  await send('Emulation.setEmulatedMedia', { features: [] });
  await run(`type('Name', 'DoorState')`);
  await fine();
  // Function code, function name, value label and length size.
  await run(`part('code'); type('Code (hex)', '1')`);
  assert.deepEqual(await follow(`press('Report')`), ['Code (hex)', '01', 'Gateway']);
  await run(`type('Code (hex)', '2'); type('Function name', ' ')`);
  assert.equal((await follow(`part('data', 0)`))[0], 'Function name');
  await run(`type('Function name', 'Door'); part('data', 0); press('+ Value'); [...document.querySelectorAll('.value-pair')].at(-1).querySelector('input').value = 300;
    [...document.querySelectorAll('.value-pair')].at(-1).querySelector('input').dispatchEvent(new Event('input', { bubbles: true }))`);
  assert.deepEqual((await follow(`press('Report')`)).slice(0, 2), ['Value', '300']);
  await run(`[...document.querySelectorAll('.value-pair')].at(-1).querySelector('button').click()`);
  await fine();
  // The message itself, also when a search hides it.
  await run(`byId('title-edit').click(); type('Message name', 'Packet')`);
  assert.deepEqual(await follow(`press('Sensor'); byId('search').value = 'zzz'; byId('search').dispatchEvent(new Event('input'))`), ['Message name', 'Packet', 'Packet']);
  await run(`type('Message name', 'Gateway')`);
  await fine();
  // Fixed signals, including inputs inside collapsed details.
  await run(`press('0x555')`);
  for (const [label, bad, good] of [['Signal name', '1x', 'State'], ['Multiplexer', 'q', '']]) {
    await run(`type('${label}', '${bad}')`);
    assert.deepEqual(await follow(`press('Report')`), [label, bad, 'Sensor']);
    await run(`type('${label}', '${good}')`);
    await fine();
  }
});

test('long messages show only their data, one page at a time', async () => {
  await open('editor.html');
  await run(`press('+ Add'); type('Message name', 'Long'); type('Length (bytes)', 300); press('Function codes', byId('fields'))`);
  let view = await run('return view()');
  assert.equal(view.error, '');
  assert.equal(view.cells.length, 4 + 64);
  assert.doesNotMatch(await run(`return document.querySelector('main').innerText`), /ISO-TP|flow control/i);
  await run(`setSize('page', 4); byId('page').dispatchEvent(new Event('change'))`);
  assert.equal(await run('return document.activeElement.id'), 'dbc-page');
  assert.equal(await run(`return document.querySelector('.cell.is-data small').textContent`), '261');
  await run(`[...document.querySelectorAll('.cell.is-data')].at(-1).click(); type('Name', 'Last')`);
  view = await run('return view()');
  assert.equal(view.error, '');
  assert.equal(view.cells.at(-1), '00 Last');
  assert.equal(view.sample.split(' ').length, 300);
  assert.match(view.sample, /^00 01 01 28 /);
  await run(`part('length'); setSize('own-length', 1)`);
  assert.match((await run('return view()')).error, /cannot count up to Last/);
  assert.ok(await run(`return byId('frame').offsetHeight`) < 420);
  await run(`setSize('own-length', 2); press('Fixed signals')`);
  assert.equal(await run(`return document.querySelectorAll('.byte-map button').length`), 64);
  await run(`byId('page-next').click(); document.querySelector('.byte-map button').click()`);
  assert.equal(await run(`return document.querySelector('.signal input').value`), 'Byte_64');
  await run(`type('Length (bytes)', 4095)`);
  const ms = await run(`const t = performance.now(); press('Function codes', byId('fields')); type('Function name', 'Big'); return performance.now() - t`);
  assert.ok(ms < 500, 'Slow at full length: ' + ms);
});

test('the analyzer joins split messages and opens the joined data', async () => {
  await open('index.html');
  await run(`const real = window.open; window.open = (...a) => window.popup = real.apply(window, a); byId('demo').click();
    for (let i = 0; i < 100 && !document.querySelector('.inspectable'); i++) await new Promise(r => setTimeout(r, 50));`);
  await run(`window.linesOf = id => [...document.querySelectorAll('.inspectable')].filter(d => d.firstChild.data.includes(' ' + id + ' '));
    window.shown = () => [...document.querySelectorAll('.details .decoded')].map(d => d.innerText);
    window.parts = () => [...document.querySelectorAll('.details .part')].map(p => p.textContent)`);
  // The candump shows only frames until one is clicked.
  assert.deepEqual(await run('return shown()'), []);
  await run(`linesOf('559')[1].click()`);
  assert.deepEqual(await run('return parts()'), ['First', 'Consecutive', 'Last', 'Joined']);
  assert.equal(await run(`return document.querySelector('.part.current').textContent`), 'Consecutive');
  assert.equal(await run(`return document.querySelectorAll('.member').length`), 3);
  // Indented lines like YAML. Bytes without a definition share one.
  assert.deepEqual(await run('return shown()'), [['Report:', '  FunctionCode: 0x0001 (Snapshot)', '  Length: 16', '  Temperature: 21.5 degC', '  Humidity: 45',
    '  Bytes 8–19: ' + Array(12).fill('00').join(' '), '  Status: Warning [2]'].join('\n')]);
  // Another frame of the same message moves it there, and a second click closes it.
  await run(`linesOf('559')[2].click()`);
  assert.deepEqual(await run(`return linesOf('559').map(d => !!d.querySelector('.details'))`), [false, false, true]);
  await run(`linesOf('559')[2].click()`);
  assert.deepEqual(await run(`return [shown().length, document.querySelectorAll('.member').length]`), [0, 0]);
  // Several messages can stay open, also after the list is drawn again.
  await run(`linesOf('555')[0].click(); linesOf('558')[0].click(); document.getElementById('dump-ascii').click()`);
  const lines = await run('return shown()');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^Sensor:\n  State: Active  # Operating mode\n  Temperature: /);
  assert.match(lines[1], /\n  Payload:\n    FunctionCode: .*\n    Length: \d+\n    Payload:\n      FunctionCode: /);
  await run(`linesOf('559')[0].click(); linesOf('559')[0].querySelector('.details button').click();
    for (let i = 0; i < 100 && !popup.document.querySelector('.cell'); i++) await new Promise(r => setTimeout(r, 50));`);
  assert.equal(await run(`return popup.document.getElementById('dbc-sample').value`),
    '00 01 00 10 00 D7 2D 00 00 00 00 00 00 00 00 00 00 00 00 02');
  await run('popup.close()');
  await send('Page.bringToFront');
});

// A gs_usb adapter with two channels that records what is sent and confirms every frame.
const adapter = `(() => {
  const words = n => { const v = new DataView(new ArrayBuffer(n.length * 4)); n.forEach((x, i) => v.setUint32(i * 4, x, true)); return v; };
  const timing = [1, 256, 1, 128, 128, 1, 512, 1], waiting = [], ready = [];
  window.sent = [];
  const push = r => waiting.length ? waiting.shift()(r) : ready.push(r);
  const device = { vendorId: 0x1209, productId: 0xca01, opened: true, serialNumber: '1', productName: 'Fake', configuration: { interfaces: [{
      interfaceNumber: 0, alternates: [{ interfaceClass: 255, endpoints: [
        { type: 'bulk', direction: 'in', endpointNumber: 1, packetSize: 64 }, { type: 'bulk', direction: 'out', endpointNumber: 2 }] }] }] },
    async claimInterface() {}, async releaseInterface() {}, async close() {},
    async controlTransferOut() { return { status: 'ok' }; },
    async controlTransferIn({ request }) {
      const data = request === 5 ? words([1 << 24, 1, 1]) : request === 14 ? words([0, 0, 0]) :
        words([(1 << 0) | (1 << 8) | (1 << 10) | (1 << 13), 80e6, ...timing, ...timing]);
      return { status: 'ok', data };
    },
    async transferOut(ep, buffer) {
      if (window.failNext) { window.failNext = false; return { status: 'stall' }; }
      const v = new DataView(buffer.slice(0));
      sent.push({ id: v.getUint32(4, true), dlc: v.getUint8(8), ch: v.getUint8(9), flags: v.getUint8(10),
        data: [...new Uint8Array(v.buffer, 12)].map(b => b.toString(16).padStart(2, '0')).join('') });
      if (window.silent) return { status: 'ok' };
      push({ status: 'ok', data: v });
      // A receiver on ID 7E8 answers first frames, asking for blocks of four.
      const kind = v.getUint8(12) >> 4;
      if (window.receiver && (kind === 1 || (kind === 2 && !((sent.length - receiver) % 4)))) {
        if (kind === 1) window.receiver = sent.length;
        const answer = new DataView(new ArrayBuffer(20));
        answer.setUint32(0, 0xffffffff, true); answer.setUint32(4, 0x7e8, true); answer.setUint8(8, 3); answer.setUint8(9, v.getUint8(9));
        [0x30, 4, 1].forEach((b, i) => answer.setUint8(12 + i, b));
        push({ status: 'ok', data: answer });
      }
      return { status: 'ok' };
    },
    transferIn: () => new Promise(r => ready.length ? r(ready.shift()) : waiting.push(r)) };
  Object.defineProperty(navigator, 'usb', { value: { addEventListener() {}, async getDevices() { return [device]; } } });
})()`;
test('the catalog finds functions, computes the bytes and sends them', async () => {
  const { identifier } = await send('Page.addScriptToEvaluateOnNewDocument', { source: adapter });
  try {
    await open('index.html');
    await run(`window.cat = id => document.getElementById('catalog-' + id);
      window.set = (title, value) => {
        const l = [...cat('fields').querySelectorAll('label')].find(l => l.firstChild.textContent.startsWith(title) && !l.hidden);
        if (!l) throw new Error('No input: ' + title);
        const input = l.querySelector('select') ?? l.querySelector('input');
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };
      window.find = text => { cat('search').value = text; cat('search').dispatchEvent(new Event('input')); };
      window.wait = async ok => { for (let i = 0; i < 60 && !ok(); i++) await new Promise(r => setTimeout(r, 50)); if (!ok()) throw new Error('Timed out: ' + ok); };
      window.see = () => ({ title: cat('title').textContent, bytes: cat('bytes').textContent, decoded: cat('decoded').textContent,
        hint: cat('hint').textContent, feedback: cat('feedback').textContent, send: !cat('send').disabled, prepare: !cat('prepare').disabled,
        list: [...cat('list').querySelectorAll('strong')].map(s => s.textContent) });
      byId('demo').click(); await wait(() => !cat('panel').hidden)`);
    let view = await run('return see()');
    for (const name of ['Pairing', 'Climate', 'Door', 'Snapshot']) assert.ok(view.list.includes(name), name);
    assert.ok(!view.list.includes('Forward'));
    assert.deepEqual([view.send, view.prepare, view.hint], [false, true, 'Start this channel to send.']);

    // Classic CAN frame with labels. Both send forms share the channel.
    await run(`cat('channel').value = 0; cat('channel').dispatchEvent(new Event('change', { bubbles: true }))`);
    assert.equal(await run(`return document.getElementById('tx-ch').value`), '0');
    await run(`document.querySelector('.channels .fd').checked = false; document.querySelector('.channels .fd').dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('.channels .start').click(); await wait(() => !cat('send').disabled); find('pairing');
      set('PairingStatus', '2'); set('Connection', '1')`);
    view = await run('return see()');
    assert.equal(view.title, 'Pairing');
    assert.match(view.bytes, /^00 01 00 0\d 02 01/);
    assert.match(view.decoded, /PairingStatus: Pairing pending \[2\].*Connection: Online \[1\]/);
    await run(`cat('send').click(); await wait(() => cat('feedback').textContent)`);
    assert.match((await run('return see()')).feedback, /^Sent 0x557 on CAN1/);
    const [first] = await run('return sent');
    assert.deepEqual([first.id, first.dlc, first.ch, first.flags], [0x557, 8, 0, 0]);
    assert.equal(first.data, view.bytes.replaceAll(' ', '').toLowerCase());

    // A code inside a range can be searched, wrong input blocks sending.
    await run(`find('0x0012')`);
    assert.match((await run('return see()')).bytes, /^00 12 /);
    await run(`set('Power code', '20')`);
    view = await run('return see()');
    assert.match(view.decoded, /hexadecimal code in 0x0010–0x001F/);
    assert.deepEqual([view.send, view.prepare], [false, false]);

    // Nested functions need CAN FD here. Values may use a comma, every length is computed.
    await run(`find('climate')`);
    view = await run('return see()');
    assert.deepEqual([view.title, view.send, view.hint], ['Climate', false, 'Start this channel with CAN FD to send this message.']);
    await run(`document.querySelector('.channels .start').click(); await wait(() => !document.querySelector('.channels .fd').disabled);
      document.querySelector('.channels .fd').checked = true; document.querySelector('.channels .fd').dispatchEvent(new Event('change', { bubbles: true }));
      document.querySelector('.channels .start').click(); await wait(() => !cat('send').disabled);
      set('Temperature', '42'); set('Humidity', '55'); cat('send').click(); await wait(() => sent.length === 2)`);
    const second = await run('return sent[1]');
    assert.deepEqual([second.id, second.dlc, second.flags], [0x558, 10, 6]);
    assert.match(second.data, /^00010006100401022a370000/);
    // The confirmed frame is in the log and can be decoded there.
    await run(`document.getElementById('asc-close').click(); await wait(() => document.querySelector('.inspectable'));
      document.querySelector('.inspectable:last-child').click(); await wait(() => /Temperature: 42.*Humidity: 55/.test(document.querySelector('.details').textContent))`);

    // A failed transfer is reported.
    await run(`failNext = true; cat('send').click(); await wait(() => cat('feedback').textContent.includes('failed'))`);
    assert.equal(await run('return sent.length'), 2);
    if (process.env.SHOTS) {
      await run(`cat('panel').scrollIntoView()`);
      await writeFile(join(process.env.SHOTS, 'catalog.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
    }

    // The Send panel takes over the frame. Cyclic sending blocks the catalog.
    await run(`cat('prepare').click()`);
    assert.deepEqual(await run(`return ['id', 'data'].map(k => document.getElementById('tx-' + k).value)`), ['558', (await run('return see()')).bytes]);
    await run(`document.getElementById('tx-period').value = 50; document.getElementById('tx-cycle').click(); await wait(() => sent.length >= 4)`);
    view = await run('return see()');
    assert.deepEqual([view.send, view.prepare, view.hint], [false, false, 'Stop cyclic sending first.']);
    assert.equal(await run(`document.getElementById('tx-cycle').click(); return sent[3].data`), second.data);

    // Long messages go out in several frames, paced by the receiver.
    await run(`find('snapshot'); set('Temperature', '21,5'); set('Humidity', '45'); set('Status', '2')`);
    view = await run('return see()');
    assert.deepEqual([view.send, await run(`return cat('prepare').hidden`)], [true, true]);
    assert.equal(await run(`return cat('count-frames').textContent`), '20 bytes in 3 classic CAN frames');
    const option = (id, value) => run(`cat('${id}').value = '${value}'; cat('${id}').dispatchEvent(new Event('input', { bubbles: true }))`);
    const start = `sent.length = 0; cat('send').click(); await wait(() => cat('send').textContent !== 'Stop'); return [cat('feedback').textContent, sent.map(f => f.data)]`;
    const long = ['10140001001000d7', '212d000000000000', '2200000000000002'];
    let [feedback, data] = await run(start);
    assert.match(feedback, /^Sent 0x559 in 3 frames on CAN1/);
    assert.deepEqual(data.map(d => d.slice(0, 16)), long);
    await option('reply', '7E8');
    assert.equal(await run(`return cat('gap').disabled`), true);
    [feedback, data] = await run('window.receiver = 1;' + start);
    assert.match(feedback, /^Sent 0x559 in 3 frames/);
    assert.deepEqual(data.map(d => d.slice(0, 16)), long);
    await run(`document.querySelector('.inspectable:last-child').click(); await wait(() => /Temperature: 21.5 degC.*Humidity: 45/.test(document.querySelector('.inspectable:last-child .details').textContent))`);
    await run(`set('Payload length', 90)`);
    [feedback, data] = await run(start);
    assert.match(feedback, /in 14 frames/);
    // An open message fills up while its frames arrive, stays in view and shortens a long list.
    await option('reply', '');
    await option('gap', '40');
    const growing = await run(`document.getElementById('dump-clear').click(); cat('send').click();
      await wait(() => document.querySelector('.inspectable')); document.querySelector('.inspectable').click();
      const first = document.querySelector('.details').innerText;
      await wait(() => cat('send').textContent !== 'Stop'); await wait(() => /Temperature/.test(document.querySelector('.details').innerText));
      const box = document.getElementById('dump'), line = document.querySelector('.open').getBoundingClientRect();
      return [first, [...document.querySelectorAll('.details .part')].map(p => p.textContent), document.querySelector('.details').innerText,
        document.querySelectorAll('.member').length, line.top >= box.getBoundingClientRect().top - 1]`);
    assert.match(growing[0], /Report · \d+ of 94 bytes/);
    assert.deepEqual(growing[1], ['First', ...Array(5).fill('Consecutive'), '…', 'Last', 'Joined']);
    assert.match(growing[2], /7 more consecutive frames/);
    assert.deepEqual(growing.slice(3), [14, true]);
    await option('reply', '7E8');
    // No answer, no acknowledgement and Stop end it with a reason.
    [feedback, data] = await run('window.receiver = 0;' + start);
    assert.deepEqual([feedback, data.length], ['No answer from the receiver', 1]);
    await option('reply', 'xyz');
    assert.match((await run('return see()')).decoded, /hexadecimal CAN ID/);
    await option('reply', '559');
    assert.match((await run('return see()')).decoded, /another CAN ID/);
    await option('reply', '');
    [feedback] = await run('window.silent = true;' + start);
    assert.equal(feedback, 'No node on the bus acknowledges the frames');
    await option('gap', '300');
    await run(`window.silent = false; sent.length = 0; cat('send').click(); await wait(() => sent.length === 2)`);
    assert.equal(await run(`return cat('send').textContent`), 'Stop');
    if (process.env.SHOTS) {
      await run(`cat('panel').scrollIntoView(); scrollBy(0, -80)`);
      await writeFile(join(process.env.SHOTS, 'split.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
    }
    await run(`cat('send').click(); await wait(() => cat('send').textContent !== 'Stop')`);
    assert.equal((await run('return see()')).feedback, 'Stopped');
    assert.ok(await run('return sent.length') < 5);
    // The choice is remembered per message.
    await run(`find('climate'); find('snapshot')`);
    assert.equal(await run(`return cat('gap').value`), '300');
    await run(`set('Payload length', 16)`);
    await run(`set('Temperature', '21,5')`);
    assert.match((await run('return see()')).bytes, /^00 01 00 10 00 D7 /);
    await run(`set('Temperature', '21.55')`);
    assert.match((await run('return see()')).decoded, /Temperature: Use steps of 0.1/);
    await run(`find('climate')`);
    assert.match((await run('return see()')).decoded, /Temperature: 42/);
    // Fixed signals and their data.
    await run(`find('0x555')`);
    assert.equal((await run('return see()')).title, 'Sensor');
    await send('Emulation.setDeviceMetricsOverride', { width: 400, height: 1600, deviceScaleFactor: 1, mobile: true });
    assert.equal(await run('return document.documentElement.scrollWidth <= innerWidth'), true);
    if (process.env.SHOTS) {
      await run(`cat('panel').scrollIntoView()`);
      await writeFile(join(process.env.SHOTS, 'catalog-narrow.png'), Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
    }
    await send('Emulation.clearDeviceMetricsOverride');
  } finally {
    await run('localStorage.clear()');
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  }
});

test('deep nesting and narrow screens do not scroll the page sideways', async () => {
  const shot = async name => process.env.SHOTS && writeFile(join(process.env.SHOTS, name),
    Buffer.from((await send('Page.captureScreenshot')).data, 'base64'));
  const fits = 'return document.documentElement.scrollWidth <= innerWidth';
  await open('editor.html');
  await shot('start.png');
  await run(`press('Gateway')`);
  await shot('root.png');
  await run(`${tree('Forward')}.click()`);
  await shot('container.png');
  await run(`press('Device')`);
  await run(`document.querySelector('.contents button').click()`);
  await shot('add.png');
  await run(`press('Gateway'); ${tree('Forward')}.click()`);
  await run(`part('code', 0)`);
  await shot('code.png');
  await run(`part('length', 0)`);
  await shot('length.png');
  await run(`part('code')`);
  await shot('inside.png');
  await run(`part('payload')`);
  await run(`${tree('Door')}.click()`);
  await shot('leaf.png');
  await send('Emulation.setDeviceMetricsOverride', { width: 400, height: 2000, deviceScaleFactor: 1, mobile: true });
  assert.equal(await run(fits), true);
  await shot('narrow.png');
  await run(`press('+ Add'); type('Length (bytes)', 64); press('Function codes', byId('fields'))`);
  for (let i = 0; i < 14; i++) await run(`[...document.querySelectorAll('.tree .add')].at(-1).click()`);
  assert.equal((await run('return view()')).tree.length, 15);
  assert.equal(await run(`const row = document.querySelector('.tree [aria-pressed=true]').getBoundingClientRect();
    const box = byId('messages').getBoundingClientRect(); return row.left >= box.left && row.right <= box.right`), true);
  assert.equal(await run(fits), true);
  await send('Emulation.clearDeviceMetricsOverride');
  assert.equal(await run(fits), true);
  await shot('deep.png');
  await run(`press('Report'); document.querySelector('.contents button').click(); scrollTo(0, 0)`);
  await shot('field.png');
  await run(`press('+ Add'); type('Length (bytes)', 300); press('Function codes', byId('fields')); setSize('own-code', 4); part('length'); setSize('own-length', 3); scrollTo(0, 0)`);
  await shot('long.png');
  await send('Emulation.setDeviceMetricsOverride', { width: 400, height: 1600, deviceScaleFactor: 1, mobile: true });
  assert.equal(await run(fits), true);
  await shot('long-narrow.png');
  assert.equal((await run('return view()')).error, '');
});
