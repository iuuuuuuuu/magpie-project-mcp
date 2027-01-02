import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { config, counter, httpRouter, mount, project, until, writeAgents, writeCodex, writeConfig } from './support.mjs';

const manual = { watchDebounceMs: 60000, rescanIntervalMs: 60000 };
const names = session => session.servers.map(s => s.rawKey);

function writeServer(dir, name) {
  fs.writeFileSync(config(dir), JSON.stringify({ mcpServers: { [name]: counter(dir) } }));
}

function holdWatchEvents(t, ...dirs) {
  const watch = fs.watch, watched = [];
  t.mock.method(fs, 'watch', (root, ...args) => {
    const watcher = watch(root, ...args);
    if (dirs.includes(root)) {
      // Keep native handles and error/close behavior, but control change notifications.
      const notify = args.at(-1);
      watcher.off('change', notify);
      watched.push({ root, notify });
    }
    return watcher;
  });
  return watched;
}

// Run the controlled clock before starting real MCP transports with close deadlines.
test('new watches verify unchanged files once, share work and yield to refresh, events and disposal', async t => {
  const dirs = Array.from({ length: 4 }, () => project(t));
  const [quiet, refreshed, changed, closed] = dirs;
  for (const dir of dirs) fs.writeFileSync(config(dir), '{}');
  const watched = holdWatchEvents(t, ...dirs);
  const stat = t.mock.method(fs.promises, 'stat');
  const read = t.mock.method(fs.promises, 'readFile');
  const calls = (method, dir) => method.mock.calls.filter(c => c.arguments[0] === config(dir));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = mount(t, [...dirs, quiet], {
    files: ['.mcp.json'], searchParents: false, watchDebounceMs: 50, rescanIntervalMs: 60000,
  });
  await app.status();
  assert.equal(watched.length, 4);
  watched.find(w => w.root === quiet).notify('rename', 'unrelated');
  for (const dir of [refreshed, changed, closed]) writeConfig(dir, { url: 'http://[invalid' });
  await app.status('?sessionId=1&retryFailed=1');
  watched.find(w => w.root === changed).notify('change', '.mcp.json');
  app.dispose(3);
  t.mock.timers.tick(50);
  await setImmediate();
  await Promise.all([quiet, refreshed].map(dir => calls(stat, dir).at(-1).result));
  await setImmediate();
  const current = await app.status();
  assert.deepEqual(current.sessions.map(s => s.summary.failedServers), [0, 1, 1, 0]);
  t.mock.timers.tick(500);
  await setImmediate();
  await app.status();
  assert.deepEqual(dirs.map(dir => calls(stat, dir).length), [2, 3, 2, 1]);
  assert.deepEqual(dirs.map(dir => calls(read, dir).length), [1, 2, 2, 1]);
});

test('the startup scan also reconciles a late subscriber when a missed creation is undone', async t => {
  const dir = project(t);
  holdWatchEvents(t, dir);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const app = mount(t, [dir], { files: ['.mcp.json'], watchDebounceMs: 50, rescanIntervalMs: 60000 });
  assert.equal(await app.server(), undefined);
  writeConfig(dir, { url: 'http://[invalid' });
  await app.join('late', dir);
  assert.equal((await app.server('late')).status, 'failed');
  assert.equal(fs.realpathSync(config(dir)), path.join(fs.realpathSync(dir), '.mcp.json'));
  fs.unlinkSync(config(dir));
  t.mock.timers.tick(50);
  const result = await app.status();
  assert.deepEqual(result.sessions.map(names), [[], []]);
  assert.equal(result.pools, 0);
});

function holdConfigReads(t, ...dirs) {
  const files = dirs.map(config), reads = [];
  const gates = files.map(() => ({ read: Promise.withResolvers(), resume: Promise.withResolvers() }));
  const { readFile } = fs.promises;
  t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
    const text = await readFile(file, ...args);
    if (!files.includes(file)) return text;
    const gate = gates[reads.length];
    reads.push(file);
    if (gate) {
      gate.read.resolve(file);
      await gate.resume.promise;
    }
    return text;
  });
  const timeout = Promise.withResolvers();
  const timer = setTimeout(() => timeout.reject(new Error('Missing project configuration read')), 8000);
  return {
    reads,
    async wait(i) {
      assert.equal(await Promise.race([gates[i].read.promise, timeout.promise]), files[i]);
    },
    resume(i) { gates[i].resume.resolve(); },
    async finish(requests) {
      clearTimeout(timer);
      for (const gate of gates) gate.resume.resolve();
      await Promise.allSettled(requests);
    },
  };
}

