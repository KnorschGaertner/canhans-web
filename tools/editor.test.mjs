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
  await run(`press('Edit message'); type('Length (bytes)', 12); part('data')`);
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
    for (let i = 0; i < 100 && !/Gateway/.test(document.body.innerText); i++) await new Promise(r => setTimeout(r, 50));
    [...document.querySelectorAll('[title="Open this frame in the DBC editor"]')].find(d => d.textContent.includes('558')).click();
    for (let i = 0; i < 100 && !popup.document.querySelector('.cell'); i++) await new Promise(r => setTimeout(r, 50));`);
  assert.match(await run(`return popup.document.querySelector('.tree [aria-pressed=true]').textContent`), /0x02Door/);
  assert.match(await run(`return popup.document.querySelector('.cell.named').textContent`), /01DoorState/);
  await run(`const input = popup.document.getElementById('dbc-byte-name'); input.value = 'Hatch';
    input.dispatchEvent(new popup.Event('input', { bubbles: true })); popup.document.getElementById('dbc-apply').click();
    for (let i = 0; i < 100 && !/Hatch/.test(document.body.innerText); i++) await new Promise(r => setTimeout(r, 50));`);
  assert.match(await run('return document.body.innerText'), /Payload={.*Hatch=Open \[1\]}}/);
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
  await run(`press('Edit message'); type('Length (bytes)', 68)`);
  await run(`byId('add-byte').click()`);
  assert.equal(await run(`return byId('page').value`), '1');
  assert.equal((await run('return view()')).cells.at(-1), '00 Byte_69');
  await run(`press('Edit message'); type('Length (bytes)', 4095); setSize('page', 63); byId('page').dispatchEvent(new Event('change'))`);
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

test('long messages show only their data, one page at a time', async () => {
  await open('editor.html');
  await run(`press('+ Add'); type('Message name', 'Long'); type('Length (bytes)', 300); press('Function codes', byId('fields'))`);
  let view = await run('return view()');
  assert.equal(view.error, '');
  assert.equal(view.cells.length, 4 + 64);
  assert.doesNotMatch(await run(`return document.querySelector('main').innerText`), /ISO-TP|CAN FD/);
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
    for (let i = 0; i < 100 && !/Report/.test(document.body.innerText); i++) await new Promise(r => setTimeout(r, 50));`);
  const rows = await run(`return [...document.querySelectorAll('.decoded')].map(d => d.textContent).filter(t => t.startsWith('Report'))`);
  assert.equal(rows.length, 3);
  assert.equal(rows[0], 'Report · 6 of 20 bytes');
  assert.match(rows[2], /Length=16 · Temperature=21.5 degC · Humidity=45 · .*Status=Warning \[2\]$/);
  await run(`[...document.querySelectorAll('.inspectable')].find(d => d.textContent.includes('559')).click();
    for (let i = 0; i < 100 && !popup.document.querySelector('.cell'); i++) await new Promise(r => setTimeout(r, 50));`);
  assert.equal(await run(`return popup.document.getElementById('dbc-sample').value`),
    '00 01 00 10 00 D7 2D 00 00 00 00 00 00 00 00 00 00 00 00 02');
  await run('popup.close()');
  await send('Page.bringToFront');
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
