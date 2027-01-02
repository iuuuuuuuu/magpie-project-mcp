import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { httpRouter, mount, project, statusClient, until, writeServers } from './support.mjs';

const publicName = 'mcp__hub__repo__list';
const rawNames = { hub: 'repo__list', hub__repo: 'list' };

for (const [owner, waiting] of [['hub', 'hub__repo'], ['hub__repo', 'hub']]) {
  test(`eager: ${owner} keeps its public name until removal, then ${waiting} takes over`, async t => {
    const dir = project(t);
    const first = await httpRouter(t, { names: [rawNames[owner]] });
    const second = await httpRouter(t, { names: [rawNames[waiting]] });
    const original = { [owner]: { url: first.url } };
    const later = { [waiting]: { url: second.url } };
    writeServers(dir, original);
    const app = mount(t, [dir], { defaultToolLoading: 'eager', rescanIntervalMs: 60000 });
    const session = async (query = '') => (await app.status('?sessionId=0' + query)).sessions[0];
    const { ctx, definitions } = app.agents[0];
    await app.wait('connected');
    const incumbent = definitions.get(publicName);
    assert.ok(incumbent);
    const register = t.mock.method(ctx.get('tools'), 'register');
    const attempts = () => register.mock.calls.filter(({ arguments: [tool] }) => tool.name === publicName).length;

    // The newcomer goes first in the file, not first in the live registry.
    writeServers(dir, { ...later, ...original });
    const joined = await until(async () => {
      const current = await session();
      return current.summary.connectedServers === 2 && current;
    }, 'both HTTP servers connected');
    const initialAttempts = attempts(), initialWarnings = app.warnings.length;
    const snapshots = [joined];
    for (let i = 0; i < 2; i++) {
      assert.equal(definitions.get(publicName), incumbent);
      snapshots.push(await session('&retryFailed=1'));
    }
    const afterRefresh = attempts(), warningsAdded = app.warnings.length - initialWarnings;
    const brief = await session('&summary=1');
    assert.equal(definitions.get(publicName), incumbent);
    assert.equal((await definitions.get(publicName).execute({}, {})).content[0].text, rawNames[owner]);
    assert.deepEqual(first.calls, [rawNames[owner]]);
    assert.deepEqual(second.calls, []);

    // Only the file watcher may trigger the handoff, not another manual refresh.
    writeServers(dir, later);
    const recovered = await until(async () => {
      const current = await session();
      const [server] = current.servers;
      return current.servers.length === 1 && server.serverName === waiting && server.tools[0]?.loaded && current;
    }, `automatic registration for ${waiting}`);
    assert.equal(recovered.servers[0].status, 'connected');
    assert.deepEqual(recovered.servers[0].nameConflicts ?? [], []);
    assert.equal(recovered.summary.nameConflicts ?? 0, 0);
    assert.equal((await session('&summary=1')).summary.nameConflicts ?? 0, 0);
    assert.equal(attempts() - afterRefresh, 1);
    assert.deepEqual([...definitions.keys()], [publicName]);
    assert.notEqual(definitions.get(publicName), incumbent);
    assert.equal((await definitions.get(publicName).execute({}, {})).content[0].text, rawNames[waiting]);
    assert.deepEqual(first.calls, [rawNames[owner]]);
    assert.deepEqual(second.calls, [rawNames[waiting]]);

    for (const { servers, summary } of snapshots) {
      assert.equal(summary.connectedServers, 2);
      assert.equal(summary.loadedTools, 1);
      for (const server of servers) {
        assert.equal(server.status, 'connected');
        assert.equal(server.tools[0].fullName, publicName);
        assert.equal(server.tools[0].loaded, server.serverName === owner);
      }
      assert.deepEqual(servers.find(s => s.serverName === owner).nameConflicts ?? [], []);
      assert.deepEqual({
        conflicts: servers.find(s => s.serverName === waiting).nameConflicts,
        count: summary.nameConflicts, brief: brief.summary.nameConflicts,
        retries: afterRefresh - initialAttempts, warningsAdded,
      }, { conflicts: [publicName], count: 1, brief: 1, retries: 0, warningsAdded: 0 });
    }
  });
}

