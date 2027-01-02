import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  config, counter, httpRouter, mount, project, until, writeAgents, writeCodex, writeConfig,
} from './support.mjs';

test('first scan observes a hidden directory created as the project watcher opens', async (t) => {
  const dir = project(t);
  const watch = fs.watch;
  let source;
  t.mock.method(fs, 'watch', (root, ...args) => {
    // Real write before fs.watch starts: the platform owes us no event.
    if (root === dir && !source) source = writeAgents(dir);
    return watch(root, ...args);
  });
  const app = mount(t, [dir, dir], { rescanIntervalMs: 60000, watchDebounceMs: 60000 });
  const initial = await app.status();
  assert.ok(source);
  assert.deepEqual(initial.sessions.map(s => s.sourceFiles), [[source], [source]]);
  assert.equal((await app.wait('connected')).sharedSubscribers, 2);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
});

test('live project: root and nested sessions follow creation, rewrite and recreation of Agents config', async (t) => {
  const dir = project(t), child = path.join(dir, 'sub');
  fs.mkdirSync(child);
  const app = mount(t, [dir, child], { rescanIntervalMs: 60000, defaultToolLoading: 'eager' });
  assert.deepEqual((await app.status()).sessions.map(s => s.sourceFiles), [[], []]);

  const source = writeAgents(dir);
  const ready = () => app.agents.every(a => a.definitions.has('mcp__example__increment'));
  await until(ready, 'Agents tools in both existing sessions');
  assert.equal((await app.server(1)).sourceFile, source);
  assert.equal((await app.server()).sharedSubscribers, 2);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);

  writeAgents(dir, counter('sub'));
  await until(() => fs.existsSync(path.join(child, 'starts')), 'rewritten project-relative cwd');
  await until(ready, 'tools after changing cwd');
  await app.agents[1].definitions.get('mcp__example__increment').execute({}, {});
  assert.equal(fs.statSync(path.join(child, 'count')).size, 1);
  assert.equal(fs.statSync(path.join(child, 'starts')).size, 1);

  fs.rmSync(path.dirname(source), { recursive: true });
  await until(() => app.agents.every(a => a.definitions.size === 0), 'unregistered tools');
  assert.equal((await app.status()).pools, 0);
  writeAgents(dir);
  await until(ready, 'tools after recreating .agents');
  assert.equal((await app.server(1)).sharedSubscribers, 2);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 2);
});

test('live project: duplicate definitions fall back from .mcp.json to Agents then Codex once per source', async (t) => {
  const dir = project(t);
  writeConfig(dir, counter(dir));
  const sources = [config(dir), writeAgents(dir), writeCodex(dir)];
  const app = mount(t, [dir], { rescanIntervalMs: 60000 });
  for (const [i, source] of sources.entries()) {
    if (i) fs.rmSync(sources[i - 1]);
    await until(async () => {
      const server = await app.server();
      return server?.sourceFile === source && server.status === 'connected';
    }, `connection from ${source}`);
    const state = await app.status();
    assert.equal(state.pools, 1);
    assert.equal(state.sessions[0].summary.totalServers, 1);
    assert.equal(fs.statSync(path.join(dir, 'starts')).size, i + 1);
  }
});

test('live project: explicit files watch only Codex even when the directory is created later', async (t) => {
  const dir = project(t);
  writeConfig(dir, counter(dir));
  writeAgents(dir);
  const app = mount(t, [dir], { files: ['.codex/config.toml'], rescanIntervalMs: 60000 });
  assert.equal(await app.server(), undefined);
  const source = writeCodex(dir);
  assert.equal((await app.wait('connected')).sourceFile, source);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
});

test('live project: manual refresh discovers newly written config before debounce in just the selected project', async (t) => {
  const a = project(t), b = project(t);
  const app = mount(t, [a, b], { watchDebounceMs: 60000, rescanIntervalMs: 60000 });
  assert.deepEqual((await app.status()).sessions.map(s => s.sourceFiles), [[], []]);
  for (const dir of [a, b]) writeConfig(dir, counter(dir));
  const refresh = await app.status('?sessionId=0&retryFailed=1');
  assert.deepEqual(refresh.sessions.map(s => s.sourceFiles), [[config(a)]]);
  assert.equal(refresh.pools, 1);
  await app.wait('connected');
  assert.equal(await app.server(1), undefined);
  assert.equal(fs.existsSync(path.join(b, 'starts')), false);
});