test('initial status completes before a queued refresh, with one read per batch', async (t) => {
  const dir = project(t);
  writeConfig(dir, { url: 'http://[invalid' });
  const io = holdConfigReads(t, dir, dir);
  const app = mount(t, [dir, dir], manual);
  const initial = app.status('?sessionId=0');
  const refreshes = [];
  try {
    await io.wait(0);
    // The first read already captured its bytes. Both refreshes need the next version.
    writeServer(dir, 'updated');
    for (const id of [0, 1]) refreshes.push(app.status(`?sessionId=${id}&retryFailed=1`));
    io.resume(0);
    await io.wait(1);
    const first = await Promise.race([initial, setImmediate()]);
    assert.ok(first, 'initial status must not wait for the blocked next read');
    assert.deepEqual(names(first.sessions[0]), ['example']);
    assert.equal(await Promise.race([...refreshes, setImmediate()]), undefined, 'refresh returned early');
  } finally {
    await io.finish([initial, ...refreshes]);
  }
  for (const reply of await Promise.all(refreshes)) {
    assert.deepEqual(names(reply.sessions[0]), ['updated']);
    assert.equal(reply.sessions[0].servers[0].sharedSubscribers, 2);
  }
  await app.wait('connected');
  assert.equal(io.reads.length, 2);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
});

test('all and selected status requests follow a workspace switch during their scan', { timeout: 15000 }, async (t) => {
  const a = project(t), b = project(t);
  writeServer(a, 'previous');
  writeServer(b, 'updated');
  const io = holdConfigReads(t, a, b);
  let cwd = a;
  const app = mount(t, [a], manual, { workingDirectory: { get: () => cwd } });
  // Start every request before yielding, so manual refreshes join the initial scan of A.
  const queries = ['', '?retryFailed=1', '?sessionId=0', '?sessionId=0&retryFailed=1'];
  const replies = [];
  const requests = queries.map(async query => {
    const { sessions } = await app.status(query);
    replies.push([query || 'all', sessions.map(s => [s.cwd, s.sourceFiles, names(s)])]);
  });
  let early;
  try {
    await io.wait(0);
    cwd = b;
    app.events['session/event']({ id: '0' }, { type: 'workspace-root/change' });
    io.resume(0);
    await io.wait(1);
    await setImmediate();
    early = replies.slice();
  } finally {
    await io.finish(requests);
  }
  await Promise.all(requests);
  assert.deepEqual(early, [], 'no request should return before the new workspace is ready');
  for (const [query, sessions] of replies) assert.deepEqual(sessions, [[b, [config(b)], ['updated']]], query);
  assert.deepEqual(io.reads, [config(a), config(b)]);
  assert.equal((await app.wait('connected')).sourceFile, config(b));
  assert.equal(fs.existsSync(path.join(a, 'starts')), false);
  assert.equal(fs.statSync(path.join(b, 'starts')).size, 1);
});

test('a session status waits for the new workspace when the scanner notices a move without an event', async t => {
  const a = project(t), b = project(t);
  writeServer(b, 'updated');
  const io = holdConfigReads(t, b);
  let cwd = a;
  const app = mount(t, [a], manual, { workingDirectory: { get: () => cwd } });
  const requests = [];
  try {
    assert.equal(await app.server(), undefined);
    cwd = b;
    requests.push(app.status('?sessionId=0&retryFailed=1'));
    await io.wait(0);
    requests.push(app.status('?sessionId=0'), app.status('?sessionId=0&summary=1'));
    const early = await Promise.race([...requests, setImmediate()]);
    assert.equal(early, undefined, 'a status escaped before reading the new project');
  } finally {
    await io.finish(requests);
  }
  const [refreshed, detail, summary] = await Promise.all(requests);
  for (const reply of [refreshed, detail]) {
    const [session] = reply.sessions;
    assert.equal(session.cwd, b);
    assert.deepEqual(names(session), ['updated']);
  }
  assert.equal(summary.sessions[0].summary.totalServers, 1);
  assert.equal((await app.wait('connected')).sourceFile, config(b));
  assert.deepEqual(io.reads, [config(b)]);
});

