#!/usr/bin/env node
// MCP server for the DBC editor. An AI client starts it and talks JSON-RPC over stdin and stdout.
// It listens on 127.0.0.1, where the editor shows and edits the same database live. The editor is the
// copy in this folder or, if this folder has none, the hosted page.
// Run: node mcp/server.mjs [file.dbc] (PORT sets the first port to try, NO_BROWSER=1 never opens a browser,
// EDITOR_URL=https://... uses the editor at another address, DBC_FOLDER is where relative file names start)
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isSegmented, maxSize, readDbcFile, validate, writeDbc } from '../dbc.js';
import { bytes, decode, defineMessage, describeMessage, findMessage, findPath, forgetExample, functionsSchema, key,
  layoutProperties, mergeFunctions, messageSchema, only, summarize, toLayout } from './definition.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const folder = resolve(process.env.DBC_FOLDER || '.');
const fail = message => { throw new Error(message); };

// Raise version with every release and protocol only if the exchange with the editor changes.
// editor.js has the matching numbers and asks for an update when this server is behind.
const version = '1.0.0', protocol = 1;
const hosted = 'https://knorschgaertner.github.io/canhans-web/editor.html';
const remote = process.env.EDITOR_URL || (existsSync(join(root, 'editor.html')) ? '' : hosted);

// The database both sides edit. The editor also stores drafts here that are not valid yet.
const instance = randomUUID();
let db = { messages: [], filename: '', dirty: false, selected: null };
let revision = 0, path = null, port = 0, url = null;
const tabs = new Map();

const stateEvent = focus => 'data: ' + JSON.stringify({ instance, version, protocol, revision, ...db, focus }) + '\n\n';
function publish(except, focus) {
  const event = stateEvent(focus);
  for (const [client, res] of tabs) if (client !== except) res.write(event);
}
function commit(next, focus) {
  db = { ...db, ...next };
  revision++;
  publish(null, focus);
}
// Applies a change to a copy, so a failed call leaves no trace.
function edit(change) {
  const messages = structuredClone(db.messages);
  const touched = change(messages);
  validate(messages);
  commit({ messages, dirty: true }, touched.length ? key(touched.at(-1)) : undefined);
  return touched;
}

const string = description => ({ type: 'string', description });
const pathSchema = description => ({ type: 'array', items: { type: ['string', 'integer'] }, description });
const messageRef = { type: ['string', 'integer'], description: 'Message name or CAN ID such as "0x123".' };
const discard = { type: 'boolean', description: 'Set to true only if the user agreed to lose unsaved changes.' };
function checkUnsaved(discarded) {
  if (db.dirty && !discarded) fail('The current database has unsaved changes. Save it with save_dbc, or ask the user whether to discard them and set discard_unsaved.');
}
const report = messages => messages.map(m => 'Defined ' + summarize(m) +
  (m.sample ? '\n  Sample decodes as: ' + decode(m, bytes(m.sample)) : '') +
  (isSegmented(m) && m.size <= 64 ? '\n  Split across CAN frames with ISO-TP' : '')).join('\n');