test('live project: manual refresh switches only the moved session to its current working directory', async (t) => {
  const a = project(t), b = project(t);
  for (const dir of [a, b]) writeConfig(dir, counter(dir));
  const moved = new Map();
  const app = mount(t, [a, a], { rescanIntervalMs: 60000, defaultToolLoading: 'eager' }, {
    workingDirectory: { get: session => moved.get(session) ?? session.header.cwd },
  });
  assert.equal((await app.wait('connected')).sharedSubscribers, 2);
  moved.set(app.agents[0].session, b);
  const [updated] = (await app.status('?sessionId=0&retryFailed=1')).sessions;
  assert.equal(updated.cwd, b);
  assert.deepEqual(updated.sourceFiles, [config(b)]);
  assert.equal((await app.wait('connected')).sharedSubscribers, 1);
  assert.equal((await app.server(1)).sourceFile, config(a));
  assert.equal((await app.server(1)).sharedSubscribers, 1);
  await app.agents[0].definitions.get('mcp__example__increment').execute({}, {});
  assert.equal(fs.statSync(path.join(b, 'count')).size, 1);
  assert.equal(fs.existsSync(path.join(a, 'count')), false);
});

test('live project: a broken source keeps its own tools while the other file changes', async (t) => {
  const dir = project(t);
  const json = writeAgents(dir);
  const toml = writeCodex(dir);
  const app = mount(t, [dir], { watchDebounceMs: 60000, rescanIntervalMs: 60000 });
  const refresh = async () => (await app.status('?sessionId=0&retryFailed=1')).sessions[0];
  await app.wait('connected');
  fs.writeFileSync(json, '{"mcpServers":{"private-marker');
  fs.appendFileSync(toml, '\n[mcp_servers.another]\nurl = "http://[invalid"');
  const partial = await refresh();
  assert.equal(partial.configError, true);
  assert.equal(partial.summary.connectedServers, 1);
  assert.equal(partial.summary.failedServers, 1);
  assert.deepEqual(partial.sourceFiles.sort(), [json, toml]);
  assert.doesNotMatch(JSON.stringify([partial, app.warnings]), /private-marker/);
  writeAgents(dir, { disabled: true });
  const disabled = await refresh();
  assert.equal(disabled.configError, undefined);
  assert.deepEqual(disabled.servers.map(s => s.rawKey), ['another']);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
});

test('live project: clear or remote workspace changes never mount the old local project', async (t) => {
  const dir = project(t);
  writeConfig(dir, counter(dir));
  let cwd = dir, host;
  const app = mount(t, [dir], {}, { workingDirectory: { get: () => cwd, host: () => host } });
  await app.wait('connected');
  const move = async () => {
    app.events['session/event']({ id: '0' }, { type: 'workspace-root/change' });
    assert.equal(app.agents[0].definitions.size, 0);
    const status = await app.status('?sessionId=0');
    assert.equal(status.sessions[0].cwd, '');
    assert.equal(status.pools, 0);
  };
  host = { id: 'remote', cwd: dir };
  await move();
  host = undefined;
  cwd = null;
  await move();
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
});

