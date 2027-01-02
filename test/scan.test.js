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

test('initial status completes before a queued refresh, with one read per batch', async (t) => {
  const dir = project(t);
  writeConfig(dir, { url: 'http://[invalid' });
  const gates = [0, 1].map(() => ({ read: Promise.withResolvers(), resume: Promise.withResolvers() }));
  const { readFile } = fs.promises;
  let reads = 0;
  t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
    const text = await readFile(file, ...args);
    const gate = file === config(dir) && gates[reads++];
    if (gate) {
      gate.read.resolve();
      await gate.resume.promise;
    }
    return text;
  });

  const app = mount(t, [dir, dir], manual);
  const initial = app.status('?sessionId=0');
  const refreshes = [];
  const timeout = Promise.withResolvers();
  const timer = setTimeout(() => timeout.reject(new Error('Missing project configuration read')), 8000);
  try {
    await Promise.race([gates[0].read.promise, timeout.promise]);
    // The first read already captured its bytes. Both refreshes need the next version.
    writeServer(dir, 'updated');
    for (const id of [0, 1]) refreshes.push(app.status(`?sessionId=${id}&retryFailed=1`));
    gates[0].resume.resolve();
    await Promise.race([gates[1].read.promise, timeout.promise]);
    const first = await Promise.race([initial, setImmediate()]);
    assert.ok(first, 'initial status must not wait for the blocked next read');
    assert.deepEqual(names(first.sessions[0]), ['example']);
    assert.equal(await Promise.race([...refreshes, setImmediate()]), undefined, 'refresh returned early');
  } finally {
    clearTimeout(timer);
    for (const gate of gates) gate.resume.resolve();
    await Promise.allSettled([initial, ...refreshes]);
  }
  for (const reply of await Promise.all(refreshes)) {
    assert.deepEqual(names(reply.sessions[0]), ['updated']);
    assert.equal(reply.sessions[0].servers[0].sharedSubscribers, 2);
  }
  await app.wait('connected');
  assert.equal(reads, 2);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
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
