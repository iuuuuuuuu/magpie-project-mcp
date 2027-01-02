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

for (const paged of [false, true]) {
  test(`duplicate tool names ${paged ? 'across pages' : 'in one page'} preserve the last catalog and private selections`, async t => {
    const dir = project(t), cursors = [];
    const tool = (name, description) => ({ name, description, inputSchema: { type: 'object' } });
    const first = tool('echo', 'Original'), kept = tool('steady', 'Unchanged');
    const duplicate = tool('echo', 'Ambiguous');
    const router = await httpRouter(t, { list(n, params) {
      cursors.push(params?.cursor);
      if (n === 1) return { result: { tools: [first, kept] } };
      if (n === 2) return paged
        ? { result: { tools: [first], nextCursor: 'second' } }
        : { result: { tools: [first, duplicate] } };
      if (params?.cursor) return { result: { tools: [duplicate] } };
      return { result: { tools: [tool('echo', 'Updated'), kept] } };
    } });
    writeConfig(dir, { url: router.url });
    const app = mount(t, [dir, dir]);
    assert.equal((await app.wait('connected')).sharedSubscribers, 2);
    const [a, b] = app.agents.map(agent => agent.definitions);
    await a.get(loader).execute({ tools: ['echo'] }, {});
    await b.get(loader).execute({ tools: ['steady'] }, {});
    const original = a.get(echo), retained = b.get(steady);
    const before = await app.status();
    const failed = await app.status('?retryFailed=1');
    assert.deepEqual(cursors, paged ? [undefined, undefined, 'second'] : [undefined, undefined]);
    assert.deepEqual(failed.sessions.map(s => s.summary.staleCatalogs), [1, 1]);
    for (const [i, session] of failed.sessions.entries()) {
      const [server] = session.servers;
      assert.equal(server.catalogStale, true);
      assert.equal(server.status, 'connected');
      assert.deepEqual(server.tools, before.sessions[i].servers[0].tools);
    }
    assert.equal(a.get(echo), original);
    assert.equal(b.get(steady), retained);
    assert.match(a.get(loader).guidance.text(), /echo: Original/);

    const recovered = await app.status('?retryFailed=1');
    assert.deepEqual(recovered.sessions.map(s => s.summary.staleCatalogs ?? 0), [0, 0]);
    assert.deepEqual(recovered.sessions.map(s => s.summary.loadedTools), [1, 1]);
    assert.equal(a.get(echo).description, 'Updated');
    assert.equal(b.get(steady), retained);
    assert.equal(a.has(steady) || b.has(echo), false);
    assert.match(b.get(loader).guidance.text(), /echo: Updated/);
    assert.equal(router.starts, 1);
    assert.equal(router.lists, paged ? 4 : 3);
    assert.deepEqual(router.calls, []);
  });
}

test('eager registration exposes a server tool named load_tools as a business tool', async t => {
  const dir = project(t);
  const router = await httpRouter(t, { names: ['load_tools', 'echo'] });
  writeConfig(dir, { url: router.url });
  const app = mount(t, [dir], { defaultToolLoading: 'eager' });
  const server = await app.wait('connected');
  assert.deepEqual(server.tools.map(tool => tool.rawName), ['echo', 'load_tools']);
  assert.equal(server.loadedToolCount, 2);
  const result = await app.agents[0].definitions.get(loader).execute({}, {});
  assert.equal(result.content[0].text, 'load_tools');
  assert.deepEqual(router.calls, ['load_tools']);
});

test('on-demand registration reserves load_tools for the local loader without calling the server tool', async t => {
  const dir = project(t);
  const router = await httpRouter(t, { names: ['load_tools', 'echo'] });
  writeConfig(dir, { url: router.url });
  const app = mount(t, [dir]);
  const server = await app.wait('connected');
  const tools = app.agents[0].definitions;
  assert.deepEqual(server.tools.map(tool => tool.rawName), ['echo']);
  assert.deepEqual([...tools.keys()], [loader]);
  const load = tools.get(loader);
  await assert.rejects(load.execute({ tools: ['load_tools'] }, {}), /does not offer/);
  await load.execute({ tools: ['echo'] }, {});
  assert.equal(tools.get(loader), load);
  assert.ok(tools.has(echo));
  assert.deepEqual(router.calls, []);
});