test('cold projection follows the current location, releases each read and never connects', async (t) => {
  const original = project(t), current = project(t);
  writeConfig(original, counter(original));
  const file = writeCodex(current);
  let released = 0, values = { workingDirectory: current, workingDirectoryHost: null };
  const data = {};
  const app = mount(t, [], {}, {
    sessionQuery: { async observeSession(id, options) {
      assert.equal(id, 'cold');
      assert.equal(options.projectionMode, 'none');
      return { header: { cwd: original }, data, [Symbol.dispose]() { released++; } };
    } },
    sessionProjections: { getProjections(view, keys) {
      assert.equal(view, data);
      assert.deepEqual(keys, ['workingDirectory', 'workingDirectoryHost']);
      return { values };
    } },
  });
  const preview = async (query = '') => (await app.status('?sessionId=cold' + query)).sessions[0];
  const summary = await preview();
  assert.equal(summary.preview, true);
  assert.deepEqual(summary.sourceFiles, [file]);
  assert.equal(summary.servers[0].status, 'inactive');
  assert.equal((await preview()).cwd, current);
  assert.equal(released, 1);
  values.workingDirectoryHost = { id: 'remote', cwd: current };
  assert.equal((await preview('&retryFailed=1')).cwd, '');
  assert.deepEqual((await preview()).servers, []);
  values = { workingDirectory: null, workingDirectoryHost: null };
  assert.equal((await preview('&retryFailed=1')).cwd, '');
  assert.equal(released, 3);
  for (const dir of [original, current]) assert.equal(fs.existsSync(path.join(dir, 'starts')), false);
});

test('only registrations owned by this project count as loaded, not same-named host tools', async (t) => {
  const dir = project(t);
  writeConfig(dir, counter(dir));
  const app = mount(t, [dir]);
  const name = 'mcp__example__increment';
  app.agents[0].definitions.set(name, { name, description: 'outside this project' });
  const server = await app.wait('connected');
  assert.equal(server.loadedToolCount, 0);
  assert.equal(server.tools[0].description, 'Increment local counter');
  assert.equal(app.scans(), 0);
});

test('manual refresh re-lists a connected router once without replaying a tool or reconnecting', async (t) => {
  const dir = project(t);
  writeConfig(dir, counter(dir, 'changing'));
  const app = mount(t, [dir, dir]);
  const loader = () => app.agents[0].definitions.get('mcp__example__load_tools');
  await app.wait('connected');
  assert.match(loader().guidance.text(), /increment/);
  await loader().execute({ tools: ['increment'] }, {});
  const before = await app.status();
  assert.equal(before.sessions[0].summary.loadedTools, 1);
  const next = await app.status('?retryFailed=1');
  assert.equal(next.sessions.length, 2);
  for (const session of next.sessions) {
    assert.deepEqual(session.servers[0].tools.map(t => t.rawName), ['replacement']);
    assert.equal(session.summary.loadedTools, 0);
  }
  assert.equal(app.agents[0].definitions.has('mcp__example__increment'), false);
  assert.match(loader().guidance.text(), /replacement/);
  assert.doesNotMatch(loader().guidance.text(), /increment/);
  assert.equal(fs.statSync(path.join(dir, 'lists')).size, 2);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
  assert.equal(fs.existsSync(path.join(dir, 'count')), false);
});

test('Codex tool filters apply at registration and disabled tools win', async (t) => {
  const dir = project(t);
  const file = writeCodex(dir);
  fs.appendFileSync(file, '\nenabled_tools = ["increment"]\ndisabled_tools = ["increment"]');
  const app = mount(t, [dir], { defaultToolLoading: 'eager' });
  assert.equal((await app.wait('connected')).toolCount, 0);
  assert.equal(app.agents[0].definitions.size, 0);
  writeCodex(dir);
  fs.appendFileSync(file, '\nenabled_tools = ["other"]');
  await app.status('?sessionId=0&retryFailed=1');
  assert.equal((await app.wait('connected')).toolCount, 0);
  assert.equal(app.agents[0].definitions.size, 0);
});

test('a Codex entry that needs host credentials fails locally without masking its valid sibling', async (t) => {
  const dir = project(t);
  const file = writeCodex(dir);
  fs.appendFileSync(file, '\n[mcp_servers.other]\nurl = "http://127.0.0.1:1/mcp/private-marker"\nbearer_token_env_var = "DO_NOT_READ"');
  const app = mount(t, [dir]);
  const result = await app.status();
  assert.equal(result.pools, 1);
  assert.equal(result.sessions[0].summary.failedServers, 1);
  assert.match(result.sessions[0].servers[1].error, /environment/);
  assert.doesNotMatch(JSON.stringify(result), /private-marker|DO_NOT_READ/);
  assert.equal((await app.wait('connected')).toolCount, 1);
});

