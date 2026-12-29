// Talks to the MCP server like an AI client and checks the connected editor in headless Chromium.
// Run: node tools/mcp.test.mjs (set CHROME to use another browser binary)
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readDbc, writeDbc } from '../dbc.js';
import { defineMessage, describeMessage } from '../mcp/definition.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
let folder, client;

async function start(port = 8300, env = {}, file = join(root, 'mcp/server.mjs')) {
  const child = spawn(process.execPath, [file],
    { cwd: folder, env: { ...process.env, PORT: port, NO_BROWSER: '1', EDITOR_URL: '', ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map();
  let nextId = 0;
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    waiting.get(message.id)(message);
  });
  const request = (method, params) => new Promise(done => {
    waiting.set(++nextId, done);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: nextId, method, params }) + '\n');
  });
  const call = async (name, args) => {
    const { result } = await request('tools/call', { name, arguments: args });
    return { text: result.content[0].text, failed: !!result.isError };
  };
  const ok = async (name, args) => {
    const { text, failed } = await call(name, args);
    assert.equal(failed, false, text);
    return text;
  };
  const refused = async (name, args, pattern) => {
    const { text, failed } = await call(name, args);
    assert.equal(failed, true, text);
    assert.match(text, pattern);
  };
  const stop = () => child.exitCode !== null ? null : new Promise(done => { child.once('exit', done); child.stdin.end(); });
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const url = (await ok('list_messages')).match(/https?:\S+/)[0];
  return { request, call, ok, refused, stop, init, url };
}
before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'canhans-mcp-'));
  client = await start();
});
after(async () => {
  await client?.stop();
  await rm(folder, { recursive: true, force: true, maxRetries: 5 });
});

test('definitions survive reading and defining them again', async () => {
  for (const file of ['demo.dbc', 'tools/legacy.dbc']) {
    const messages = readDbc(await readFile(join(root, file), 'utf8'));
    const copy = structuredClone(messages);
    for (const m of messages) defineMessage(copy, JSON.parse(JSON.stringify(describeMessage(m))));
    assert.equal(writeDbc(copy), writeDbc(messages));
  }
});

test('speaks the protocol', async () => {
  assert.equal(client.init.result.protocolVersion, '2025-06-18');
  const { result: { tools } } = await client.request('tools/list');
  assert.ok(tools.some(t => t.name === 'define_messages' && t.inputSchema.type === 'object'));
  assert.equal((await client.request('nope')).error.code, -32601);
  assert.equal((await client.request('tools/call', { name: 'constructor' })).error.code, -32602);
});

