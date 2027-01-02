import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpRouter, mount, project, until, writeConfig } from './support.mjs';

const fixture = fileURLToPath(new URL('./fixtures/catalog.mjs', import.meta.url));
const loader = 'mcp__example__load_tools';
const echo = 'mcp__example__echo';
const lookup = 'mcp__example__lookup';
const steady = 'mcp__example__steady';

function setup(t, defaultToolLoading, notifyAt = 0) {
  const dir = project(t);
  writeConfig(dir, { command: process.execPath, args: [fixture, String(notifyAt)], cwd: dir });
  const app = mount(t, [dir, dir], { defaultToolLoading, rescanIntervalMs: 60000 });
  const events = () => fs.readFileSync(path.join(dir, 'events'), 'utf8').trim().split('\n');
  return { app, events, registries: app.agents.map(a => a.definitions) };
}

// Only the description changes for lookup, only the schema for echo.
function metadata(tools) {
  return [tools.get(lookup).description, tools.get(echo).parameters.properties.value.type];
}

for (const mode of ['on-demand', 'eager']) {
  test(`${mode}: same-name changes update early registrations but preserve unchanged tools`, async (t) => {
    const { app, events, registries } = setup(t, mode);
    assert.equal((await app.wait('connected')).sharedSubscribers, 2);
    const [early, late] = registries;
    const eager = mode === 'eager';
    if (!eager) {
      for (const tools of registries) assert.match(tools.get(loader).guidance.text(), /lookup: Old lookup/);
      await early.get(loader).execute({ tools: ['echo', 'lookup', 'steady'] }, {});
    }
    const loaded = eager ? registries : [early];
    const unchanged = loaded.map(tools => tools.get(steady));
    for (const tools of loaded) {
      assert.ok(tools.has(steady));
      assert.deepEqual(metadata(tools), ['Old lookup', 'string']);
    }
    const original = early.get(echo);
    const result = await original.execute({ value: 'before' }, {});
    assert.equal(result.content[0].text, 'before');

    const refreshed = await app.status('?retryFailed=1');
    assert.deepEqual(refreshed.sessions.map(s => s.summary.loadedTools), [3, eager ? 3 : 0]);
    for (const [i, session] of refreshed.sessions.entries()) {
      const selected = eager || i === 0;
      assert.deepEqual(session.servers[0].tools.map(t => [t.rawName, t.description, t.loaded]), [
        ['echo', 'Echo value', selected], ['lookup', 'New lookup', selected], ['steady', 'Unchanged', selected],
      ]);
    }
    for (const [i, tools] of loaded.entries()) assert.equal(tools.get(steady), unchanged[i]);
    if (!eager) {
      assert.deepEqual([...late.keys()], [loader]);
      for (const tools of registries) {
        const text = tools.get(loader).guidance.text();
        assert.match(text, /lookup: New lookup/);
        assert.doesNotMatch(text, /Old lookup/);
      }
      await late.get(loader).execute({ tools: ['lookup', 'echo'] }, {});
      assert.equal(late.has(steady), false);
    }
    assert.deepEqual(events(), ['start', 'list', 'call:echo', 'list']);
    assert.deepEqual(registries.map(metadata), [['New lookup', 'integer'], ['New lookup', 'integer']]);
    await assert.rejects(original.execute({ value: 'obsolete' }, {}), /request not sent/);
    assert.notEqual(early.get(echo), original);
    assert.equal((await early.get(echo).execute({ value: 42 }, {})).content[0].text, '42');
    assert.deepEqual(events(), ['start', 'list', 'call:echo', 'list', 'call:echo']);
  });
}

for (const [phase, notifyAt] of [['initial discovery', 1], ['manual refresh', 2]]) {
  test(`list_changed during ${phase} queues one serial follow-up for both sessions`, async (t) => {
    const { app, events, registries } = setup(t, 'eager', notifyAt);
    await app.wait('connected');
    if (notifyAt === 2) {
      assert.deepEqual(metadata(registries[0]), ['Old lookup', 'string']);
      assert.equal((await app.status('?sessionId=0&retryFailed=1')).ok, true);
    }
    const prefix = ['start', ...Array(notifyAt).fill('list'), 'release'];
    assert.deepEqual(events().slice(0, prefix.length), prefix, 'no parallel list before the old reply');
    await until(async () => (await app.server()).tools.some(t => t.description === 'New lookup'),
      `the latest catalog after ${events().join(', ')}`);
    const state = await app.status();
    assert.deepEqual(state.sessions.map(s => s.servers[0].tools.find(t => t.rawName === 'lookup').description),
      ['New lookup', 'New lookup']);
    assert.deepEqual(registries.map(metadata), [['New lookup', 'integer'], ['New lookup', 'integer']]);
    assert.deepEqual(events(), [...prefix, 'list']);
  });
}

test('a burst that invalidates a whole refresh gets a bounded trailing read', async (t) => {
  const { app, events, registries } = setup(t, 'eager', 'burst');
  await app.wait('connected');
  const stale = await app.status('?retryFailed=1');
  assert.deepEqual(stale.sessions.map(s => s.summary.staleCatalogs), [1, 1]);
  assert.deepEqual(events(), ['start', 'list', ...Array(4).fill(['list', 'release']).flat()]);
  await until(async () => !(await app.server()).catalogStale, 'settled follow-up after the burst');
  assert.deepEqual(metadata(registries[0]), ['New lookup', 'integer']);
  assert.equal(events().filter(e => e === 'list').length, 6);
});

test('post-response list notifications converge without a tight fetch loop', async (t) => {
  const { app, events, registries } = setup(t, 'eager', 'feedback');
  await app.wait('connected');
  await until(() => metadata(registries[0])[0] === 'New lookup', 'final notification');
  const times = events().filter(e => e.startsWith('at:')).map(e => Number(e.slice(3)));
  assert.equal(times.length, 4);
  assert.ok(times[3] - times[1] >= 500, 'automatic reads must back off even after a successful reply');
  assert.equal(events().filter(e => e === 'start').length, 1);
});

test('an output-only or task-only change replaces the checked contract before dispatch', async t => {
  const dir = project(t);
  const router = await httpRouter(t, {
    list(n) {
      const tool = { name: 'lookup', inputSchema: { type: 'object' } };
      if (n > 1) tool.outputSchema = { type: 'object', required: ['id'], properties: { id: { type: 'integer' } } };
      if (n > 2) tool.execution = { taskSupport: 'required' };
      return { result: { tools: [tool] } };
    },
  });
  writeConfig(dir, { url: router.url });
  const app = mount(t, [dir], { defaultToolLoading: 'eager' });
  await app.wait('connected');
  const tools = app.agents[0].definitions;
  const plain = tools.get(lookup);
  await app.status('?retryFailed=1');
  const structured = tools.get(lookup);
  assert.notEqual(structured, plain);
  await assert.rejects(plain.execute({}, {}), /request not sent/);
  await assert.rejects(structured.execute({}, {}), /structured content/i);
  await app.status('?retryFailed=1');
  const required = tools.get(lookup);
  assert.notEqual(required, structured);
  await assert.rejects(structured.execute({}, {}), /request not sent/);
  await assert.rejects(required.execute({}, {}), /task-based execution/);
  assert.deepEqual(router.calls, ['lookup']);
  assert.equal(router.starts, 1);
});