test('a process closing mid-refresh leaves a stale catalog until the next complete list', async t => {
  const { app, events, registries } = setup(t, 'eager', 'exit-during-refresh');
  await app.wait('connected');
  const registered = registries.map(tools => tools.get(steady));
  assert.ok(registered.every(Boolean));
  const offline = await app.status('?retryFailed=1');
  const summaries = await app.status('?summary=1');
  const recovered = await app.wait('connected');
  assert.deepEqual(events(), ['start', 'list', 'list', 'start', 'list']);
  assert.equal(recovered.catalogStale ?? false, false);
  const restored = await app.status('?summary=1');
  for (const snapshot of [offline, summaries, restored]) {
    assert.equal(snapshot.ok, true);
    assert.deepEqual(snapshot.sessions.map(s => s.sessionId), ['0', '1']);
  }
  assert.equal(restored.sessions.some(s => s.summary.staleCatalogs), false);
  for (const [i, session] of offline.sessions.entries()) {
    const [server] = session.servers;
    assert.equal(server.status, 'reconnecting');
    assert.equal(server.toolCount, 3);
    assert.equal(server.catalogStale, true);
    assert.equal(session.summary.staleCatalogs, 1);
    assert.equal(summaries.sessions[i].summary.staleCatalogs, 1);
    assert.equal(registries[i].get(steady), registered[i]);
  }
});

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

test('a missing session registry defers replacements but still removes invalid registrations', async t => {
  const dir = project(t);
  const router = await httpRouter(t, { list(n) {
    const type = n === 1 ? 'string' : 'integer';
    const tools = [
      { name: 'echo', inputSchema: { type: 'object', properties: { value: { type } } } },
      { name: 'steady', inputSchema: { type: 'object' } },
    ];
    if (n === 1) tools.push({ name: 'lookup', inputSchema: { type: 'object' } });
    return { result: { tools } };
  } });
  writeConfig(dir, { url: router.url });
  const app = mount(t, [dir, dir], { rescanIntervalMs: 60000 });
  assert.equal((await app.wait('connected')).sharedSubscribers, 2);
  for (const { definitions } of app.agents) {
    await definitions.get(loader).execute({ tools: ['lookup', 'echo', 'steady'] }, {});
  }
  const [{ ctx, definitions: tools }, peer] = app.agents;
  const removed = tools.get(lookup), old = tools.get(echo), stable = tools.get(steady);
  assert.equal(old.parameters.properties.value.type, 'string');
  const get = ctx.get;
  let during;
  try {
    ctx.get = name => name === 'tools' ? undefined : get(name);
    const updated = await app.status('?sessionId=1&retryFailed=1');
    assert.equal(updated.sessions[0].summary.loadedTools, 2);
    assert.equal(peer.definitions.get(echo).parameters.properties.value.type, 'integer');
    await assert.rejects(removed.execute({}, {}), /request not sent/);
    await assert.rejects(old.execute({ value: 'obsolete' }, {}), /request not sent/);
    assert.equal(tools.get(steady), stable);
    assert.equal((await stable.execute({}, {})).content[0].text, 'steady');
    assert.deepEqual(router.calls, ['steady']);
    const [{ summary, servers: [server] }] = (await app.status('?sessionId=0')).sessions;
    const [brief] = (await app.status('?sessionId=0&summary=1')).sessions;
    during = {
      registered: [tools.has(lookup), tools.has(echo)],
      counts: [summary.loadedTools, brief.summary.loadedTools, server.loadedToolCount],
      loaded: Object.fromEntries(server.tools.map(tool => [tool.rawName, tool.loaded])),
    };
  } finally { ctx.get = get; }

  const [recovered] = (await app.status('?sessionId=0&retryFailed=1')).sessions;
  assert.equal(recovered.summary.loadedTools, 2);
  assert.equal(tools.has(lookup), false);
  assert.equal(tools.get(steady), stable);
  assert.equal(tools.get(echo).parameters.properties.value.type, 'integer');
  assert.equal((await tools.get(echo).execute({ value: 42 }, {})).content[0].text, 'echo');
  assert.deepEqual(router.calls, ['steady', 'echo']);
  assert.equal(router.starts, 1);
  assert.deepEqual(during, { registered: [false, false], counts: [1, 1, 1], loaded: { steady: true, echo: false } });
});

