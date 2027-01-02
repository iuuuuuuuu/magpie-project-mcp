import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { config, counter, httpRouter, mount, project, until, writeAgents, writeCodex, writeConfig, writeServers } from './support.mjs';

const manualOnly = { watchDebounceMs: 60000, rescanIntervalMs: 60000 };
const refresh = '?sessionId=0&retryFailed=1';

for (const [flag, value] of [['disabled', true], ['enabled', false]]) {
  test(`bare ${flag}: ${value} masks lower copies in live and cold sessions until removed`, async (t) => {
    const dir = project(t);
    fs.writeFileSync(config(dir), JSON.stringify({ example: { [flag]: value } }));
    const agents = writeAgents(dir);
    writeCodex(dir);
    const app = mount(t, [dir], manualOnly);
    const [live] = (await app.status()).sessions;
    const cold = await app.status('?sessionId=cold&retryFailed=1');
    assert.equal(cold.sessions[0].preview, true);
    assert.equal(cold.sessions[0].cwd, dir);
    assert.deepEqual([live.servers, cold.sessions[0].servers], [[], []]);
    assert.equal(cold.pools, 0);
    assert.equal(app.agents[0].definitions.size, 0);
    assert.equal(fs.existsSync(path.join(dir, 'starts')), false);

    fs.rmSync(config(dir));
    const unmasked = await app.status(refresh);
    assert.deepEqual(unmasked.sessions[0].sourceFiles, [agents]);
    assert.equal(unmasked.pools, 1);
    assert.equal((await app.wait('connected')).sourceFile, agents);
    assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
  });
}

test('one config read preserves distinct launch directories across joint and separate scans', async t => {
  const dir = project(t), child = path.join(dir, 'pkg');
  fs.mkdirSync(path.join(child, '.git'), { recursive: true });
  const file = writeAgents(child, counter('run'));
  // The custom path resolves cwd from the file's directory; the Agents path uses the project root.
  const runs = [path.join(path.dirname(file), 'run'), path.join(child, 'run')];
  for (const cwd of runs) fs.mkdirSync(cwd);
  const sizes = name => runs.map(cwd => fs.statSync(path.join(cwd, name), { throwIfNoEntry: false })?.size ?? 0);
  const read = t.mock.method(fs.promises, 'readFile');
  const app = mount(t, [dir, child], {
    ...manualOnly, defaultToolLoading: 'eager', files: ['pkg/.agents/mcp_config.json', '.agents/mcp_config.json'],
  });

  const queries = ['', refresh, '?sessionId=1&retryFailed=1', '?retryFailed=1'];
  for (const [round, query] of queries.entries()) {
    const { pools } = await app.status(query);
    await Promise.all([app.wait('connected', 0), app.wait('connected', 1)]);
    assert.equal(read.mock.calls.filter(c => c.arguments[0] === file).length, round + 1);
    assert.deepEqual(sizes('starts'), [1, 1]);
    assert.equal(pools, 2);
    await app.agents[0].definitions.get('mcp__example__increment').execute({}, {});
    assert.deepEqual(sizes('count'), [round + 1, round]);
    await app.agents[1].definitions.get('mcp__example__increment').execute({}, {});
    assert.deepEqual(sizes('count'), [round + 1, round + 1]);
  }
});

test('deleting a nearer config falls back to Agents while the parent is broken, then switches to the repaired parent', async (t) => {
  const dir = project(t), child = path.join(dir, 'sub');
  fs.mkdirSync(child);
  fs.writeFileSync(config(dir), '{');
  writeConfig(child, counter(child));
  const agents = writeAgents(dir);
  const app = mount(t, [child], manualOnly);
  const tools = app.agents[0].definitions;
  const tool = 'mcp__example__increment';
  const load = () => tools.get('mcp__example__load_tools').execute({ tools: ['increment'] }, {});
  assert.equal((await app.wait('connected')).sourceFile, config(child));
  await load();
  assert.equal(tools.has(tool), true);

  fs.rmSync(config(child));
  const fallback = await app.status(refresh);
  assert.equal(fallback.sessions[0].configError, true);
  assert.deepEqual(fallback.sessions[0].sourceFiles, [agents]);
  assert.equal(fallback.pools, 1);
  assert.equal(tools.has(tool), false);
  assert.equal((await app.wait('connected')).sourceFile, agents);
  await load();
  await tools.get(tool).execute({}, {});
  assert.equal(fs.statSync(path.join(dir, 'count')).size, 1);
  assert.equal(fs.existsSync(path.join(child, 'count')), false);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);

  writeConfig(dir, counter(dir));
  const repaired = await app.status(refresh);
  assert.equal(repaired.sessions[0].configError, undefined);
  assert.deepEqual(repaired.sessions[0].sourceFiles, [config(dir)]);
  assert.equal(repaired.pools, 1);
  assert.equal(tools.has(tool), false);
  assert.equal((await app.wait('connected')).sourceFile, config(dir));
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 2);
  assert.equal(fs.statSync(path.join(child, 'starts')).size, 1);
});