test('on-demand: conflicting selections stay session-local and a rejected choice needs a new request', async t => {
  const dir = project(t);
  const hub = await httpRouter(t, { names: [rawNames.hub] });
  const repo = await httpRouter(t, { names: [rawNames.hub__repo, 'extra'] });
  const remaining = { hub__repo: { url: repo.url } };
  writeServers(dir, { hub: { url: hub.url }, ...remaining });
  const app = mount(t, [dir, dir], { rescanIntervalMs: 60000 });
  const [a, b] = app.agents.map(agent => agent.definitions);
  const load = (tools, server) => tools.get(`mcp__${server}__load_tools`).execute({ tools: [rawNames[server]] }, {});
  const call = async tools => (await tools.get(publicName).execute({}, {})).content[0].text;
  await app.wait('connected');
  await load(a, 'hub');
  await load(b, 'hub__repo');
  const [attempt] = await Promise.allSettled([load(a, 'hub__repo')]);
  assert.equal(attempt.status, 'rejected');
  await assert.rejects(a.get('mcp__hub__repo__load_tools').execute({ tools: ['extra', 'list'] }, {}), /conflict/i);
  assert.equal(a.has('mcp__hub__repo__extra'), false, 'a known conflict rejects the whole selection');
  const [conflicted, other] = (await app.status()).sessions;
  const client = statusClient(app);
  assert.deepEqual((await client.read()).sessions, [conflicted, other]);
  assert.deepEqual(client.requests, [[{ compact: '1' }, 2]]);
  assert.deepEqual([await call(a), await call(b)], ['repo__list', 'list']);
  assert.deepEqual([hub.calls, repo.calls], [['repo__list'], ['list']]);

  writeServers(dir, remaining);
  const [first, second] = await until(async () => {
    const { sessions } = await app.status();
    return sessions.every(s => s.servers.length === 1 && s.servers[0].serverName === 'hub__repo') && sessions;
  }, 'both sessions to release hub');
  assert.deepEqual(first.servers[0].nameConflicts ?? [], []);
  assert.equal(first.summary.nameConflicts ?? 0, 0);
  assert.deepEqual([first.summary.loadedTools, second.summary.loadedTools], [0, 1]);
  assert.equal(a.has(publicName), false);
  assert.equal(await call(b), 'list');
  await load(a, 'hub__repo');
  assert.equal(await call(a), 'list');
  assert.deepEqual([hub.calls, repo.calls], [['repo__list'], ['list', 'list', 'list']]);

  assert.match(attempt.reason.message, /conflict/i);
  assert.deepEqual(conflicted.servers.find(s => s.serverName === 'hub__repo').nameConflicts, [publicName]);
  assert.equal(conflicted.summary.nameConflicts, 1);
  assert.equal(other.summary.nameConflicts ?? 0, 0);
  for (const server of other.servers) assert.deepEqual(server.nameConflicts ?? [], []);
});