test('32 sessions share file reads and one directory watcher, including a rewrite', async (t) => {
  const dir = project(t);
  writeConfig(dir, { url: 'http://[invalid' });
  const watch = t.mock.method(fs, 'watch');
  const read = t.mock.method(fs.promises, 'readFile');
  const app = mount(t, Array(32).fill(dir));
  const reads = () => read.mock.calls.filter(({ arguments: [name] }) => name === config(dir)).length;
  const allSessions = async check => {
    const { sessions } = await app.status();
    assert.equal(sessions.length, 32);
    return sessions.every(check);
  };
  await until(() => allSessions(s => s.summary.failedServers === 1), 'batch');
  assert.equal(reads(), 1);
  assert.equal(watch.mock.callCount(), 1);
  const close = t.mock.method(watch.mock.calls[0].result, 'close');
  fs.writeFileSync(config(dir), '{}');
  await until(() => allSessions(s => s.summary.totalServers === 0), 'rewrite');
  assert.equal(reads(), 2);
  for (let i = 0; i < 31; i++) app.dispose(i);
  assert.equal(close.mock.callCount(), 0);
  app.dispose(31);
  assert.equal(close.mock.callCount(), 1);
});

test('shared process, isolated loading, header summary and final release', async (t) => {
  const dir = project(t);
  writeConfig(dir, counter(dir));
  const app = mount(t, [dir, dir]);
  const first = await app.wait('connected');
  assert.equal(first.sharedSubscribers, 2);
  assert.ok(!('magpieHub' in first));
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
  const tools = app.agents[0].definitions;
  await tools.get('mcp__example__load_tools').execute({ tools: ['increment'] }, {});
  const result = await tools.get('mcp__example__increment').execute({}, {});
  assert.equal(result.content[0].text, '1');
  const full = await app.status();
  assert.equal(full.pools, 1);
  assert.deepEqual(full.connections, { connected: 1, sleeping: 0 });
  assert.deepEqual(full.sessions.map(s => s.summary.loadedTools), [1, 0]);
  const before = app.scans();
  const brief = await app.status('?summary=1');
  assert.equal(app.scans(), before);
  assert.deepEqual(brief.connections, full.connections);
  assert.deepEqual(brief.sessions.map(s => s.summary), full.sessions.map(s => s.summary));
  assert.equal(brief.sessions[0].summary.connectedServers, 1);
  assert.equal(brief.sessions[0].summary.totalTools, 1);
  assert.equal(brief.sessions[0].summary.sleepingServers, 0);
  assert.equal(brief.sessions[0].summary.sleepingLoadedTools, 0);
  assert.ok(brief.sessions.every(s => !('servers' in s)));
  assert.equal(await app.status('?retryFailed=1', 'HEAD'), undefined);
  app.dispose(0);
  assert.equal((await app.server(1)).sharedSubscribers, 1);
  app.dispose(1);
  await until(() => app.released.size, 'pool release');
  const released = await app.status();
  assert.equal(released.pools, 0);
  assert.deepEqual(released.connections, { connected: 0, sleeping: 0 });
});

test('a dropped reply never repeats the write and the pool reconnects', async (t) => {
  const dir = project(t);
  writeConfig(dir, counter(dir, 'drop-reply'));
  const app = mount(t, [dir]);
  await app.wait('connected');
  const tools = app.agents[0].definitions;
  await tools.get('mcp__example__load_tools').execute({ tools: ['increment'] }, {});
  await assert.rejects(tools.get('mcp__example__increment').execute({}, {}), /outcome unknown/);
  await app.wait('connected');
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 2);
  assert.equal(fs.statSync(path.join(dir, 'count')).size, 1);
});

