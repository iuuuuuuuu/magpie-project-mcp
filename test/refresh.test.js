import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { httpRouter, mount, project, until, writeConfig } from './support.mjs';

const loader = 'mcp__example__load_tools';
const page = (name, nextCursor) => ({ result: { tools: [{ name, inputSchema: { type: 'object' } }], nextCursor } });

async function catalogSnapshot(app, query) {
  const { servers: [server], summary } = (await app.status(query)).sessions[0];
  const header = (await app.status('?summary=1')).sessions[0].summary;
  return {
    tools: server.tools.map(tool => tool.rawName),
    catalogStale: server.catalogStale ?? false,
    staleCatalogs: summary.staleCatalogs ?? 0,
    headerStaleCatalogs: header.staleCatalogs ?? 0,
  };
}

test('a failed second page keeps both shared catalogs and private registrations until recovery', async (t) => {
  const dir = project(t);
  const cursors = [];
  const router = await httpRouter(t, {
    list(n, params) {
      cursors.push(params?.cursor);
      if (n === 1) return page('first', 'second-page');
      if (n === 2) return page('second');
      if (n === 3) return page('partial', 'broken-page');
      if (n === 4) return { error: { code: -32603, message: 'catalog temporarily unavailable' } };
      return page('replacement');
    },
  });
  writeConfig(dir, { url: router.url });
  const app = mount(t, [dir, dir]);
  const initial = await app.wait('connected');
  assert.equal(initial.sharedSubscribers, 2);
  assert.deepEqual(initial.tools.map(tool => tool.rawName), ['first', 'second']);
  const registries = app.agents.map(agent => agent.definitions);
  for (const [i, tools] of registries.entries()) {
    await tools.get(loader).execute({ tools: [initial.tools[i].rawName] }, {});
  }
  const registered = registries.map(tools => new Map(tools));
  const before = await app.status();
  const failed = await app.status('?retryFailed=1');
  assert.deepEqual(cursors, [undefined, 'second-page', undefined, 'broken-page']);
  assert.equal(failed.connections.connected, 1);
  assert.equal(failed.sessions.length, 2);
  for (const [i, { servers, summary }] of failed.sessions.entries()) {
    assert.equal(servers[0].status, 'connected');
    assert.deepEqual(servers[0].tools, before.sessions[i].servers[0].tools);
    assert.deepEqual(registries[i], registered[i]);
    assert.equal(summary.loadedTools, 1);
    assert.equal(servers[0].catalogStale, true);
    assert.equal(summary.staleCatalogs, 1);
  }
  assert.deepEqual((await app.status('?summary=1')).sessions.map(s => s.summary.staleCatalogs), [1, 1]);

  const recovered = await app.status('?retryFailed=1');
  assert.equal(recovered.sessions.length, 2);
  for (const [i, { servers, summary }] of recovered.sessions.entries()) {
    assert.equal(servers[0].status, 'connected');
    assert.deepEqual(servers[0].tools.map(tool => tool.rawName), ['replacement']);
    assert.deepEqual([...registries[i].keys()], [loader]);
    assert.equal(servers[0].catalogStale ?? false, false);
    assert.equal(summary.staleCatalogs ?? 0, 0);
  }
  assert.equal(router.starts, 1);
  assert.equal(router.lists, 5);
  assert.deepEqual(router.calls, []);
});

test('a successful catalog refresh does not extend idle time; a business call does', async (t) => {
  const dir = project(t);
  const router = await httpRouter(t);
  writeConfig(dir, { url: router.url });
  const app = mount(t, [dir]);
  await app.wait('connected');
  const tools = app.agents[0].definitions;
  await tools.get(loader).execute({ tools: ['increment'] }, {});
  const { lastUsedAt } = await app.server();
  await until(() => Date.now() > lastUsedAt, 'a clock tick after loading the tool');
  const refreshed = await app.status('?retryFailed=1');
  assert.equal(router.lists, 2);
  const result = await tools.get('mcp__example__increment').execute({}, {});
  assert.equal(result.content[0].text, 'increment');
  assert.deepEqual(router.calls, ['increment']);
  assert.ok((await app.server()).lastUsedAt > lastUsedAt);
  assert.equal(refreshed.sessions[0].servers[0].lastUsedAt, lastUsedAt);
});