for (const change of ['parent removed', 'new Git boundary']) {
  test(`an incomplete nearer source stops protecting a parent after ${change}`, async (t) => {
    const dir = project(t), child = path.join(dir, 'sub');
    fs.mkdirSync(child);
    writeConfig(dir, counter(dir));
    const app = mount(t, [child], { ...manualOnly, defaultToolLoading: 'eager' });
    await app.wait('connected');
    fs.writeFileSync(config(child), '{');
    const retained = await app.status(refresh);
    assert.equal(retained.sessions[0].configError, true);
    assert.deepEqual(retained.sessions[0].sourceFiles, [config(dir)]);
    assert.equal(app.agents[0].definitions.size, 1);

    if (change === 'parent removed') fs.rmSync(config(dir));
    else fs.mkdirSync(path.join(child, '.git'));
    const withdrawn = await app.status(refresh);
    assert.equal(withdrawn.sessions[0].configError, true);
    assert.deepEqual(withdrawn.sessions[0].servers, []);
    assert.equal(withdrawn.pools, 0);
    assert.equal(app.agents[0].definitions.size, 0);
    assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
  });
}

for (const rel of ['.mcp.json', '.agents/mcp_config.json']) {
  test(`a retained parent ${rel} stays watched until deletion without manual refresh`, async (t) => {
    const dir = project(t), child = path.join(dir, 'sub');
    const parent = path.join(dir, rel), nearer = path.join(child, rel);
    fs.mkdirSync(path.dirname(nearer), { recursive: true });
    if (rel === '.mcp.json') writeConfig(dir, counter(dir));
    else writeAgents(dir);
    const app = mount(t, [child], { files: [rel], rescanIntervalMs: 60000, defaultToolLoading: 'eager' });
    const tools = app.agents[0].definitions;
    assert.equal((await app.wait('connected')).sourceFile, parent);
    assert.equal(tools.has('mcp__example__increment'), true);

    fs.writeFileSync(nearer, '{');
    const retained = await until(async () => {
      const [session] = (await app.status()).sessions;
      return session.configError && session;
    }, 'incomplete child config detected by its watcher');
    assert.deepEqual(retained.sourceFiles, [parent]);
    assert.equal(retained.summary.connectedServers, 1);
    assert.equal(tools.has('mcp__example__increment'), true);

    fs.rmSync(parent);
    await until(() => tools.size === 0, 'tool withdrawal after the retained parent file was deleted');
    const withdrawn = await app.status();
    assert.equal(withdrawn.sessions[0].configError, true);
    assert.deepEqual(withdrawn.sessions[0].servers, []);
    assert.equal(withdrawn.pools, 0);
    assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
  });
}

test('child Git boundary changes withdraw and restore inherited tools without manual refresh', async (t) => {
  const dir = project(t), child = path.join(dir, 'sub');
  fs.mkdirSync(child);
  writeConfig(dir, counter(dir));
  const app = mount(t, [child], { files: ['.mcp.json'], rescanIntervalMs: 60000, defaultToolLoading: 'eager' });
  const tools = app.agents[0].definitions;
  const tool = 'mcp__example__increment';
  assert.equal((await app.wait('connected')).sourceFile, config(dir));
  assert.equal(tools.has(tool), true);

  const boundary = path.join(child, '.git');
  fs.mkdirSync(boundary);
  await until(() => tools.size === 0, 'inherited tools withdrawn at a new Git boundary');
  await until(() => app.released.size === 1, 'inherited pool released at a new Git boundary');
  const isolated = await app.status();
  assert.deepEqual(isolated.sessions[0].servers, []);
  assert.equal(isolated.sessions[0].configError, undefined);
  assert.equal(isolated.pools, 0);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);

  assert.equal(fs.realpathSync(boundary), path.join(fs.realpathSync(dir), 'sub', '.git'));
  fs.rmdirSync(boundary);
  await until(() => tools.has(tool), 'parent tools restored after removing the child Git boundary');
  assert.equal((await app.wait('connected')).sourceFile, config(dir));
  assert.equal((await app.status()).pools, 1);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 2);
});