for (const [owner, waiting] of [['hub', 'hub__repo'], ['hub__repo', 'hub']]) {
  test(`public name release: ${owner} keeps the loader name until ${waiting} takes over`, async t => {
    const dir = project(t), loader = 'mcp__hub__repo__load_tools';
    const hub = await httpRouter(t, { names: ['repo__load_tools'] });
    const repo = await httpRouter(t, { names: ['list'] });
    const entries = { hub: { url: hub.url }, hub__repo: { url: repo.url } };
    writeServers(dir, { [owner]: entries[owner] });
    const app = mount(t, [dir], { eagerServers: ['hub'], rescanIntervalMs: 60000 });
    const tools = app.agents[0].definitions;
    const connected = count => until(async () => {
      const [session] = (await app.status()).sessions;
      return session.summary.connectedServers === count && session;
    }, `${count} connected servers`);
    async function invoke(server) {
      if (server === 'hub__repo') await tools.get(loader).execute({ tools: ['list'] }, {});
      const tool = tools.get(server === 'hub' ? loader : publicName);
      assert.equal((await tool.execute({}, {})).content[0].text, server === 'hub' ? 'repo__load_tools' : 'list');
    }
    await connected(1);
    const incumbent = tools.get(loader);
    writeServers(dir, entries);
    const both = await connected(2);
    assert.equal(tools.get(loader), incumbent);
    assert.equal(both.summary.totalTools, 2);
    assert.equal(both.summary.loadedTools, owner === 'hub' ? 1 : 0);
    await invoke(owner);

    writeServers(dir, { [waiting]: entries[waiting] });
    const remaining = await connected(1);
    assert.notEqual(tools.get(loader), incumbent);
    assert.equal(remaining.summary.loadedTools, waiting === 'hub' ? 1 : 0);
    assert.equal(remaining.summary.nameConflicts ?? 0, 0);
    await invoke(waiting);
    assert.equal((await app.server()).loadedToolCount, 1);
    assert.deepEqual([hub.calls, repo.calls], [['repo__load_tools'], ['list']]);
    assert.deepEqual(both.servers.find(s => s.serverName === waiting).nameConflicts, [loader]);
    assert.equal(both.summary.nameConflicts, 1);
  });
}

test('public name release: a schema change keeps priority, withdrawal hands off without rescanning', async t => {
  const dir = project(t), nested = path.join(dir, 'nested');
  let type = 'string';
  const hub = await httpRouter(t, { list: () => ({ result: { tools: type ? [
    { name: rawNames.hub, inputSchema: { type: 'object', properties: { value: { type } } } },
  ] : [] } }) });
  const names = [];
  const repo = await httpRouter(t, { names });
  // Only the nested session can see the waiting pool. Refreshing the parent cannot re-list it.
  fs.mkdirSync(path.join(nested, '.agents'), { recursive: true });
  writeServers(dir, { hub: { url: hub.url } });
  fs.writeFileSync(path.join(nested, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { hub__repo: { url: repo.url } } }));
  const app = mount(t, [dir, nested], { defaultToolLoading: 'eager', rescanIntervalMs: 60000 });
  const tools = app.agents[1].definitions;
  const child = async (query = '') => (await app.status('?sessionId=1' + query)).sessions[0];
  await until(async () => (await child()).summary.connectedServers === 2, 'shared and nested pools');
  names.push(rawNames.hub__repo);
  const both = await child('&retryFailed=1');
  assert.equal(both.servers.find(s => s.serverName === 'hub__repo').tools[0].loaded, false);
  assert.equal(tools.get(publicName).parameters.properties.value.type, 'string');

  type = 'integer';
  await app.status('?sessionId=0&retryFailed=1');
  assert.equal(tools.get(publicName).parameters.properties.value.type, 'integer');
  assert.equal((await tools.get(publicName).execute({ value: 42 }, {})).content[0].text, rawNames.hub);
  assert.deepEqual([hub.calls, repo.calls], [[rawNames.hub], []]);

  type = null;
  await app.status('?sessionId=0&retryFailed=1');
  const next = await child();
  assert.deepEqual([hub.lists, repo.lists], [4, 2]);
  assert.equal(next.servers.find(s => s.serverName === 'hub').toolCount, 0);
  assert.equal(next.servers.find(s => s.serverName === 'hub__repo').loadedToolCount, 1);
  assert.equal(next.summary.nameConflicts ?? 0, 0);
  assert.equal((await tools.get(publicName).execute({}, {})).content[0].text, rawNames.hub__repo);
  assert.deepEqual([hub.calls, repo.calls], [[rawNames.hub], [rawNames.hub__repo]]);

  // A waiting tool can itself disappear before the current owner leaves.
  const incumbent = tools.get(publicName);
  type = 'boolean';
  await app.status('?sessionId=0&retryFailed=1');
  assert.equal((await child()).summary.nameConflicts, 1);
  type = null;
  await app.status('?sessionId=0&retryFailed=1');
  assert.equal((await child()).summary.nameConflicts ?? 0, 0);
  assert.equal(tools.get(publicName), incumbent);
  assert.deepEqual([hub.lists, repo.lists], [6, 2]);
});