test('HTTP session expiry during tools/list reconnects without calling a business tool', async (t) => {
  const dir = project(t);
  const router = await httpRouter(t, {
    list(n) {
      if (n === 2) return { status: 404 };
      return page(n === 1 ? 'original' : 'recovered');
    },
  });
  writeConfig(dir, { url: router.url });
  const app = mount(t, [dir]);
  assert.equal((await app.wait('connected')).tools[0].rawName, 'original');
  const expired = await catalogSnapshot(app, '?retryFailed=1');
  assert.ok(router.lists >= 2);
  await until(() => router.starts >= 2, 'a new HTTP session after the catalog 404');
  const connected = await app.wait('connected');
  assert.deepEqual(connected.tools.map(tool => tool.rawName), ['recovered']);
  assert.equal(connected.catalogStale ?? false, false);
  assert.equal(router.starts, 2);
  assert.equal(router.lists, 3);
  assert.deepEqual(router.calls, []);
  assert.deepEqual([expired, await catalogSnapshot(app)], [
    { tools: ['original'], catalogStale: true, staleCatalogs: 1, headerStaleCatalogs: 1 },
    { tools: ['recovered'], catalogStale: false, staleCatalogs: 0, headerStaleCatalogs: 0 },
  ]);
});

test('a still-registered tool preserves the wake failure without replaying a request', async t => {
  const dir = project(t);
  const router = await httpRouter(t, { list(n) {
    if (n === 2) return { status: 404 };
    if (n === 3) return { error: { code: -32603, message: 'catalog unavailable on replacement' } };
    return page('increment');
  } });
  writeConfig(dir, { url: router.url });
  const app = mount(t, [dir], { defaultToolLoading: 'eager', rescanIntervalMs: 60000 });
  await app.wait('connected');
  const current = () => app.agents[0].definitions.get('mcp__example__increment');
  const tool = current();
  await app.status('?retryFailed=1');
  await assert.rejects(tool.execute({}, {}), /catalog unavailable on replacement/);
  assert.equal(current(), tool);
  assert.deepEqual(router.calls, []);
  assert.equal((await app.server()).catalogStale, true);
  assert.equal((await tool.execute({}, {})).content[0].text, 'increment');
  assert.equal(current(), tool);
  assert.equal((await app.server()).catalogStale, undefined);
  assert.deepEqual(router.calls, ['increment']);
  assert.equal(router.starts, 3);
  assert.equal(router.lists, 4);
});

