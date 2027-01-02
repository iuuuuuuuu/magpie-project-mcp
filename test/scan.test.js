import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { config, counter, holdConfigReads, httpRouter, mount, project, until, writeAgents, writeCodex, writeConfig, writeServers } from './support.mjs';

const manual = { watchDebounceMs: 60000, rescanIntervalMs: 60000 };
const names = session => session.servers.map(s => s.rawKey);

function writeCounter(dir, name) {
  writeServers(dir, { [name]: counter(dir) });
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
    writeCounter(dir, 'updated');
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
  writeCounter(a, 'previous');
  writeCounter(b, 'updated');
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
  writeCounter(b, 'updated');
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

for (const move of ['before the click', 'while scanning', 'away and back']) {
  test(`a manual refresh stays with its project when moving ${move}`, async t => {
    const a = project(t), b = project(t);
    const before = move === 'before the click';
    const shared = move === 'away and back' ? a : b;
    const router = await httpRouter(t);
    writeServers(a, {});
    writeConfig(shared, { url: router.url });
    const app = mount(t, [a, shared], manual);
    await app.wait('connected', 1);
    const { session } = app.agents[0];
    const refresh = () => app.status('?sessionId=0&retryFailed=1');
    function visit(dir) {
      session.header.cwd = dir;
      app.events['session/event']({ id: '0' }, { type: 'workspace-root/change' });
    }
    // A move before the click still targets B, even if the host missed the event.
    if (before) session.header.cwd = b;
    const io = holdConfigReads(t, session.header.cwd);
    const pending = refresh();
    try {
      await io.wait(0);
      if (!before) visit(b);
      if (shared === a) visit(a);
    } finally {
      await io.finish([pending]);
    }
    const [current] = (await pending).sessions;
    assert.equal(current.cwd, shared);
    assert.equal(current.servers[0].sharedSubscribers, 2);
    assert.equal(router.lists, before ? 2 : 1);
    await refresh();
    assert.equal(router.lists, before ? 3 : 2);
    assert.equal(router.starts, 1);
    assert.deepEqual(router.calls, []);
  });
}

for (const revisit of [false, true]) {
  test(`a queued refresh ${revisit ? 'expires on a return visit' : 'survives the original visit'} before scanning`, async t => {
    const a = project(t), b = project(t), busy = project(t);
    const router = await httpRouter(t);
    writeConfig(b, { url: router.url });
    writeServers(busy, {});
    const app = mount(t, [b, a, busy], manual);
    await app.wait('connected');
    function move(dir) {
      app.agents[1].session.header.cwd = dir;
      app.events['session/event']({ id: '1' }, { type: 'workspace-root/change' });
    }
    const refresh = () => app.status('?sessionId=1&retryFailed=1');
    const io = holdConfigReads(t, busy);
    const requests = [];
    try {
      // All visits below share a single queued scan behind another project.
      app.events['session/event']({ id: '2' }, { type: 'workspace-root/change' });
      await io.wait(0);
      move(b);
      requests.push(refresh());
      if (revisit) {
        move(a);
        move(b);
      }
    } finally {
      await io.finish(requests);
    }
    const [current] = (await requests[0]).sessions;
    assert.equal(current.cwd, b);
    assert.equal(current.servers[0].sharedSubscribers, 2);
    assert.equal(router.lists, revisit ? 1 : 2);
    await refresh();
    assert.equal(router.lists, revisit ? 2 : 3);
    assert.equal(router.starts, 1);
    assert.deepEqual(router.calls, []);
  });
}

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
  writeCounter(dir, 'old');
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
  writeCounter(dir, 'updated');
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

for (const rel of ['.codex/config.toml', '.mcp.json', '.prefs/tools/.mcp.json']) {
  test(`initial watcher gap: pick up ${rel} changes without a notification`, async (t) => {
    const dir = project(t), source = path.join(dir, rel);
    if (rel === '.mcp.json') writeServers(dir, {});
    const watched = holdWatchEvents(t, dir, path.dirname(source));
    const app = mount(t, [dir, dir], { files: [rel], rescanIntervalMs: 60000, defaultToolLoading: 'eager' });
    const initial = await app.status();
    if (rel === '.codex/config.toml') writeCodex(dir);
    else {
      fs.mkdirSync(path.dirname(source), { recursive: true });
      writeConfig(path.dirname(source), counter(dir));
    }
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

test('nested files share intermediate watches and follow native creation and replacement', async t => {
  const dir = project(t), child = path.join(dir, 'sub');
  const parent = path.join(dir, '.prefs'), leaf = path.join(parent, 'tools');
  fs.mkdirSync(child);
  fs.mkdirSync(parent);
  const stat = t.mock.method(fs.promises, 'stat');
  const watch = t.mock.method(fs, 'watch');
  const calls = (method, target) => method.mock.calls.filter(c => c.arguments[0] === target);
  const app = mount(t, [dir, child], {
    files: ['.prefs/tools/.mcp.json'], rescanIntervalMs: 60000, defaultToolLoading: 'eager',
  });
  assert.deepEqual((await app.status()).sessions.map(names), [[], []]);
  assert.equal(calls(watch, parent).length, 1);
  assert.equal(calls(stat, parent).length, 1);
  assert.equal(calls(stat, leaf).length, 1);
  // Create only after the one-off verification has already seen the missing directory.
  const verified = await until(() => calls(stat, leaf)[1], 'initial directory check');
  await assert.rejects(verified.result, { code: 'ENOENT' });
  fs.mkdirSync(leaf);
  writeServers(leaf, { original: counter(dir) });
  const both = name => app.agents.every(a => a.definitions.has(`mcp__${name}__increment`));
  await until(() => both('original'), 'nested configuration created under an existing directory');
  assert.equal((await app.server()).sharedSubscribers, 2);
  assert.equal(calls(watch, leaf).length, 1);
  const old = app.agents[0].definitions.get('mcp__original__increment');

  const backup = path.join(dir, 'previous');
  assert.equal(fs.realpathSync(leaf), path.join(fs.realpathSync(dir), '.prefs', 'tools'));
  assert.equal(fs.existsSync(backup), false);
  fs.renameSync(leaf, backup);
  fs.mkdirSync(leaf);
  writeServers(leaf, { replacement: counter(dir) });
  await until(() => both('replacement'), 'new nested directory and configuration');
  assert.equal(calls(watch, parent).length, 1);
  assert.equal(calls(watch, leaf).length, 2);
  await assert.rejects(old.execute({}, {}), /request not sent/);
  const current = app.agents[1].definitions.get('mcp__replacement__increment');
  assert.equal((await current.execute({}, {})).content[0].text, '1');
  const { sessions, pools } = await app.status();
  assert.deepEqual(sessions.map(names), [['replacement'], ['replacement']]);
  assert.equal(pools, 1);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 2);
});

test('a retained nested source is withdrawn when its intermediate directory moves away', async t => {
  const dir = project(t), child = path.join(dir, 'sub');
  const rel = '.prefs/tools/env/.mcp.json';
  const leaf = path.dirname(path.join(dir, rel)), nearer = path.join(child, rel);
  fs.mkdirSync(leaf, { recursive: true });
  fs.mkdirSync(path.dirname(nearer), { recursive: true });
  writeConfig(leaf, counter(dir));
  const app = mount(t, [child], { files: [rel], rescanIntervalMs: 60000, defaultToolLoading: 'eager' });
  assert.equal((await app.wait('connected')).sourceFile, config(leaf));
  const tools = app.agents[0].definitions, old = tools.get('mcp__example__increment');
  assert.ok(old);
  fs.writeFileSync(nearer, '{');
  await until(async () => (await app.status()).sessions[0].configError, 'incomplete nearer file');
  assert.equal(tools.get('mcp__example__increment'), old);

  // Moving an ancestor need not notify the original leaf or the project root.
  const moved = path.dirname(leaf), backup = path.join(dir, 'previous');
  assert.equal(fs.realpathSync(moved), path.join(fs.realpathSync(dir), '.prefs', 'tools'));
  assert.equal(fs.existsSync(backup), false);
  fs.renameSync(moved, backup);
  await until(() => tools.size === 0, 'retained tool withdrawal after ancestor move');
  await assert.rejects(old.execute({}, {}), /request not sent/);
  const { sessions, pools } = await app.status();
  assert.equal(sessions[0].configError, true);
  assert.deepEqual(sessions[0].servers, []);
  assert.equal(pools, 0);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
  assert.equal(fs.existsSync(path.join(dir, 'count')), false);
});

test('nested files isolate inaccessible ancestors without expanding absolute or outside paths', async t => {
  const root = project(t), dir = path.join(root, 'project');
  const fixed = path.join(dir, 'fixed', 'servers'), sibling = path.join(root, 'other', 'servers');
  for (const [target, name] of [[fixed, 'absolute'], [sibling, 'relative']]) {
    fs.mkdirSync(target, { recursive: true });
    writeServers(target, { [name]: { url: 'http://[invalid' } });
  }
  const { stat } = fs.promises;
  const checked = t.mock.method(fs.promises, 'stat', async (file, ...args) => {
    if (file === path.join(dir, '.prefs')) throw Object.assign(new Error(), { code: 'EACCES' });
    return stat(file, ...args);
  });
  const watch = t.mock.method(fs, 'watch');
  const app = mount(t, [dir], {
    ...manual, searchParents: false,
    files: ['.prefs/tools/.mcp.json', config(fixed), path.relative(dir, config(sibling))],
  });
  const [session] = (await app.status()).sessions;
  assert.equal(session.configError, true);
  assert.deepEqual(names(session), ['absolute', 'relative']);
  const excluded = [root, path.dirname(fixed), path.dirname(sibling)];
  assert.equal(checked.mock.calls.some(c => excluded.includes(c.arguments[0])), false);
  assert.deepEqual(watch.mock.calls.map(c => c.arguments[0]).sort(), [dir, fixed, sibling].sort());
});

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