test('manual retry stays local; another session joining cannot cancel backoff', async (t) => {
  const a = project(t), b = project(t);
  for (const dir of [a, b]) writeConfig(dir, counter(dir, 'fail-once'));
  const app = mount(t, [a, b], { rescanIntervalMs: 60000 });
  const [failedA, failedB] = await Promise.all([app.wait('failed'), app.wait('failed', 1)]);
  assert.ok(failedA.nextRetryAtMs > Date.now());
  const before = failedB.nextRetryAtMs;
  assert.ok(before > Date.now());
  app.join('new', b);
  await app.status('?sessionId=new');
  const refresh = await app.status('?sessionId=0&retryFailed=1');
  assert.deepEqual(refresh.sessions.map(s => s.sessionId), ['0']);
  assert.equal(refresh.sessions[0].servers[0].status, 'connecting');
  assert.equal((await app.server(1)).nextRetryAtMs, before);
  await app.wait('connected');
  const recovered = await app.wait('connected', 1);
  assert.ok(recovered.connectedAt >= before);
  assert.equal(recovered.nextRetryAtMs, 0);
  assert.equal(recovered.attempt, 0);
});

test('partial writes keep mounts; identical config in a nearer file moves the subscription', async (t) => {
  const dir = project(t), child = path.join(dir, 'sub');
  fs.mkdirSync(child);
  writeConfig(dir, counter(dir));
  const app = mount(t, [dir, child]);
  assert.equal((await app.wait('connected', 1)).sharedSubscribers, 2);
  fs.writeFileSync(config(child), '{');
  await until(() => app.warnings.some(s => s.includes('cannot parse')), 'partial write');
  assert.equal((await app.server(1)).sourceFile, config(dir));
  writeConfig(child, counter(dir));
  await until(async () => (await app.server(1)).sourceFile === config(child), 'new source');
  await app.wait('connected', 1);
  assert.equal((await app.server()).sharedSubscribers, 1);
  assert.equal((await app.status()).pools, 2);
});

test('bad cold-session reads signal failure instead of replacing status with an empty snapshot', async (t) => {
  const dir = project(t);
  const app = mount(t, [dir]);
  assert.equal((await app.status('?sessionId=cold')).ok, true);
  fs.writeFileSync(config(dir), '{');
  const bad = await app.status('?sessionId=cold');
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'configError');
  assert.equal(bad.error, 'Unable to read project MCP configuration');
  app.services.sessionPersistence.stat = async () => { throw new Error('offline'); };
  const offline = await app.status('?sessionId=other');
  assert.equal(offline.ok, false);
  assert.equal(offline.code, undefined);
});

test('expired HTTP session reconnects without replaying the rejected call', async (t) => {
  const dir = project(t);
  const router = await httpRouter(t, { expire: true });
  writeConfig(dir, { url: router.url });
  const app = mount(t, [dir], { defaultToolLoading: 'eager' });
  const server = await app.wait('connected');
  assert.ok(!('magpieHub' in server));
  const tool = app.agents[0].definitions.get('mcp__example__increment');
  await assert.rejects(tool.execute({}, {}), /outcome unknown/);
  await app.wait('connected');
  assert.equal(router.starts, 2);
  assert.deepEqual(router.calls, ['increment']);
});

test('a Magpie HTTP hub keeps original tool names and hides its route in live and preview status', async (t) => {
  const dir = project(t);
  const router = await httpRouter(t, {
    route: '/mcp/magpie/hub/codex~example-test', names: ['foo__read', 'run_code'],
  });
  writeConfig(dir, { url: router.url });
  const app = mount(t, [dir]);
  await app.wait('connected');
  const tools = app.agents[0].definitions;
  await tools.get('mcp__example__load_tools').execute({ tools: ['foo__read'] }, {});
  const live = await app.status();
  const preview = await app.status('?sessionId=cold');
  assert.equal(preview.sessions[0].preview, true);
  for (const state of [live, preview]) {
    const server = state.sessions[0].servers[0];
    assert.equal(server.serverName, 'example');
    assert.equal(server.status, 'connected');
    assert.equal(server.magpieHub, true);
    assert.deepEqual(server.tools.map(t => [t.rawName, t.fullName, t.loaded]), [
      ['foo__read', 'mcp__example__foo__read', state === live],
      ['run_code', 'mcp__example__run_code', false],
    ]);
  }
  assert.deepEqual(live.connections, { connected: 1, sleeping: 0 });
  assert.deepEqual(preview.connections, { connected: 0, sleeping: 0 });
  assert.doesNotMatch(JSON.stringify([live, preview, app.warnings]), /magpie\/hub|example-test/);
  assert.equal(router.starts, 1);
  assert.deepEqual(router.calls, []);
  await tools.get('mcp__example__foo__read').execute({}, {});
  assert.deepEqual(router.calls, ['foo__read']);
});