const tools = {
  open_editor: {
    description: 'Opens the DBC editor in the browser, connected to this server. The user sees every change live and can edit too. Call it once at the start unless an editor is already connected.',
    properties: {},
    run() {
      if (!url) fail('The editor could not be served. Tools still work on the database, use save_dbc to keep it.');
      if (tabs.size) return 'An editor is already connected: ' + url;
      if (process.env.NO_BROWSER) return 'Ask the user to open ' + url;
      const [command, ...args] = { darwin: ['open'], win32: ['rundll32', 'url.dll,FileProtocolHandler'] }[process.platform] ?? ['xdg-open'];
      const child = spawn(command, [...args, url], { stdio: 'ignore', detached: true });
      child.on('error', () => {});
      child.unref();
      return 'Opening ' + url + ' in the browser. If nothing appears, ask the user to open that address.';
    },
  },
  list_messages: {
    description: 'Lists all messages of the current database, the file, unsaved changes and what the user has selected in the editor.',
    readOnly: true,
    properties: {},
    run: () => [
      `File: ${path ?? (db.filename || 'none')}${db.dirty ? ' (unsaved changes)' : ''}`,
      `Editor: ${tabs.size ? 'connected' : 'not connected'}${url ? ', ' + url : ''}`,
      ...(tabs.size && db.selected ? ['Selected in the editor: ' + db.selected] : []),
      `Messages: ${db.messages.length}`, ...db.messages.map(m => '- ' + summarize(m)),
    ].join('\n'),
  },
  get_message: {
    description: 'Returns the complete definition of one message, in the format define_messages takes.',
    readOnly: true,
    properties: { message: messageRef },
    required: ['message'],
    run: ({ message }) => JSON.stringify(describeMessage(findMessage(db.messages, message)), null, 1),
  },
  define_messages: {
    description: `Creates messages or updates those with the same ID. Applied as a whole or not at all. Omitted message properties keep their value, but signals and functions are replaced as complete lists.
Fixed signals: {"messages":[{"id":"0x555","name":"Sensor","size":8,"signals":[{"name":"State","start_byte":0,"bits":8,"labels":{"0":"Off","1":"On"}},{"name":"Temperature","start_byte":1,"bits":16,"byte_order":"little","type":"signed","factor":0.1,"unit":"degC"}]}]}
Function codes: {"messages":[{"id":"0x557","name":"Device","size":8,"function_layout":{"code_bytes":2,"length_bytes":2,"functions":[{"code":"0x0001","name":"Pairing","fields":[{"name":"Status","labels":{"2":"Pending"}},{"name":"Voltage","type":"uint16","byte_order":"big","factor":0.1,"unit":"V"}]}]}}]}`,
    properties: { messages: { type: 'array', minItems: 1, items: messageSchema } },
    required: ['messages'],
    run({ messages }) {
      if (!Array.isArray(messages) || !messages.length) fail('messages: expected a nonempty list');
      return report(edit(all => [...new Set(messages.map(spec => defineMessage(all, spec)))]));
    },
  },
  define_functions: {
    description: 'Adds or updates single functions of a message with function codes and keeps all others. Omitted properties keep their value, fields are replaced as a complete list.',
    properties: {
      message: messageRef,
      path: pathSchema('Codes from the outside in to the function that contains these functions, e.g. ["0x01","0x10"]. Leave out for the outermost level.'),
      ...Object.fromEntries(Object.entries(layoutProperties).map(([k, v]) =>
        [k, { ...v, description: 'Only when path names a function that does not contain functions yet. Default: as in the enclosing level.' }])),
      functions: functionsSchema,
    },
    required: ['message', 'functions'],
    run({ message, path = [], functions, ...sizes }) {
      return report(edit(all => {
        const m = findMessage(all, message);
        if (!m.functions) fail(m.name + ' has fixed signals. Set function_layout with define_messages to use function codes');
        const chain = findPath(m, path), node = chain.at(-1);
        const layout = node ? node.nested : m;
        const where = [m.name, ...chain.map(f => f.name)].join(' › ');
        if (layout && Object.keys(sizes).length) fail(where + ' already contains functions. Change its header with define_messages');
        if (layout) mergeFunctions(layout, functions, where);
        else {
          if (node.fields.length) fail(where + ' has fields. Remove them first with "fields": []');
          node.nested = toLayout({ ...sizes, functions }, where, undefined, chain.at(-2)?.nested ?? m);
        }
        forgetExample(m);
        return [m];
      }));
    },
  },
  remove: {
    description: 'Removes a message, or with path only one function and everything inside it.',
    destructive: true,
    properties: { message: messageRef, path: pathSchema('Codes from the outside in to the function to remove.') },
    required: ['message'],
    run({ message, path = [] }) {
      let removed;
      edit(all => {
        const m = findMessage(all, message);
        removed = m.name;
        if (!path.length) {
          all.splice(all.indexOf(m), 1);
          return [];
        }
        const chain = findPath(m, path), fn = chain.at(-1), parent = chain.at(-2);
        const { functions } = parent?.nested ?? m;
        functions.splice(functions.indexOf(fn), 1);
        if (!functions.length) {
          if (!parent) fail(`${fn.name} is the only function of ${m.name}. Remove the message or define another function first`);
          delete parent.nested;
        }
        removed += ' › ' + chain.map(f => f.name).join(' › ');
        forgetExample(m);
        return [m];
      });
      return 'Removed ' + removed;
    },
  },
  decode: {
    description: 'Decodes real bytes with the current definition. Use it to check a definition against recorded frames.',
    readOnly: true,
    properties: { message: messageRef, data: string('Hex bytes, e.g. "00 01 00 02 02 01". For ISO-TP the joined data.') },
    required: ['message', 'data'],
    run({ message, data }) {
      validate(db.messages);
      return decode(findMessage(db.messages, message), bytes(data));
    },
  },
  open_dbc: {
    description: 'Loads a .dbc file and replaces the current database.',
    properties: { path: string('File path, absolute or relative to ' + folder), discard_unsaved: discard },
    required: ['path'],
    async run(args) {
      checkUnsaved(args.discard_unsaved);
      await load(args.path);
      return tools.list_messages.run();
    },
  },
  new_dbc: {
    description: 'Starts an empty database.',
    properties: { discard_unsaved: discard },
    run(args) {
      checkUnsaved(args.discard_unsaved);
      path = null;
      commit({ messages: [], filename: '', dirty: false, selected: null });
      return 'Started an empty database';
    },
  },
  save_dbc: {
    description: 'Writes the database to a .dbc file. Vendor attributes, environment variables and other records the editor does not support are not written, so do not overwrite a file from another tool without asking the user.',
    destructive: true,
    properties: { path: string('File path ending in .dbc, absolute or relative to ' + folder), overwrite: { type: 'boolean', description: 'Replace an existing file.' } },
    required: ['path'],
    async run(args) {
      const file = resolve(folder, args.path);
      if (extname(file).toLowerCase() !== '.dbc') fail('The file name has to end in .dbc');
      if (!db.messages.length) fail('The database has no messages');
      const saved = revision;
      try {
        await writeFile(file, writeDbc(db.messages), { flag: args.overwrite ? 'w' : 'wx' });
      } catch (e) {
        if (e.code === 'EEXIST') fail(file + ' already exists. Choose another name, or ask the user and set overwrite.');
        throw e;
      }
      path = file;
      // Edits made while writing stay unsaved.
      commit({ filename: basename(file), dirty: revision !== saved });
      return 'Saved ' + file;
    },
  },
};
async function load(file) {
  const full = resolve(folder, file);
  const messages = await readDbcFile(new Blob([await readFile(full)]));
  path = full;
  commit({ messages, filename: basename(full), dirty: false, selected: null });
}

