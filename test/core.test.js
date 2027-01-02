import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildServerInput, findConfigFiles, isMagpieHub, parseConfigText, redactSecretText, resolveOptions, summarizeTarget,
} from '../core.js';

test('Magpie stdio hubs match the original executable and subcommand without exposing the project', () => {
  const args = ['mcp', 'hub', 'codex~example-test'];
  for (const command of ['magpie', '/opt/magpie.app/Contents/MacOS/magpie', 'C:\\Program Files\\Magpie\\Magpie.exe']) {
    const entry = { command, args };
    assert.equal(isMagpieHub(entry), true);
    assert.equal(summarizeTarget(entry), 'magpie mcp hub …');
  }
  const local = { type: 'stdio', command: 'magpie', args: ['mcp', 'hub', 'agent', '--token', 'hidden'] };
  assert.equal(isMagpieHub(local), true);
  assert.equal(summarizeTarget(local), 'magpie mcp hub …');
  assert.equal(isMagpieHub({ command: 'not-magpie', args }), false);
  assert.equal(isMagpieHub({ command: 'magpie', args: ['mcp', 'hub'] }), false);
  const direct = { command: 'magpie', args: ['mcp', 'search'], serverName: 'magpie', enabled_tools: ['a__search'] };
  assert.equal(isMagpieHub(direct), false);
  assert.equal(summarizeTarget(direct), 'magpie mcp search');
});

test('Magpie HTTP hubs require an exact router path on the selected transport', () => {
  const url = 'https://user:dummy@router.invalid/mcp/magpie/hub/codex~example-test?key=hidden#private';
  for (const field of ['url', 'serverUrl', 'httpUrl']) {
    const entry = { [field]: url };
    assert.equal(isMagpieHub(entry), true);
    assert.equal(buildServerInput('alias', entry, process.cwd(), resolveOptions(), 'alias').url, url);
    assert.equal(summarizeTarget(entry), 'https://router.invalid/mcp/…');
  }
  assert.equal(isMagpieHub({ url: 'http://router.invalid/mcp/magpie/hub' }), true);
  for (const suffix of ['/mcp/magpie/hub-other', '/mcp/magpie/hub/x/y', '/mcp/run/magpie', '/?next=/mcp/magpie/hub']) {
    assert.equal(isMagpieHub({ url: 'https://router.invalid' + suffix }), false);
  }
  assert.equal(isMagpieHub({ url: 'file:///mcp/magpie/hub' }), false);
  assert.equal(isMagpieHub({ url: 'invalid' }), false);
});

test('Hub detection follows the same transport precedence as the connection', () => {
  const resolve = entry => buildServerInput('alias', entry, process.cwd(), resolveOptions(), 'alias');
  const local = { type: 'stdio', command: 'node', url: 'https://router.invalid/mcp/magpie/hub' };
  assert.equal(isMagpieHub(local), false);
  assert.equal(resolve(local).transport, 'stdio');
  const remote = { type: 'http', command: 'magpie', args: ['mcp', 'hub', 'agent'] };
  assert.equal(isMagpieHub(remote), false);
  assert.equal(resolve(remote), null);
  remote.serverUrl = 'https://router.invalid/mcp/run/other';
  assert.equal(isMagpieHub(remote), false);
  assert.equal(resolve(remote).transport, 'streamable-http');
});

test('Codex reads only the MCP table including quoted names, headers and sub-tables', () => {
  const url = 'http://localhost:4100/mcp/hidden-route?from=test#tab';
  const text = [
    '[other]', 'command = "not-an-mcp-server"',
    '[mcp_servers."team.one"]', `url = "${url}" # project router`,
    'tool_timeout_sec = 2.5', 'startup_timeout_sec = 7',
    '[mcp_servers."team.one".http_headers]', 'X-Project = "example"',
    '[mcp_servers.local]', 'command = "node.exe"', 'args = ["example.js"]', 'cwd = "sub"',
    '[mcp_servers.local.env]', 'MODE = "example"',
    '[mcp_servers.off]', 'enabled = false',
  ].join('\n');
  const rows = parseConfigText(text, 'config.toml');
  assert.deepEqual(rows.map(v => v.rawKey), ['team.one', 'local', 'off']);
  const [remote, local, off] = rows.map(({ rawKey, entry }) =>
    buildServerInput(rawKey, entry, process.cwd(), resolveOptions(), rawKey));
  assert.equal(remote.url, url);
  assert.deepEqual(remote.headers, { 'X-Project': 'example' });
  assert.equal(remote.toolCallTimeoutMs, 2500);
  assert.equal(remote.startupTimeoutMs, 7000);
  assert.equal(summarizeTarget(remote), 'http://localhost:4100/mcp/…');
  assert.doesNotMatch(redactSecretText('failed: ' + url), /hidden-route|from=test/);
  assert.deepEqual(local.env, { MODE: 'example' });
  assert.deepEqual(local.args, ['example.js']);
  assert.equal(local.cwd, path.resolve('sub'));
  assert.equal(off, null);
});