test('a retained hidden source follows a replaced parent directory, then releases its watch', async t => {
  const dir = project(t), child = path.join(dir, 'sub');
  fs.mkdirSync(path.join(child, '.agents'), { recursive: true });
  const file = writeAgents(dir);
  const parent = path.dirname(file);
  const watch = t.mock.method(fs, 'watch');
  const watched = () => watch.mock.calls.filter(c => c.arguments[0] === parent);
  const app = mount(t, [child, child], { files: ['.agents/mcp_config.json'], rescanIntervalMs: 60000 });
  await app.wait('connected');
  fs.writeFileSync(path.join(child, '.agents', 'mcp_config.json'), '{');
  await until(async () => {
    const { sessions } = await app.status();
    assert.equal(sessions.length, 2);
    return sessions.every(s => s.configError && s.sourceFiles[0] === file);
  }, 'both sessions to keep their parent source');
  assert.equal(watched().length, 1);
  const closeOld = t.mock.method(watched()[0].result, 'close');
  assert.equal(fs.realpathSync(parent), path.join(fs.realpathSync(dir), '.agents'));
  const backup = path.join(dir, 'old-agents');
  assert.equal(fs.existsSync(backup), false);
  fs.renameSync(parent, backup);
  writeAgents(dir);
  await until(() => watched().length === 2, 'the new directory to be watched');
  assert.equal(closeOld.mock.callCount(), 1);
  const closeNew = t.mock.method(watched()[1].result, 'close');
  app.dispose(0);
  assert.equal(closeNew.mock.callCount(), 0);
  fs.rmSync(file);
  await until(() => app.agents[1].definitions.size === 0, 'file deletion on the replacement directory');
  assert.equal(closeNew.mock.callCount(), 1);
  assert.equal((await app.status()).pools, 0);
});

for (const shadowed of [false, true]) {
  test(`removing the project Git root withdraws a ${shadowed ? 'retained' : 'live'} intermediate source`, async t => {
    const dir = project(t);
    const parent = path.join(dir, 'pkg'), child = path.join(parent, 'sub');
    fs.mkdirSync(child, { recursive: true });
    // Isolate the no-repository case even when TMPDIR lives in a checkout.
    // All stats and native watcher events inside the project remain real.
    const { stat } = fs.promises;
    t.mock.method(fs.promises, 'stat', async (file, ...args) => {
      if (path.basename(file) === '.git' && !file.startsWith(dir + path.sep)) {
        throw Object.assign(new Error('No outer repository'), { code: 'ENOENT' });
      }
      return stat(file, ...args);
    });
    writeConfig(parent, counter(parent));
    const app = mount(t, [child], { files: ['.mcp.json'], rescanIntervalMs: 60000, defaultToolLoading: 'eager' });
    assert.equal((await app.wait('connected')).sourceFile, config(parent));
    const tools = app.agents[0].definitions;
    if (shadowed) {
      fs.writeFileSync(config(child), '{');
      await until(async () => (await app.status()).sessions[0].configError, 'retained intermediate source');
    }
    assert.equal(tools.has('mcp__example__increment'), true);
    const boundary = path.join(dir, '.git');
    assert.equal(fs.realpathSync(boundary), path.join(fs.realpathSync(dir), '.git'));
    fs.rmdirSync(boundary);
    await until(() => tools.size === 0, 'inherited source released on removal of the Git root');
    const { sessions, pools } = await app.status();
    assert.equal(pools, 0);
    assert.deepEqual(sessions[0].servers, []);
    assert.equal(!!sessions[0].configError, shadowed);
  });
}