const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.dbc': 'text/plain', '.asc': 'text/plain' };
async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks));
}
async function serve(req, res) {
  const own = 'http://127.0.0.1:' + port, { origin } = req.headers;
  const { pathname, searchParams } = new URL(req.url, own);
  // Only this page and the hosted editor may reach the database. The host check stops DNS rebinding.
  if ('http://' + req.headers.host !== own) return res.writeHead(403).end();
  if (origin && origin !== own) {
    if (![hosted, remote].some(page => page && new URL(page).origin === origin)) return res.writeHead(403).end();
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'origin');
    if (req.method === 'OPTIONS') {
      return res.writeHead(204, { 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type',
        'access-control-allow-private-network': 'true' }).end();
    }
  }
  if (pathname === '/mcp/info') {
    return res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      .end(JSON.stringify({ name: 'canhans-dbc', version, protocol, port, editors: tabs.size }));
  }
  if (pathname === '/mcp/events') {
    const client = searchParams.get('client');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
    res.write(stateEvent());
    tabs.set(client, res);
    res.on('close', () => { if (tabs.get(client) === res) tabs.delete(client); });
    return;
  }
  if (pathname === '/mcp/state' && req.method === 'POST' && req.headers['content-type'] === 'application/json') {
    const { client, base, state } = await readBody(req);
    if (base !== revision) return res.writeHead(409).end();
    if (state.filename !== db.filename) path = null;
    db = { messages: state.messages, filename: state.filename, dirty: state.dirty, selected: state.selected };
    revision++;
    publish(client);
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ revision }));
  }
  // Only the page itself, which lies directly in the root folder.
  const file = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (req.method !== 'GET' || !/^\w[\w.-]*$/.test(file) || !mime[extname(file)]) return res.writeHead(404).end();
  const body = await readFile(join(root, file));
  res.writeHead(200, { 'content-type': mime[extname(file)], 'cache-control': 'no-store' }).end(body);
}
// Every AI session runs its own server, so later ones move on to the next port.
async function listen() {
  const first = Number(process.env.PORT) || 8155;
  for (port = first; port < first + 20; port++) {
    const server = createServer((req, res) => serve(req, res).catch(e => {
      if (!res.headersSent) res.writeHead(e.code === 'ENOENT' ? 404 : 400);
      res.end();
    }));
    const started = await new Promise(done => {
      server.once('error', () => done(false));
      server.listen(port, '127.0.0.1', () => done(true));
    });
    if (started) {
      url = remote ? `${remote}#mcp=${port}` : `http://127.0.0.1:${port}/editor.html#mcp`;
      return;
    }
  }
  console.error('No free port for the editor');
}

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const instructions = `Defines CAN messages in a DBC database that the user sees live in the CANhans DBC editor.
Start with list_messages, and open_editor if no editor is connected. Read a message with get_message before you change it. The user may edit at the same time.
Define several messages in one define_messages call. IDs and codes are hexadecimal strings with 0x or decimal integers.
Do not guess byte order, scaling or units. Take them from the documentation or ask. If the user has recorded frames, check the result with decode.
Payloads up to ${maxSize} bytes are defined as joined data. Changes are only kept in a file after save_dbc or when the user saves.`;
const methods = {
  initialize: ({ protocolVersion } = {}) => ({
    protocolVersion: versions.includes(protocolVersion) ? protocolVersion : versions[0],
    capabilities: { tools: {} }, serverInfo: { name: 'canhans-dbc', version }, instructions,
  }),
  ping: () => ({}),
  'tools/list': () => ({
    tools: Object.entries(tools).map(([name, { description, properties, required = [], readOnly = false, destructive = false }]) => ({
      name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
      annotations: { readOnlyHint: readOnly, destructiveHint: destructive, openWorldHint: false },
    })),
  }),
  async 'tools/call'({ name, arguments: args = {} }) {
    const tool = Object.hasOwn(tools, name) && tools[name];
    if (!tool) throw Object.assign(new Error('Unknown tool: ' + name), { rpc: -32602 });
    try {
      only(args, tool.properties, name);
      for (const k of tool.required ?? []) if (args[k] === undefined) fail(`${name}: ${k} is missing`);
      return { content: [{ type: 'text', text: await tool.run(args) }] };
    } catch (e) {
      return { content: [{ type: 'text', text: e.message }], isError: true };
    }
  },
};
const reply = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
async function handle(line) {
  let request;
  try { request = JSON.parse(line); }
  catch { return reply({ id: null, error: { code: -32700, message: 'Parse error' } }); }
  const { id, method, params } = request ?? {};
  if (id === undefined || method === undefined) return;
  try {
    if (!Object.hasOwn(methods, method)) throw Object.assign(new Error('Unknown method: ' + method), { rpc: -32601 });
    reply({ id, result: await methods[method](params) });
  } catch (e) { reply({ id, error: { code: e.rpc ?? -32603, message: e.message } }); }
}

await listen();
if (process.argv[2]) await load(process.argv[2]).catch(e => console.error('Could not load DBC: ' + e.message));
console.error('DBC editor: ' + url);
// One request at a time, in order. The server ends with its client.
for await (const line of createInterface({ input: process.stdin })) if (line.trim()) await handle(line);
process.exit(0);