test('all JSON table forms keep disable-only entries for name precedence', () => {
  const servers = { first: { disabled: true }, second: { enabled: false }, ['__proto__']: { disabled: true } };
  for (const doc of [servers, { mcpServers: servers }, { servers }]) {
    assert.deepEqual(parseConfigText(JSON.stringify(doc)), [
      { rawKey: 'first', entry: servers.first },
      { rawKey: 'second', entry: servers.second },
      { rawKey: '__proto__', entry: servers.__proto__ },
    ]);
  }
});

test('bare JSON ignores unrelated settings and only accepts strict disable flags', () => {
  const active = { command: 'node', disabled: 'true', enabled: 0 };
  const rows = parseConfigText(JSON.stringify({
    settings: { theme: 'dark' }, metadata: null, items: [],
    on: { enabled: true }, notOff: { disabled: false },
    stringOn: { disabled: 'true' }, stringOff: { enabled: 'false' },
    numericOn: { disabled: 1 }, numericOff: { enabled: 0 }, missing: { enabled: null },
    active,
  }));
  assert.deepEqual(rows, [{ rawKey: 'active', entry: active }]);
  const resolve = entry => buildServerInput('active', entry, process.cwd(), resolveOptions(), 'active');
  assert.equal(resolve(active).transport, 'stdio');
  assert.equal(resolve({ ...active, disabled: true }), null);
  assert.equal(resolve({ ...active, enabled: false }), null);
});

test('configuration table errors cannot masquerade as deleting all servers', () => {
  for (const text of ['null', '[]', '{"mcpServers":[]}', '{"servers":false}']) {
    assert.throws(() => parseConfigText(text));
  }
  assert.throws(() => parseConfigText('mcp_servers = 5', 'config.toml'));
  assert.deepEqual(parseConfigText('{}'), []);
  assert.deepEqual(parseConfigText('[other]\nurl = "not-mcp"', 'config.toml'), []);
});

test('config discovery reports its Git-bounded roots and isolates inaccessible sources', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-project-core-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const child = path.join(root, 'sub');
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(root, '.agents'));
  fs.mkdirSync(child);
  const rels = ['.mcp.json', '.agents/mcp_config.json', 'other.json'];
  for (const rel of rels) fs.writeFileSync(path.join(root, rel), '{}');

  const stat = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async (file, ...args) => {
    if (file === path.join(child, '.mcp.json')) throw Object.assign(new Error(), { code: 'ELOOP', syscall: 'stat' });
    if (file === path.join(child, '.agents')) throw Object.assign(new Error(), { code: 'EACCES' });
    if (file === path.join(root, '.mcp.json') || file === path.join(root, '.agents')) {
      assert.fail('an inaccessible nearer source must stop the search for that path');
    }
    return stat(file, ...args);
  });
  const watches = [];
  const { files, dirs, roots } = await findConfigFiles(child, rels, true, (...entry) => watches.push(entry));
  assert.deepEqual(roots, [child, root]);
  assert.deepEqual(files, [
    { rel: rels[0], path: path.join(child, rels[0]), dir: child, unreadable: true },
    { rel: rels[1], path: path.join(child, rels[1]), dir: child, unreadable: true },
    { rel: rels[2], path: path.join(root, rels[2]), dir: root },
  ]);
  assert.deepEqual([...dirs.keys()], [child, root]);
  assert.deepEqual(watches, [...dirs]);
  assert.deepEqual((await findConfigFiles(child, [], false)).roots, [child]);
  assert.deepEqual((await findConfigFiles('', rels)).roots, []);
});

test('discovery still rejects failed boundaries, unavailable starting directories and programming errors', async (t) => {
  const start = import.meta.dirname;
  const stat = fs.promises.stat;
  const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
  const bug = new TypeError('unexpected');
  let blocked = path.join(start, '.git');
  t.mock.method(fs.promises, 'stat', async (file, ...args) => {
    if (file === blocked) throw denied;
    if (file === path.join(start, '.mcp.json')) throw bug;
    return stat(file, ...args);
  });
  await assert.rejects(findConfigFiles(start, []), denied);
  blocked = start;
  await assert.rejects(findConfigFiles(start, [], false), denied);
  blocked = null;
  await assert.rejects(findConfigFiles(start, ['.mcp.json'], false), bug);
  await assert.rejects(findConfigFiles(start, ['fixtures/counter.mjs'], false, dir => {
    if (dir !== start) throw denied;
  }), denied);
});