for (const failure of ['drop', '404']) {
  test(`tools/list ${failure} preserves another subscriber's accepted HTTP call`, { timeout: 15000 }, async (t) => {
    const dir = project(t);
    const expired = failure === '404';
    const received = Promise.withResolvers(), release = Promise.withResolvers();
    const success = { content: [{ type: 'text', text: 'completed' }] };
    const router = await httpRouter(t, {
      list(n) {
        if (n === 2) return expired ? { status: 404 } : { drop: true };
        return page(n === 1 ? 'slow' : 'recovered');
      },
      async call() {
        received.resolve();
        await release.promise;
        return { result: success };
      },
    });
    t.after(() => release.resolve());
    writeConfig(dir, { url: router.url });
    const app = mount(t, [dir, dir], { defaultToolLoading: 'eager' });
    const initial = await app.wait('connected');
    assert.equal(initial.sharedSubscribers, 2);

    // Hold the accepted request even across a full replacement session.
    const [slow, refresh] = await Promise.allSettled([
      app.agents[0].definitions.get('mcp__example__slow').execute({}, {}),
      received.promise.then(async () => {
        const status = await app.status('?sessionId=1&retryFailed=1');
        if (expired) {
          await until(() => router.starts >= 2, 'a fresh HTTP session after the concurrent 404');
          await app.wait('connected');
        }
        return status;
      }).finally(release.resolve),
    ]);
    assert.equal(refresh.status, 'fulfilled');
    assert.equal(refresh.value.ok, true);
    const after = await app.wait('connected');
    const { starts, lists, calls } = router;
    assert.deepEqual({ starts, lists, calls, reply: slow.value ?? slow.reason?.message }, {
      starts: expired ? 2 : 1, lists: expired ? 3 : 2, calls: ['slow'], reply: success,
    });
    assert.deepEqual(after.tools.map(tool => tool.rawName), [expired ? 'recovered' : 'slow']);
    assert.equal(after.catalogStale ?? false, !expired);
    if (!expired) {
      assert.equal(refresh.value.sessions[0].servers[0].catalogStale, true);
      assert.equal(after.connectedAt, initial.connectedAt);
    }
  });
}

for (const operation of ['tools/list', 'tools/call']) {
  test(`${operation} connection refused marks the HTTP pool offline until automatic recovery`, async t => {
    const dir = project(t);
    const router = await httpRouter(t);
    // An explicit refusal on a fresh socket is not a reset on one accepted request.
    router.http.maxRequestsPerSocket = 1;
    const { port } = router.http.address();
    writeConfig(dir, { url: router.url });
    const app = mount(t, [dir], { defaultToolLoading: 'eager', rescanIntervalMs: 60000 });
    await app.wait('connected');
    await new Promise(resolve => router.http.close(resolve));
    let refused;
    if (operation === 'tools/list') {
      refused = await catalogSnapshot(app, '?retryFailed=1');
    } else {
      const tool = app.agents[0].definitions.get('mcp__example__increment');
      await assert.rejects(tool.execute({}, {}), /outcome unknown/);
    }
    assert.equal((await app.server()).status, 'reconnecting');
    // Retry is armed only after the previous transport has finished closing.
    const offline = await until(async () => {
      const state = await app.server();
      return state.nextRetryAtMs && state;
    }, 'retry scheduled after the old transport closes');
    assert.equal(offline.status, 'reconnecting');
    assert.ok(offline.nextRetryAtMs > 0);
    assert.equal(offline.catalogStale ?? false, operation === 'tools/list');
    await new Promise((resolve, reject) => router.http.once('error', reject).listen(port, '127.0.0.1', resolve));
    await app.wait('connected');
    assert.equal(router.starts, 2);
    assert.equal(router.lists, 2);
    assert.deepEqual(router.calls, []);
    if (operation === 'tools/list') {
      assert.deepEqual([refused, await catalogSnapshot(app)], [
        { tools: ['increment'], catalogStale: true, staleCatalogs: 1, headerStaleCatalogs: 1 },
        { tools: ['increment'], catalogStale: false, staleCatalogs: 0, headerStaleCatalogs: 0 },
      ]);
    }
  });
}

test('a failed list on reconnect, not call expiry itself, marks the retained catalog stale', async t => {
  const dir = project(t);
  const router = await httpRouter(t, { expire: true, list(n) {
    if (n === 2) return { error: { code: -32603, message: 'catalog unavailable on reconnect' } };
    return page(n === 1 ? 'increment' : 'replacement');
  } });
  writeConfig(dir, { url: router.url });
  const app = mount(t, [dir], { defaultToolLoading: 'eager', rescanIntervalMs: 60000 });
  await app.wait('connected');
  const tool = app.agents[0].definitions.get('mcp__example__increment');
  await assert.rejects(tool.execute({}, {}), /outcome unknown/);
  assert.equal((await app.server()).status, 'reconnecting');
  const lost = await catalogSnapshot(app);
  assert.match((await app.wait('failed')).error, /catalog unavailable on reconnect/);
  const failed = await catalogSnapshot(app);
  await app.wait('connected');
  assert.deepEqual([router.starts, router.lists, router.calls], [3, 3, ['increment']]);
  assert.deepEqual([lost, failed, await catalogSnapshot(app)], [
    { tools: ['increment'], catalogStale: false, staleCatalogs: 0, headerStaleCatalogs: 0 },
    { tools: ['increment'], catalogStale: true, staleCatalogs: 1, headerStaleCatalogs: 1 },
    { tools: ['replacement'], catalogStale: false, staleCatalogs: 0, headerStaleCatalogs: 0 },
  ]);
});