test('defines, extends, decodes and saves messages', async () => {
  const speed = { name: 'Speed', start_byte: 0, bits: 16, byte_order: 'big', factor: 0.1, unit: 'km/h' };
  assert.match(await client.ok('define_messages', { messages: [
    { id: '0x321', name: 'Drive', size: 3, sample: '01 F4 01', signals: [speed, { name: 'Gear', start_byte: 2, bits: 4, byte_order: 'big', labels: { 1: 'First' } }] },
    { id: '0x322', name: 'Device', size: 16, function_layout: { functions: [
      { code: '0x10', name: 'Power', fields: [{ name: 'Mode' }, { name: 'Voltage', type: 'uint16', byte_order: 'little' }] }] } },
  ] }), /Speed=50 km\/h · Gear=First/);

  await client.ok('define_functions', { message: 'Device', functions: [{ code: 2, name: 'Report' }] });
  await client.ok('define_functions', { message: '0x322', path: [2], code_bytes: 1, length_bytes: 1,
    functions: [{ code: 1, name: 'Climate', fields: [{ name: 'Temperature', type: 'int8' }] }] });
  assert.match(await client.ok('decode', { message: 'Device', data: '00 02 00 03 01 01 FE' }), /Report.*Climate.*Temperature=-2/);
  assert.match(await client.ok('decode', { message: 'Device', data: '00 10 00 03 01 02 01' }), /Mode=1 · Voltage=258/);

  // Nothing of a refused call may stay behind.
  const state = await client.ok('list_messages');
  await client.refused('define_messages', { messages: [{ id: 1, name: 'Fine' }, { id: '0x321', signals: [speed, { ...speed, name: 'Twice' }] }] }, /Overlap/);
  await client.refused('define_messages', { messages: [{ id: '0x321', signals: [{ name: 'A', start_byte: 0, bits: 16 }] }] }, /byte_order/);
  await client.refused('define_messages', { messages: [{ id: '0x321', signals: [{ name: 'A', startBit: 0, bits: 8 }] }] }, /startBit/);
  await client.refused('define_messages', { messages: [{ id: '321' }] }, /0x1A/);
  await client.refused('define_functions', { message: 'Device', path: ['0x10'], functions: [{ code: 1, name: 'X' }] }, /has fields/);
  assert.equal(await client.ok('list_messages'), state);

  await client.ok('remove', { message: 'Device', path: [2, 1] });
  assert.equal(JSON.parse(await client.ok('get_message', { message: 'Device' })).function_layout.functions[1].nested, undefined);
  await client.ok('define_messages', { messages: [{ id: '0x321', new_id: '0x18FF0001', comment: 'Moved' }] });

  await client.refused('new_dbc', {}, /unsaved/);
  await client.ok('save_dbc', { path: 'out.dbc' });
  await client.refused('save_dbc', { path: 'out.dbc' }, /already exists/);
  await client.refused('save_dbc', { path: 'out.txt' }, /\.dbc/);
  const [drive] = readDbc(await readFile(join(folder, 'out.dbc'), 'utf8'));
  assert.deepEqual([drive.id, drive.ext, drive.comment, drive.signals[0].start], [0x18FF0001, true, 'Moved', 7]);
  await client.ok('new_dbc');
  assert.match(await client.ok('open_dbc', { path: 'out.dbc' }), /Messages: 2/);
});

test('serves only the page and only to itself', async () => {
  const base = new URL('/', client.url);
  assert.equal((await fetch(new URL('editor.html', base))).status, 200);
  for (const path of ['.mcp.json', 'mcp/server.mjs', '%2e%2e/x.js', '.git/config']) assert.equal((await fetch(new URL(path, base))).status, 404);
  assert.equal((await fetch(new URL('mcp/state', base), { method: 'POST', body: '{}',
    headers: { origin: 'https://example.com', 'content-type': 'application/json' } })).status, 403);
  assert.equal((await fetch(new URL('editor.html', base).href.replace('127.0.0.1', 'localhost')).catch(() => ({ status: 403 }))).status, 403);
});