test('recovery from a registry failure cannot leave a loaded tool marked as conflicting', async t => {
  const dir = project(t);
  const hub = await httpRouter(t, { names: [rawNames.hub] });
  const repo = await httpRouter(t, { names: [rawNames.hub__repo, 'extra'] });
  const original = { hub: { url: hub.url } };
  const waiting = { hub__repo: { url: repo.url } };
  writeServers(dir, original);
  const app = mount(t, [dir], { defaultToolLoading: 'eager', watchDebounceMs: 60000, rescanIntervalMs: 60000 });
  await app.wait('connected');
  const registry = app.agents[0].ctx.get('tools');
  const register = registry.register.bind(registry);
  let extraAttempts = 0;
  t.mock.method(registry, 'register', definition => {
    if (definition.name === 'mcp__hub__repo__extra' && ++extraAttempts === 1) throw new Error('registry busy');
    return register(definition);
  });
  writeServers(dir, { ...original, ...waiting });
  await app.status('?retryFailed=1');
  await until(async () => (await app.status()).sessions[0].summary.nameConflicts === 1, 'name blocked');
  assert.equal(extraAttempts, 1);
  writeServers(dir, waiting);
  const [session] = (await app.status('?retryFailed=1')).sessions;
  assert.equal(extraAttempts, 2);
  assert.equal(session.summary.loadedTools, 2);
  assert.equal(session.summary.nameConflicts ?? 0, 0);
  assert.deepEqual(session.servers[0].nameConflicts ?? [], []);
  assert.equal((await app.status('?summary=1')).sessions[0].summary.nameConflicts ?? 0, 0);
  await app.agents[0].definitions.get(publicName).execute({}, {});
  assert.deepEqual([hub.calls, repo.calls], [[], [rawNames.hub__repo]]);
});

test('eager load_tools can withdraw its conflict and take over as a business tool', async t => {
  const dir = project(t);
  const name = 'mcp__hub__repo__load_tools';
  const offered = ['repo__load_tools'], waiting = ['extra'];
  const hub = await httpRouter(t, { names: offered });
  const repo = await httpRouter(t, { names: waiting });
  writeServers(dir, { hub: { url: hub.url }, hub__repo: { url: repo.url } });
  const app = mount(t, [dir], { defaultToolLoading: 'eager', rescanIntervalMs: 60000 });
  await until(async () => (await app.status()).connections.connected === 2, 'both eager servers');
  const tools = app.agents[0].definitions, original = tools.get(name);
  const refresh = async () => (await app.status('?retryFailed=1')).sessions[0];
  waiting.push('load_tools');
  const clash = await refresh();
  assert.deepEqual(clash.servers.find(s => s.serverName === 'hub__repo').nameConflicts, [name]);
  assert.equal(clash.summary.loadedTools, 2);
  assert.equal(tools.get(name), original);
  waiting.pop();
  assert.equal((await refresh()).summary.nameConflicts ?? 0, 0);
  assert.equal(tools.get(name), original);
  waiting.push('load_tools');
  assert.equal((await refresh()).summary.nameConflicts, 1);
  offered.pop();
  const handoff = await refresh();
  assert.equal(handoff.summary.nameConflicts ?? 0, 0);
  assert.equal(handoff.summary.loadedTools, 2);
  assert.notEqual(tools.get(name), original);
  await assert.rejects(original.execute({}, {}), /request not sent/);
  assert.equal((await tools.get(name).execute({}, {})).content[0].text, 'load_tools');
  assert.deepEqual([hub.calls, repo.calls], [[], ['load_tools']]);
});