test('joining a sleeping pool leaves it idle until the next explicit tool invocation', async (t) => {
  const dir = project(t), other = project(t);
  writeConfig(dir, counter(dir));
  writeConfig(other, counter(other));
  const app = mount(t, [dir, dir], { idleReleaseMs: 10000, rescanIntervalMs: 1000 });
  await app.wait('connected');
  const tools = app.agents[0].definitions;
  await tools.get('mcp__example__load_tools').execute({ tools: ['increment'] }, {});
  const active = await app.server();
  assert.equal(active.tools[0].loaded, true);
  assert.equal(active.sharedSubscribers, 2);
  await until(async () => (await app.server()).status === 'sleeping', 'idle release', 15000);
  await app.join('late', dir);
  await app.join('other', other);
  await app.wait('connected', 'other');

  const full = await app.status();
  const brief = await app.status('?summary=1');
  const [original, sibling, late] = full.sessions;
  assert.deepEqual(original.summary, {
    totalServers: 1, connectedServers: 0, reconnectingServers: 0, failedServers: 0,
    sleepingServers: 1, totalTools: 1, loadedTools: 1, sleepingLoadedTools: 1,
  });
  assert.deepEqual(full.connections, { connected: 1, sleeping: 1 });
  assert.deepEqual(brief.connections, full.connections);
  assert.deepEqual(brief.sessions.map(s => s.summary), full.sessions.map(s => s.summary));
  assert.ok(brief.sessions.every(s => !('servers' in s)));
  const independent = await app.status('?sessionId=other&summary=1');
  assert.deepEqual(independent.connections, { connected: 1, sleeping: 0 });
  const sleeping = original.servers[0];
  assert.equal(sleeping.status, 'sleeping');
  assert.ok(sleeping.sleepingSince > 0);
  assert.equal(sleeping.loadedToolCount, 1);
  assert.deepEqual(sleeping.tools, active.tools);

  const preview = await app.status('?sessionId=cold&retryFailed=1');
  assert.equal(preview.sessions[0].preview, true);
  assert.deepEqual(preview.connections, { connected: 0, sleeping: 0 });
  for (const session of [sibling, late, preview.sessions[0]]) {
    const server = session.servers[0];
    assert.equal(server.status, 'sleeping');
    assert.equal(server.sharedSubscribers, 3);
    assert.equal(server.loadedToolCount, 0);
    assert.equal(server.tools[0].loaded, false);
    assert.deepEqual(session.summary, { ...original.summary, loadedTools: 0, sleepingLoadedTools: 0 });
  }
  const refreshed = await app.status('?sessionId=0&retryFailed=1');
  assert.deepEqual(refreshed.connections, { connected: 0, sleeping: 1 });
  assert.deepEqual(refreshed.sessions[0].summary, original.summary);
  assert.equal(refreshed.sessions[0].servers[0].sleepingSince, sleeping.sleepingSince);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
  assert.equal(fs.existsSync(path.join(dir, 'count')), false);

  assert.equal((await tools.get('mcp__example__increment').execute({}, {})).content[0].text, '1');
  const awake = await app.status('?summary=1');
  assert.deepEqual(awake.connections, { connected: 2, sleeping: 0 });
  assert.equal(awake.sessions[0].summary.sleepingLoadedTools, 0);
  assert.deepEqual(awake.sessions.map(s => s.summary.loadedTools), [1, 0, 0, 0]);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 2);
  assert.equal(fs.statSync(path.join(dir, 'count')).size, 1);
  assert.equal(fs.statSync(path.join(other, 'starts')).size, 1);
  assert.equal(fs.existsSync(path.join(other, 'count')), false);
});