test('retained parent revocations apply before a broken child allows any new servers', async t => {
  const dir = project(t), child = path.join(dir, 'sub');
  fs.mkdirSync(child);
  const routers = await Promise.all([httpRouter(t), httpRouter(t), httpRouter(t)]);
  const [original, next, lower] = routers;
  const starts = () => routers.map(r => r.starts);
  const old = { url: original.url };
  writeServers(dir, { example: old, removed: old, changed: old, stable: old });
  writeAgents(dir, { url: lower.url });
  const app = mount(t, [child], { ...manualOnly, defaultToolLoading: 'eager' });
  const tools = app.agents[0].definitions;
  const tool = name => tools.get(`mcp__${name}__increment`);
  await until(() => ['example', 'removed', 'changed', 'stable'].every(tool), 'all inherited tools');
  assert.deepEqual(starts(), [4, 0, 0]);

  fs.writeFileSync(config(child), '{');
  const [retained] = (await app.status(refresh)).sessions;
  assert.equal(retained.configError, true);
  assert.deepEqual(retained.sourceFiles, [config(dir)]);
  assert.equal(retained.summary.connectedServers, 4);
  const revoked = ['example', 'removed', 'changed'].map(tool);

  writeServers(dir, { example: { disabled: true }, changed: { url: next.url }, added: { url: next.url }, stable: old });
  const restricted = await app.status(refresh);
  assert.equal(restricted.sessions[0].configError, true);
  const attempts = await Promise.allSettled(revoked.map(def => def.execute({}, {})));
  assert.deepEqual({
    names: restricted.sessions[0].servers.map(s => s.rawKey),
    results: attempts.map(r => r.status), calls: original.calls,
  }, { names: ['stable'], results: ['rejected', 'rejected', 'rejected'], calls: [] });
  for (const result of attempts) assert.match(result.reason.message, /request not sent/);
  assert.equal(restricted.pools, 1);
  assert.deepEqual([...tools.keys()], ['mcp__stable__increment']);
  await tool('stable').execute({}, {});
  assert.deepEqual(original.calls, ['increment']);
  assert.deepEqual(starts(), [4, 0, 0]);

  assert.equal(fs.realpathSync(config(child)), path.join(fs.realpathSync(dir), 'sub', '.mcp.json'));
  fs.rmSync(config(child));
  const restored = await app.status(refresh);
  assert.equal(restored.sessions[0].configError, undefined);
  assert.deepEqual(restored.sessions[0].servers.map(s => s.rawKey), ['added', 'changed', 'stable']);
  assert.deepEqual(restored.sessions[0].sourceFiles, [config(dir)]);
  await until(() => tool('changed') && tool('added'), 'new parent targets after child removal');
  await tool('changed').execute({}, {});
  await tool('added').execute({}, {});
  assert.deepEqual(routers.map(r => r.calls), [['increment'], ['increment', 'increment'], []]);
  assert.deepEqual(starts(), [4, 2, 0]);
});