test('idle release interrupts a refresh without losing the stale warning or waking on status',
  { timeout: 25000 }, async t => {
    const dir = project(t);
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const router = await httpRouter(t, { async list(n) {
      if (n === 2) {
        started.resolve();
        await release.promise;
        return page('late');
      }
      return page(n === 1 ? 'original' : 'recovered');
    } });
    t.after(() => release.resolve());
    writeConfig(dir, { url: router.url });
    const app = mount(t, [dir], { idleReleaseMs: 10000, rescanIntervalMs: 1000 });
    const initial = await app.wait('connected');
    const [refresh] = await Promise.all([app.status('?retryFailed=1'), started.promise]);
    assert.equal(refresh.ok, true);
    const sleeping = await until(async () => {
      const server = await app.server();
      return server.status === 'sleeping' && server;
    }, 'idle release while refreshing', 15000);
    assert.equal(sleeping.lastUsedAt, initial.lastUsedAt);
    assert.ok(sleeping.sleepingSince >= initial.lastUsedAt + 10000);
    release.resolve();
    const cached = await catalogSnapshot(app, '?retryFailed=1');
    assert.equal((await app.server()).status, 'sleeping');
    assert.deepEqual([router.starts, router.lists], [1, 2]);
    await app.agents[0].definitions.get(loader).execute({ tools: ['recovered'] }, {});
    assert.equal((await app.server()).status, 'connected');
    assert.deepEqual([router.starts, router.lists, router.calls], [2, 3, []]);
    assert.deepEqual([cached, await catalogSnapshot(app)], [
      { tools: ['original'], catalogStale: true, staleCatalogs: 1, headerStaleCatalogs: 1 },
      { tools: ['recovered'], catalogStale: false, staleCatalogs: 0, headerStaleCatalogs: 0 },
    ]);
  });

test('manual refresh after a slow list returned in the background queues one later read for the pool',
  { timeout: 15000 }, async t => {
    const dir = project(t);
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const router = await httpRouter(t, { async list(n) {
      if (n === 2) {
        started.resolve();
        await release.promise;
      }
      return page(n <= 2 ? 'original' : 'current');
    } });
    t.after(() => release.resolve());
    writeConfig(dir, { url: router.url });
    const app = mount(t, [dir, dir]);
    await app.wait('connected');
    const tools = app.agents[0].definitions;
    await tools.get(loader).execute({ tools: ['original'] }, {});
    const old = tools.get('mcp__example__original');
    const retry = id => app.status(`?sessionId=${id}&retryFailed=1`);
    // Two sessions see the same slow snapshot. The router changes after it was taken.
    const [first, peer] = await Promise.all([retry(0), retry(1), started.promise]);
    for (const result of [first, peer]) assert.equal(result.sessions[0].servers[0].tools[0].rawName, 'original');
    assert.equal(router.lists, 2);
    const [later, alsoLater] = await Promise.all([retry(0), retry(1)]);
    assert.ok(later.ok && alsoLater.ok);
    assert.equal(router.lists, 2);
    release.resolve();
    await until(() => router.lists === 3, 'one trailing read after a second explicit refresh');
    await until(() => !tools.has('mcp__example__original'), 'registration revoked by the later response');
    await assert.rejects(old.execute({}, {}), /request not sent/);
    assert.deepEqual((await app.status()).sessions.map(s => s.servers[0].tools[0].rawName), ['current', 'current']);
    assert.deepEqual([router.starts, router.lists, router.calls], [1, 3, []]);
  });