test('returning to the same path never mounts results from a previous workspace visit', async t => {
  const a = project(t), b = project(t);
  const router = await httpRouter(t);
  writeConfig(a, { url: router.url });
  const io = holdConfigReads(t, a, a);
  let cwd = a;
  const app = mount(t, [a], manual, { workingDirectory: { get: () => cwd } });
  function move(dir) {
    cwd = dir;
    app.events['session/event']({ id: '0' }, { type: 'workspace-root/change' });
  }
  const status = app.status();
  try {
    await io.wait(0);
    move(b);
    writeConfig(a, { disabled: true });
    move(a);
    io.resume(0);
    await io.wait(1);
    assert.deepEqual([...app.agents[0].definitions.keys()], []);
  } finally {
    await io.finish([status]);
  }
  const result = await status;
  assert.equal(result.sessions[0].cwd, a);
  assert.deepEqual(result.sessions[0].servers, []);
  assert.equal(result.pools, 0);
  assert.equal(router.starts, 0);
  assert.deepEqual(io.reads, [config(a), config(a)]);
});

test('an inaccessible source keeps its live tools without freezing other sources or cold previews', async (t) => {
  const dir = project(t);
  const source = writeAgents(dir);
  writeServer(dir, 'old');
  const app = mount(t, [dir], { ...manual, defaultToolLoading: 'eager' });
  const tools = app.agents[0].definitions;
  const refresh = async () => (await app.status('?sessionId=0&retryFailed=1')).sessions[0];
  const preview = () => app.status('?sessionId=cold');
  await until(() => tools.size === 2, 'both initial tools');

  const { stat } = fs.promises;
  let denied = true;
  t.mock.method(fs.promises, 'stat', async (file, ...args) => {
    if (denied && file === source) throw Object.assign(new Error('private-marker'), { code: 'EACCES' });
    return stat(file, ...args);
  });
  writeAgents(dir, { disabled: true });
  writeServer(dir, 'updated');
  const partial = await refresh();
  assert.equal(partial.configError, true);
  assert.deepEqual(names(partial), ['example', 'updated']);
  assert.equal(partial.servers[0].sourceFile, source);
  assert.equal(tools.has('mcp__old__increment'), false);
  await until(() => tools.has('mcp__updated__increment'), 'updated tool');
  const cold = await preview();
  assert.equal(cold.ok, true);
  assert.equal(cold.sessions[0].preview, true);
  assert.equal(cold.sessions[0].configError, true);
  assert.deepEqual(names(cold.sessions[0]), ['updated']);

  fs.rmSync(config(dir));
  const removed = await refresh();
  assert.equal(removed.configError, true);
  assert.deepEqual(names(removed), ['example']);
  assert.deepEqual([...tools.keys()], ['mcp__example__increment']);
  assert.equal((await tools.get('mcp__example__increment').execute({}, {})).content[0].text, '1');
  const unavailable = await preview();
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.code, 'configError');
  assert.doesNotMatch(JSON.stringify([partial, cold, unavailable, app.warnings]), /private-marker/);

  denied = false;
  const recovered = await refresh();
  assert.equal(recovered.configError, undefined);
  assert.deepEqual(recovered.servers, []);
  const restored = await preview();
  assert.equal(restored.ok, true);
  assert.equal(restored.sessions[0].configError, undefined);
  assert.deepEqual(restored.sessions[0].servers, []);
  assert.equal(tools.size, 0);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 3);
});