async function browser(t, profile) {
  const chrome = spawn(process.env.CHROME || 'chromium', ['--headless=new', '--remote-debugging-port=0',
    '--window-size=1280,1100', '--user-data-dir=' + join(folder, profile), 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => new Promise(done => { chrome.once('exit', done); chrome.kill(); }));
  const port = await new Promise((done, reject) => {
    chrome.on('error', reject);
    let log = '';
    chrome.stderr.on('data', d => { const match = (log += d).match(/ws:\/\/[^:]+:(\d+)/); if (match) done(match[1]); });
  });
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const socket = new WebSocket(targets.find(x => x.type === 'page').webSocketDebuggerUrl);
  await new Promise(done => { socket.onopen = done; });
  const waiting = new Map(), problems = [], listeners = new Map();
  let nextId = 0;
  socket.onmessage = e => {
    const message = JSON.parse(e.data);
    if (message.method === 'Runtime.exceptionThrown') problems.push(message.params.exceptionDetails.exception?.description);
    listeners.get(message.method)?.(message.params);
    waiting.get(message.id)?.(message);
  };
  const send = (method, params = {}) => new Promise(done => {
    waiting.set(++nextId, done);
    socket.send(JSON.stringify({ id: nextId, method, params }));
  });
  const run = async code => {
    const { result } = await send('Runtime.evaluate', { expression: `(() => { ${code} })()`, returnByValue: true });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  const until = async (check, what) => {
    for (let i = 0; i < 100; i++) {
      if (await check()) return;
      await new Promise(done => setTimeout(done, 50));
    }
    assert.fail(what + '\n' + await run('return document.body.innerText'));
  };
  const shows = text => until(() => run(`return document.body?.innerText.includes(${JSON.stringify(text)})`), 'Editor does not show ' + text);
  const type = (label, value) => run(`const l = [...document.querySelectorAll('#dbc-fields label')].find(l => l.firstChild.textContent === ${JSON.stringify(label)});
    const i = l.querySelector('input'); i.focus(); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new Event('input', { bubbles: true }))`);
  await send('Runtime.enable');
  await send('Page.enable');
  return { send, run, until, shows, type, problems, listeners };
}

test('the editor and the AI edit the same database', async t => {
  await client.ok('new_dbc', { discard_unsaved: true });
  const { send, run, until, shows, type, problems } = await browser(t, 'local');
  await send('Page.navigate', { url: client.url });
  await shows('Connected to AI');
  // The empty message on screen is not part of the database before somebody edits it.
  assert.match(await client.ok('list_messages'), /Editor: connected[^]*Messages: 0/);

  await client.ok('define_messages', { messages: [{ id: '0x100', name: 'First', signals: [{ name: 'A', start_byte: 0, bits: 8 }] }, { id: '0x200', name: 'Second', size: 16, function_layout: { functions: [
    { code: 1, name: 'Alpha', fields: [{ name: 'Value' }] }, { code: 2, name: 'Beta', fields: [{ name: 'Other' }] }] } }] });
  await shows('Beta');
  assert.equal(await run(`return document.querySelector('#dbc-count').textContent`), '2');

  // The user renames a function and keeps the focus while the AI changes another message.
  await run(`document.querySelector('.tree [title=Beta]').click(); document.querySelector('.cell.is-code').click()`);
  await type('Function name', 'Renamed');
  await until(async () => (await client.ok('list_messages')).includes('Renamed'), 'Edit did not arrive');
  assert.match(await client.ok('list_messages'), /Selected in the editor: Second/);
  await client.ok('define_messages', { messages: [{ id: '0x100', name: 'Changed' }] });
  await shows('Changed');
  assert.deepEqual(await run(`return [document.activeElement.value, document.querySelector('.tree [aria-pressed=true]').title]`), ['Renamed', 'Renamed']);
  // The open function stays open when the AI extends its message.
  await client.ok('define_functions', { message: 'Second', functions: [{ code: 3, name: 'Gamma' }] });
  await shows('Gamma');
  assert.equal(await run(`return document.querySelector('.tree [aria-pressed=true]').title`), 'Renamed');

  // Unfinished input is refused with its reason and does not get lost.
  await type('Function name', '');
  await until(async () => (await client.call('define_messages', { messages: [{ id: 5 }] })).text.includes('Name each function'), 'Draft was not checked');
  await type('Function name', 'Final');
  await until(async () => (await client.ok('list_messages')).includes('Final'), 'Edit did not arrive');

  // A restarted server takes over what is open in the editor.
  const { url } = client;
  await client.stop();
  await shows('AI not reachable');
  client = await start();
  assert.equal(client.url, url);
  await until(async () => (await client.ok('list_messages')).includes('Final'), 'Database was not handed over');
  if (process.env.SHOTS) {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(process.env.SHOTS, Buffer.from((await send('Page.captureScreenshot')).result.data, 'base64'));
  }
  assert.deepEqual(problems, []);
});

test('the hosted editor connects to the server and checks versions', async t => {
  const hosted = 'https://knorschgaertner.github.io/canhans-web/editor.html';
  const ai = await start(8330, { EDITOR_URL: hosted });
  t.after(ai.stop);
  assert.equal(ai.url, hosted + '#mcp=8330');
  const server = await fetch('http://127.0.0.1:8330/mcp/info', { headers: { origin: 'https://knorschgaertner.github.io' } });
  assert.equal(server.headers.get('access-control-allow-origin'), 'https://knorschgaertner.github.io');
  const info = await server.json();
  assert.equal(info.version, ai.init.result.serverInfo.version);

  const { send, run, until, shows, type, problems, listeners } = await browser(t, 'hosted');
  // Answers for the real address from this folder. The page can claim to know other releases.
  let patch = s => s;
  const mime = { html: 'text/html', js: 'text/javascript', css: 'text/css' };
  listeners.set('Fetch.requestPaused', async ({ requestId, request }) => {
    const name = new URL(request.url).pathname.split('/').at(-1);
    let body = await readFile(join(root, name), 'utf8').catch(() => '');
    if (name === 'editor.js') {
      assert.match(body, new RegExp(`latest: '${info.version}', protocol: ${info.protocol},`));
      // Only this test's own server, never an AI session that runs on this computer.
      body = patch(body.replace('local(8155 + i)', 'local(8330 + i)'));
    }
    send('Fetch.fulfillRequest', { requestId, responseCode: 200, body: Buffer.from(body).toString('base64'),
      responseHeaders: [{ name: 'content-type', value: mime[name.split('.').at(-1)] ?? 'text/plain' }] });
  });
  await send('Fetch.enable', { patterns: [{ urlPattern: 'https://knorschgaertner.github.io/*' }] });
  // What a user allows when the browser asks. Older versions use one permission for all local addresses.
  const allow = name => send('Browser.grantPermissions', { origin: 'https://knorschgaertner.github.io', permissions: [name] });
  if ((await allow('loopbackNetwork')).error) await allow('localNetworkAccess');
  let visit = 0;
  const go = async hash => {
    // The query makes it a new page load instead of a jump within the page.
    await send('Page.navigate', { url: hosted + '?' + ++visit + hash });
    await until(() => run(`return location.search === '?${visit}' && document.readyState === 'complete' && !!document.querySelector('#dbc-fields .card')`).catch(() => false), 'Page did not load');
    await run('window.confirm = () => window.answer ?? true');
  };
  const press = () => run(`document.querySelector('#dbc-connect').click()`);

  // Work that is already open goes to an unused server.
  await go('');
  await run(`document.querySelector('.cell.is-code').click()`);
  await type('Function name', 'Mine');
  await press();
  await shows('Connected to AI');
  await until(async () => (await ai.ok('list_messages')).includes('Mine'), 'Database was not handed over');
  await ai.ok('define_messages', { messages: [{ id: '0x101', name: 'Hosted' }] });
  await shows('Hosted');
  assert.equal(await run('return location.hash'), '#mcp=8330');
  await press();
  await shows('Connect to AI');
  await until(async () => (await ai.ok('list_messages')).includes('not connected'), 'Still connected');

  // Other work is only replaced after asking.
  await go('');
  await run(`document.querySelector('.cell.is-code').click()`);
  await type('Function name', 'Other');
  await run('window.answer = false');
  await press();
  await until(() => run(`return document.querySelector('#dbc-connect').textContent === 'Connect to AI' && !document.querySelector('#dbc-link').textContent`), 'Did not decline');
  assert.equal(await run(`return document.body.innerText.includes('Other') && !document.body.innerText.includes('Hosted')`), true);

  const release = (latest, protocol, oldest) => {
    patch = s => s.replace(/const bridge = .*/, `const bridge = { latest: '${latest}', protocol: ${protocol}, oldest: ${oldest} };`);
  };
  release('1.10.0', 2, 1);
  await go('#mcp=8330');
  await shows('New version 1.10.0 · Update');
  await shows('Hosted');
  await send('Page.navigate', { url: 'about:blank' });
  await until(async () => (await ai.ok('list_messages')).includes('not connected'), 'A page that was left still counts');
  await run('history.back()');
  await shows('New version 1.10.0 · Update');
  await until(async () => (await ai.ok('list_messages')).includes('Editor: connected'), 'Did not connect again');
  release('2.0.0', 2, 2);
  await go('#mcp=8330');
  await shows('Update the MCP server to connect · Update');
  release('0.9.0', 0, 0);
  await go('#mcp=8330');
  await shows('This page is older than the MCP server');
  await until(async () => /not connected[^]*Hosted/.test(await ai.ok('list_messages')), 'Outdated page stayed connected');

  // Without a server the page still works.
  patch = s => s;
  await go('#mcp=8399');
  await shows('AI not reachable');
  assert.deepEqual(problems, []);
});

test('the guide offers packages that start', async t => {
  const dist = join(folder, 'dist'), site = 'https://knorschgaertner.github.io/canhans-web/';
  execFileSync(process.execPath, [join(root, 'tools/pack.mjs'), dist]);
  const latest = JSON.parse(await readFile(join(dist, 'latest.json'), 'utf8'));
  execFileSync('unzip', ['-q', join(dist, latest.extension), '-d', join(folder, 'extension')]);
  execFileSync('tar', ['xzf', join(dist, latest.package), '-C', folder]);
  const manifest = JSON.parse(await readFile(join(folder, 'extension/manifest.json'), 'utf8'));
  assert.equal(manifest.version, client.init.result.serverInfo.version);
  for (const [i, file] of [join('extension', manifest.server.entry_point), 'package/mcp/server.mjs'].entries()) {
    const server = await start(8360 + i * 10, {}, join(folder, file));
    // Without the editor beside it, the server opens the hosted one.
    assert.match(server.url, /^https:\/\/knorschgaertner\.github\.io\/canhans-web\/editor\.html#mcp=83\d\d$/);
    await server.stop();
  }

  const { send, run, until, problems, listeners } = await browser(t, 'guide');
  listeners.set('Fetch.requestPaused', async ({ requestId, request }) => {
    const path = new URL(request.url).pathname.replace('/canhans-web/', '');
    const body = await readFile(join(path.startsWith('dist/') ? folder : root, path));
    send('Fetch.fulfillRequest', { requestId, responseCode: 200, body: body.toString('base64'),
      responseHeaders: [{ name: 'content-type', value: { html: 'text/html', css: 'text/css' }[path.split('.').at(-1)] ?? 'text/plain' }] });
  });
  await send('Fetch.enable', { patterns: [{ urlPattern: site + '*' }] });
  await send('Page.navigate', { url: site + 'connect.html' });
  await until(() => run(`return !!document.querySelector('#claude')?.textContent`), 'No instructions');
  const url = site + 'dist/' + latest.package;
  assert.deepEqual(await run(`return [document.querySelector('#extension').href, document.querySelector('#claude').textContent, document.querySelector('#codex').textContent]`),
    [site + 'dist/canhans-dbc.mcpb', 'claude mcp add --scope user canhans-dbc -- npx -y ' + url, 'codex mcp add canhans-dbc -- npx -y ' + url]);
  await run(`[...document.querySelectorAll('#tabs button')].find(b => b.textContent === 'Claude Code').click()`);
  assert.deepEqual(await run(`return [...document.querySelectorAll('[data-app]')].filter(a => a.offsetParent).map(a => a.dataset.app)`), ['Claude Code']);
  if (process.env.SHOTS) {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(process.env.SHOTS + '.guide.png', Buffer.from((await send('Page.captureScreenshot')).result.data, 'base64'));
  }
  assert.deepEqual(problems, []);
});
