import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { config, counter, mount, project, until, writeAgents, writeConfig } from './support.mjs';

const manual = { watchDebounceMs: 60000, rescanIntervalMs: 60000 };
const names = session => session.servers.map(s => s.rawKey);

function writeServer(dir, name) {
  fs.writeFileSync(config(dir), JSON.stringify({ mcpServers: { [name]: counter(dir) } }));
}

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