for (const disable of [false, true]) {
  test(`raw-key change: ${disable ? 'disabling a colliding alias' : 'renaming a server'} cannot transfer a loaded tool`, async t => {
    const dir = project(t), router = await httpRouter(t);
    const entry = { url: router.url };
    writeServers(dir, disable ? { 'team.one': entry, 'team-one': entry } : { 'team.one': entry });
    const app = mount(t, [dir], manualOnly);
    const tools = app.agents[0].definitions;
    const name = 'mcp__team-one__increment';
    const loader = 'mcp__team-one__load_tools';
    const load = () => tools.get(loader).execute({ tools: ['increment'] }, {});
    await until(async () => (await app.status()).connections.connected === (disable ? 2 : 1), 'original services');
    await load();
    const old = tools.get(name);
    const oldLoader = tools.get(loader);
    const [initial] = (await app.status()).sessions;
    assert.deepEqual(initial.servers.filter(s => s.loadedToolCount).map(s => s.rawKey), ['team.one']);

    writeServers(dir, disable ? { 'team.one': { disabled: true }, 'team-one': entry } : { 'team-one': entry });
    const pending = (await app.status('?sessionId=cold')).sessions[0].servers;
    const [changed] = (await app.status(refresh)).sessions;
    const inherited = tools.has(name);
    await app.wait('connected');
    await app.join('late', dir);
    const [live, late] = (await app.status()).sessions;
    const [cold] = (await app.status('?sessionId=cold')).sessions;
    assert.equal(cold.preview, true);
    const [attempt] = await Promise.allSettled([old.execute({}, {})]);
    await load();
    const current = tools.get(name);
    assert.equal((await current.execute({}, {})).content[0].text, 'increment');
    assert.deepEqual((await app.status()).sessions.map(s => s.summary.loadedTools), [1, 0]);

    const views = [live, late, cold];
    assert.deepEqual({
      refreshed: changed.servers.map(s => s.rawKey), inherited,
      keys: views.map(s => s.servers[0].rawKey), loaded: views.map(s => s.summary.loadedTools),
      flags: views.map(s => s.servers[0].tools[0].loaded),
      oldCall: attempt.status, calls: router.calls,
    }, {
      refreshed: ['team-one'], inherited: false,
      keys: ['team-one', 'team-one', 'team-one'], loaded: [0, 0, 0], flags: [false, false, false],
      oldCall: 'rejected', calls: ['increment'],
    });
    assert.deepEqual(pending.map(s => [s.rawKey, s.status, s.sharedSubscribers]), [['team-one', 'inactive', 0]]);
    await assert.rejects(oldLoader.execute({ tools: ['increment'] }, {}), /no longer configured/);
    assert.match(attempt.reason.message, /request not sent/);
    assert.notEqual(current, old);
    await assert.rejects(old.execute({}, {}), /request not sent/);
    assert.deepEqual(router.calls, ['increment']);
  });
}

test('new disables in a retained parent mask loaded lower tools, not other services', async t => {
  const dir = project(t), child = path.join(dir, 'sub');
  fs.mkdirSync(child);
  const [stable, lower, added] = await Promise.all([httpRouter(t), httpRouter(t), httpRouter(t)]);
  const parent = { stable: { url: stable.url } };
  writeServers(dir, parent);
  const agents = writeAgents(dir, { url: lower.url });
  const app = mount(t, [child], manualOnly);
  const tools = app.agents[0].definitions;
  const loader = 'mcp__example__load_tools', name = 'mcp__example__increment';
  const load = () => tools.get(loader).execute({ tools: ['increment'] }, {});
  await until(async () => (await app.status()).connections.connected === 2, 'both sources connected');
  await load();
  const old = tools.get(name), oldLoader = tools.get(loader);
  const keep = tools.get('mcp__stable__load_tools');

  fs.writeFileSync(config(child), '{');
  const [retained] = (await app.status(refresh)).sessions;
  assert.equal(retained.configError, true);
  assert.deepEqual(retained.servers.map(s => [s.rawKey, s.sourceFile]), [['example', agents], ['stable', config(dir)]]);
  assert.equal(tools.get(name), old);

  writeServers(dir, { ...parent, example: { enabled: false }, added: { url: added.url } });
  const [restricted] = (await app.status(refresh)).sessions;
  assert.equal(restricted.configError, true);
  await assert.rejects(old.execute({}, {}), /request not sent/);
  await assert.rejects(oldLoader.execute({ tools: ['increment'] }, {}), /no longer configured/);
  assert.deepEqual(lower.calls, []);
  assert.deepEqual(restricted.servers.map(s => s.rawKey), ['stable']);
  assert.equal(restricted.summary.loadedTools, 0);
  assert.deepEqual([...tools.keys()], ['mcp__stable__load_tools']);
  assert.equal(tools.get('mcp__stable__load_tools'), keep);
  await keep.execute({ tools: ['increment'] }, {});
  await tools.get('mcp__stable__increment').execute({}, {});
  assert.deepEqual(stable.calls, ['increment']);
  assert.deepEqual([stable.starts, lower.starts, added.starts], [1, 1, 0]);

  writeServers(child, {});
  const [restored] = (await app.status(refresh)).sessions;
  assert.equal(restored.configError, undefined);
  assert.deepEqual(restored.sourceFiles, [agents]);
  assert.equal(tools.has(name), false);
  await load();
  assert.notEqual(tools.get(name), old);
  await assert.rejects(old.execute({}, {}), /request not sent/);
  assert.equal((await tools.get(name).execute({}, {})).content[0].text, 'increment');
  assert.deepEqual(lower.calls, ['increment']);
  assert.equal(added.starts, 0);
});