test('concurrent manual requests share one foreground read across sessions', async t => {
  const dir = project(t);
  const router = await httpRouter(t, { list: n => page(n === 1 ? 'old' : 'new') });
  writeConfig(dir, { url: router.url });
  const app = mount(t, [dir, dir]);
  assert.equal((await app.wait('connected')).tools[0].rawName, 'old');
  const results = await Promise.all([0, 1].map(i => app.status(`?sessionId=${i}&retryFailed=1`)));
  assert.deepEqual(results.map(r => r.sessions[0].servers[0].tools[0].rawName), ['new', 'new']);
  assert.deepEqual([router.starts, router.lists, router.calls], [1, 2, []]);
});

test('a draining HTTP generation cannot consume the new session’s queued catalog refresh',
  { timeout: 15000 }, async t => {
    const dir = project(t);
    const slow = Promise.withResolvers(), reply = Promise.withResolvers();
    const stale = Promise.withResolvers(), releaseOld = Promise.withResolvers(), releaseNew = Promise.withResolvers();
    const success = { content: [{ type: 'text', text: 'accepted' }] };
    const router = await httpRouter(t, {
      async list(n) {
        if (n === 1) return { result: { tools: ['slow', 'expire'].map(name => ({ name, inputSchema: { type: 'object' } })) } };
        if (n === 2) {
          stale.resolve();
          await releaseOld.promise;
          return page('late');
        }
        if (n === 3) return page('live');
        if (n === 4) {
          await releaseNew.promise;
          return page('intermediate');
        }
        return page('current');
      },
      async call(name) {
        if (name === 'expire') return { status: 404 };
        slow.resolve();
        await reply.promise;
        return { result: success };
      },
    });
    t.after(() => { releaseOld.resolve(); releaseNew.resolve(); reply.resolve(); });
    // Observe the real SDK promises so the late response is processed first.
    const reads = t.mock.method(Client.prototype, 'listTools');
    writeConfig(dir, { url: router.url });
    const app = mount(t, [dir, dir], { defaultToolLoading: 'eager', rescanIntervalMs: 60000 });
    await app.wait('connected');
    const invoke = (i, tool) => app.agents[i].definitions.get(`mcp__example__${tool}`).execute({}, {});
    const refresh = () => app.status('?sessionId=1&retryFailed=1');
    const accepted = Promise.allSettled([invoke(0, 'slow')]);
    await slow.promise;
    const first = refresh();
    await stale.promise;
    const oldRead = reads.mock.calls[1].result;
    await assert.rejects(invoke(1, 'expire'), /outcome unknown/);
    assert.equal((await app.wait('connected')).tools[0].rawName, 'live');
    await first;
    await refresh();
    await refresh();
    assert.equal(router.lists, 4);
    releaseOld.resolve();
    await Promise.allSettled([oldRead]);
    releaseNew.resolve();
    await until(async () => (await app.server()).tools[0]?.rawName !== 'live', 'catalog handoff');
    reply.resolve();
    assert.deepEqual(await accepted, [{ status: 'fulfilled', value: success }]);
    assert.deepEqual(router.calls, ['slow', 'expire']);
    assert.equal(router.starts, 2);
    assert.deepEqual(reads.mock.calls.map(c => c.this === reads.mock.calls[0].this ? 'old' : 'new'),
      ['old', 'old', 'new', 'new', 'new']);
    assert.deepEqual((await app.status()).sessions.map(s => s.servers[0].tools.map(tool => tool.rawName)),
      [['current'], ['current']]);
  });