for (const rel of ['.codex/config.toml', '.mcp.json']) {
  test(`initial watcher gap: pick up ${rel} changes without a notification`, async (t) => {
    const dir = project(t), source = path.join(dir, rel);
    if (rel === '.mcp.json') fs.writeFileSync(source, '{"mcpServers":{}}');
    const watched = holdWatchEvents(t, dir, path.dirname(source));
    const app = mount(t, [dir, dir], { files: [rel], rescanIntervalMs: 60000, defaultToolLoading: 'eager' });
    const initial = await app.status();
    if (rel === '.mcp.json') writeConfig(dir, counter(dir));
    else writeCodex(dir);
    assert.deepEqual(initial.sessions.map(names), [[], []]);
    assert.deepEqual(watched.map(w => w.root), [dir]);

    await until(() => app.agents.every(a => a.definitions.has('mcp__example__increment')), `${rel} tools in both sessions`);
    const current = await app.status();
    assert.deepEqual(current.sessions.map(s => s.sourceFiles), [[source], [source]]);
    assert.equal(current.pools, 1);
    assert.equal(current.sessions[0].servers[0].sharedSubscribers, 2);
    assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
  });
}

test('a late join cannot hide a missed change from the first watcher subscriber', async t => {
  const dir = project(t);
  holdWatchEvents(t, dir);
  const app = mount(t, [dir], { files: ['.mcp.json'], watchDebounceMs: 300, rescanIntervalMs: 60000, defaultToolLoading: 'eager' });
  assert.equal(await app.server(), undefined);
  writeConfig(dir, counter(dir));
  await app.join('late', dir);
  assert.equal((await app.server('late')).sourceFile, config(dir));
  await until(() => app.agents[0].definitions.has('mcp__example__increment'), 'first subscriber after late join');
  const state = await app.status();
  assert.deepEqual(state.sessions.map(s => s.summary.loadedTools), [1, 1]);
  assert.equal(state.sessions[0].servers[0].sharedSubscribers, 2);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
});

test('a shared parent created between two workspaces in the same scan reaches both', async t => {
  const dir = project(t);
  const child = path.join(dir, 'sub');
  fs.mkdirSync(child);
  holdWatchEvents(t, dir, child);
  const { stat } = fs.promises, first = Promise.withResolvers();
  let samples = 0;
  t.mock.method(fs.promises, 'stat', async (file, ...args) => {
    if (file === config(child)) await first.promise;
    if (file !== config(dir) || ++samples > 1) return stat(file, ...args);
    // The first lookup already saw an absent file; the child reaches it later.
    try { return await stat(file, ...args); } catch (err) {
      assert.equal(err.code, 'ENOENT');
      writeConfig(dir, counter(dir));
      throw err;
    } finally { first.resolve(); }
  });
  const app = mount(t, [dir, child], {
    files: ['.mcp.json'], rescanIntervalMs: 60000, defaultToolLoading: 'eager',
  });
  const initial = await app.status();
  assert.equal(samples, 1);
  assert.equal(initial.sessions[0].summary.totalServers, 0);
  await until(() => app.agents.every(a => a.definitions.has('mcp__example__increment')), 'both workspaces after parent creation');
  const { sessions, pools } = await app.status();
  assert.deepEqual(sessions.map(s => s.sourceFiles), [[config(dir)], [config(dir)]]);
  assert.equal(pools, 1);
  assert.equal(sessions[0].servers[0].sharedSubscribers, 2);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
});

test('a new watch rechecks an initially inaccessible config without waiting for a periodic scan', async t => {
  const dir = project(t);
  writeConfig(dir, counter(dir));
  holdWatchEvents(t, dir);
  const { stat } = fs.promises;
  let denied = true;
  t.mock.method(fs.promises, 'stat', async (file, ...args) => {
    if (denied && file === config(dir)) throw Object.assign(new Error(), { code: 'EACCES' });
    return stat(file, ...args);
  });
  const app = mount(t, [dir], {
    files: ['.mcp.json'], searchParents: false, rescanIntervalMs: 60000, defaultToolLoading: 'eager',
  });
  const initial = await app.status();
  assert.equal(initial.sessions[0].configError, true);
  assert.equal(initial.pools, 0);
  denied = false;
  await until(() => app.agents[0].definitions.has('mcp__example__increment'), 'first successful access');
  assert.equal((await app.status()).sessions[0].configError, undefined);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
});