test('missing session tools never redirect a loader or an explicit selection to the host registry', async t => {
  const dir = project(t);
  const router = await httpRouter(t, { names: ['echo'] });
  writeConfig(dir, { url: router.url });
  const host = new Map();
  const app = mount(t, [dir], { rescanIntervalMs: 60000 }, {
    tools: { register(def) { host.set(def.name, def); return () => host.delete(def.name); } },
  });
  const [{ ctx, definitions }] = app.agents;
  const get = ctx.get;
  const missing = name => name === 'tools' ? undefined : get(name);
  ctx.get = missing;
  await app.wait('connected');
  assert.deepEqual([...host.keys()], []);
  assert.equal(definitions.size, 0);
  ctx.get = get;
  await app.status('?sessionId=0&retryFailed=1');
  const load = definitions.get(loader);
  ctx.get = missing;
  await assert.rejects(load.execute({ tools: ['echo'] }, {}), /unavailable in this session/);
  ctx.get = () => { throw new Error('registry loading'); };
  await assert.rejects(load.execute({ tools: ['echo'] }, {}), /unavailable in this session/);
  assert.deepEqual([...host.keys()], []);
  assert.equal(definitions.has(echo), false);
  ctx.get = get;
  await load.execute({ tools: ['echo'] }, {});
  assert.equal((await definitions.get(echo).execute({}, {})).content[0].text, 'echo');
  assert.equal(router.starts, 1);
  assert.deepEqual(router.calls, ['echo']);
  assert.equal(host.size, 0);
});

test('a repeated page with the same cursor cannot withdraw tools, but new pages can reuse a cursor', async t => {
  const dir = project(t), cursors = [];
  const page = (names, nextCursor) => ({
    result: { nextCursor, tools: names.map(name => ({ name, inputSchema: { type: 'object' } })) },
  });
  const pages = [
    page(['echo', 'steady']),
    // A router ignoring the cursor repeats the first page indefinitely.
    page(['echo'], 'more'), page(['echo'], 'more'),
    // The walk can stall after the first page, even with no duplicate names.
    page(['echo'], 'next'), page([], 'more'), page([], 'more'),
    // The same cursor is fine when the next page makes progress.
    page(['echo'], 'more'), page(['steady'], 'more'), page(['extra']),
  ];
  const router = await httpRouter(t, { list(n, params) {
    cursors.push(params?.cursor);
    return pages[n - 1];
  } });
  writeConfig(dir, { url: router.url });
  const app = mount(t, [dir, dir]);
  await app.wait('connected');
  const [a, b] = app.agents.map(agent => agent.definitions);
  await a.get(loader).execute({ tools: ['echo'] }, {});
  await b.get(loader).execute({ tools: ['steady'] }, {});
  const first = a.get(echo), second = b.get(steady);
  const refresh = () => app.status('?retryFailed=1');
  for (const expected of [3, 6]) {
    const { sessions } = await refresh();
    assert.equal(router.lists, expected);
    assert.deepEqual(sessions.map(s => [s.summary.totalTools, s.summary.loadedTools, s.summary.staleCatalogs]),
      [[2, 1, 1], [2, 1, 1]]);
    assert.equal(a.get(echo), first);
    assert.equal(b.get(steady), second);
  }
  const restored = await refresh();
  assert.deepEqual(restored.sessions.map(s => [s.summary.totalTools, s.summary.loadedTools, s.summary.staleCatalogs ?? 0]),
    [[3, 1, 0], [3, 1, 0]]);
  assert.deepEqual(cursors, [undefined, undefined, 'more', undefined, 'next', 'more', undefined, 'more', 'more']);
  assert.equal(router.starts, 1);
  assert.equal((await second.execute({}, {})).content[0].text, 'steady');
  assert.deepEqual(router.calls, ['steady']);
});
