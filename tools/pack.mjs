// Packs the MCP server for users: canhans-dbc.mcpb for Claude Desktop and an npm package for npx.
// Run: node tools/pack.mjs [folder] [editor URL] (default dist, the hosted editor). Needs npm and zip.
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = resolve(process.argv[2] ?? join(root, 'dist')), editor = process.argv[3];
const [, version] = (await readFile(join(root, 'mcp/server.mjs'), 'utf8')).match(/version = '([\d.]+)'/);
const name = 'canhans-dbc', description = 'Define CAN messages in DBC files with an AI and watch them live in the CANhans DBC editor';
const site = 'https://knorschgaertner.github.io/canhans-web/';
const json = (file, value) => writeFile(file, JSON.stringify(value, null, 2) + '\n');

const work = await mkdtemp(join(tmpdir(), 'canhans-pack-'));
try {
  await mkdir(out, { recursive: true });
  await cp(join(root, 'mcp'), join(work, 'mcp'), { recursive: true });
  await cp(join(root, 'dbc.js'), join(work, 'dbc.js'));
  await json(join(work, 'package.json'), { name, version, description, homepage: site, type: 'module',
    bin: { [name]: 'mcp/server.mjs' }, files: ['mcp', 'dbc.js'], engines: { node: '>=22' } });
  execFileSync('npm', ['pack', '--silent', '--pack-destination', out], { cwd: work });
  await json(join(work, 'manifest.json'), {
    manifest_version: '0.3', name, version, description, display_name: 'CANhans DBC editor', homepage: site, author: { name: 'CANhans' },
    server: { type: 'node', entry_point: 'mcp/server.mjs', mcp_config: { command: 'node', args: ['${__dirname}/mcp/server.mjs'],
      // Desktop apps start servers in an arbitrary folder.
      env: { DBC_FOLDER: '${HOME}', ...(editor && { EDITOR_URL: editor }) } } },
    compatibility: { platforms: ['darwin', 'win32', 'linux'], runtimes: { node: '>=22' } },
  });
  const extension = join(out, name + '.mcpb');
  await rm(extension, { force: true });
  execFileSync('zip', ['-q', '-r', '-X', extension, '.'], { cwd: work });
  // connect.html builds its instructions from this.
  await json(join(out, 'latest.json'), { version, package: `${name}-${version}.tgz`, extension: name + '.mcpb', ...(editor && { editor }) });
} finally { await rm(work, { recursive: true, force: true }); }
console.log(`Packed ${name} ${version} in ${out}`);
