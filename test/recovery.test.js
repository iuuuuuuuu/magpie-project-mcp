import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { counter, httpRouter, mount, project, until, writeConfig } from './support.mjs';

// Only advance the retry and sweep clocks between completed transport operations.
async function observe(app, ready) {
  const deadline = AbortSignal.timeout(8000); // Date.now() is frozen while real I/O settles.
  return until(async () => {
    deadline.throwIfAborted();
    const server = await app.server();
    return server && ready(server) && server;
  }, 'pool state');
}

test('stable HTTP recovery keeps the idle deadline and a call wakes the pool', { timeout: 15000 }, async t => {
  const dir = project(t);
  const router = await httpRouter(t, { list(n) {
    if (n === 2 || n === 4) return { status: 404 };
    return { result: { tools: [{ name: 'increment', inputSchema: { type: 'object' } }] } };
  } });
  writeConfig(dir, { url: router.url });
  const clock = t.mock.timers;
  // Undici can still clear a socket timer after this test hands off to the
  // next clock. Leave HTTP timeouts and both one-second retries real.
  clock.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const app = mount(t, [dir, dir], { idleReleaseMs: 60000, rescanIntervalMs: 10000 });
  const initial = await observe(app, s => s.status === 'connected');
  assert.equal(initial.sharedSubscribers, 2);
  const tools = app.agents[0].definitions;
  await tools.get('mcp__example__load_tools').execute({ tools: ['increment'] }, {});
  const tool = tools.get('mcp__example__increment');
  const { lastUsedAt } = await app.server();

  // The second outage follows more than 30 seconds of uptime, so it gets a fresh 1 s retry.
  for (const elapsed of [8000, 50000]) {
    clock.tick(lastUsedAt + elapsed - Date.now());
    await app.status('?sessionId=1&retryFailed=1');
    const lost = await observe(app, s => s.nextRetryAtMs);
    assert.equal(lost.nextRetryAtMs, Date.now() + 1000);
    clock.tick(1000);
    const restored = await observe(app, s => s.status === 'connected');
    assert.equal(restored.connectedAt, Date.now());
  }
  clock.tick(lastUsedAt + 60000 - Date.now());
  const idle = await app.status();
  assert.deepEqual([router.starts, router.lists, router.calls], [3, 5, []]);
  assert.deepEqual(idle.sessions.map(({ servers: [s] }) => [s.status, s.lastUsedAt, s.loadedToolCount]), [
    ['sleeping', lastUsedAt, 1], ['sleeping', lastUsedAt, 0],
  ]);
  assert.equal((await tool.execute({}, {})).content[0].text, 'increment');
  assert.deepEqual([router.starts, router.lists, router.calls], [4, 6, ['increment']]);
  assert.equal((await app.server()).lastUsedAt, Date.now());
});

test('exits after discovery back off and then switch to periodic retries', { timeout: 15000 }, async t => {
  const dir = project(t);
  writeConfig(dir, counter(dir, 'crash-after-list'));
  const clock = t.mock.timers;
  clock.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  const app = mount(t, [dir, dir], { defaultToolLoading: 'eager', rescanIntervalMs: 1000, failedRetryMs: 60000 });
  const counts = () => ['starts', 'lists'].map(file => fs.statSync(path.join(dir, file)).size);

  for (const [i, delay] of [1000, 2000, 4000, 8000, 16000, 30000].entries()) {
    const lost = await observe(app, s => s.nextRetryAtMs);
    assert.equal(lost.sharedSubscribers, 2);
    assert.equal(lost.toolCount, 1);
    assert.equal(lost.connectedAt, Date.now());
    assert.equal(lost.nextRetryAtMs, Date.now() + delay);
    clock.tick(delay - 1);
    assert.equal((await app.server()).nextRetryAtMs, lost.nextRetryAtMs);
    assert.deepEqual(counts(), [i + 1, i + 1]);
    clock.tick(1);
  }

  const exhausted = () => observe(app, s => s.connectedAt === Date.now() && s.status === 'failed');
  assert.equal((await exhausted()).nextRetryAtMs, 0);
  clock.tick(59000);
  assert.equal((await app.server()).status, 'failed');
  assert.deepEqual(counts(), [7, 7]);
  clock.tick(1000);
  assert.equal((await exhausted()).nextRetryAtMs, 0);
  assert.deepEqual(counts(), [8, 8]);
  assert.equal(fs.existsSync(path.join(dir, 'count')), false);
});

test('an idle on-demand pool cancels pending retries and can be loaded again', { timeout: 15000 }, async t => {
  const dir = project(t);
  writeConfig(dir, counter(dir, 'crash-after-list'));
  const clock = t.mock.timers;
  clock.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  const app = mount(t, [dir, dir], { idleReleaseMs: 10000, rescanIntervalMs: 1000 });
  const count = () => fs.statSync(path.join(dir, 'starts')).size;
  for (const delay of [1000, 2000, 4000]) {
    const lost = await observe(app, s => s.nextRetryAtMs);
    assert.equal(lost.nextRetryAtMs, Date.now() + delay);
    clock.tick(delay);
  }
  const waiting = await observe(app, s => s.nextRetryAtMs);
  assert.equal(waiting.nextRetryAtMs, Date.now() + 8000);
  assert.equal(count(), 4);
  clock.tick(3000);
  const idle = await app.status();
  assert.deepEqual(idle.sessions.map(s => [s.servers[0].status, s.servers[0].nextRetryAtMs]), [
    ['sleeping', 0], ['sleeping', 0],
  ]);
  clock.tick(60000);
  assert.equal((await app.status('?retryFailed=1')).connections.sleeping, 1);
  assert.equal(count(), 4);
  const loader = app.agents[0].definitions.get('mcp__example__load_tools');
  await loader.execute({ tools: ['increment'] }, {});
  const lost = await observe(app, s => s.nextRetryAtMs);
  assert.equal(lost.nextRetryAtMs, Date.now() + 1000);
  assert.equal(lost.loadedToolCount, 1);
  assert.equal(count(), 5);
  assert.equal(fs.existsSync(path.join(dir, 'count')), false);
});

test('discovery failures and early exits consume the same recovery budget', { timeout: 15000 }, async t => {
  const dir = project(t);
  writeConfig(dir, counter(dir, 'mixed-failures'));
  const clock = t.mock.timers;
  clock.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  const app = mount(t, [dir], { defaultToolLoading: 'eager', rescanIntervalMs: 1000 });
  // Every third process lists its tools then exits, the next two fail discovery.
  let connectedAt;
  for (const [i, delay] of [1000, 2000, 4000, 8000, 16000, 30000].entries()) {
    if (i % 3 === 0) connectedAt = Date.now();
    const state = await observe(app, s => s.nextRetryAtMs);
    assert.equal(state.connectedAt, connectedAt);
    assert.equal(state.status, i % 3 === 0 ? 'reconnecting' : 'failed');
    assert.equal(state.nextRetryAtMs, Date.now() + delay);
    clock.tick(delay);
  }
  const last = await observe(app, s => s.connectedAt === Date.now() && s.status === 'failed');
  assert.equal(last.nextRetryAtMs, 0);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 7);
  assert.equal(fs.statSync(path.join(dir, 'lists')).size, 3);
  assert.equal(fs.existsSync(path.join(dir, 'count')), false);
});

for (const waiter of ['none', 'loader', 'call']) {
  test(`idle sweep during slow rediscovery with ${waiter} waiting`, { timeout: 15000 }, async t => {
    const dir = project(t);
    const stalled = Promise.withResolvers(), resume = Promise.withResolvers();
    const router = await httpRouter(t, {
      async list(n) {
        if (n === 2) {
          stalled.resolve();
          await resume.promise;
        }
        return { result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] } };
      },
      call() {
        return router.calls.length === 1 ? { status: 404 } : { result: { content: [{ type: 'text', text: 'done' }] } };
      },
    });
    t.after(() => resume.resolve());
    writeConfig(dir, { url: router.url });
    const clock = t.mock.timers;
    clock.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
    const app = mount(t, [dir, dir], { idleReleaseMs: 10000, rescanIntervalMs: 1000 });
    await observe(app, s => s.status === 'connected');
    const [a, b] = app.agents.map(agent => agent.definitions);
    const load = tools => tools.get('mcp__example__load_tools').execute({ tools: ['echo'] }, {});
    await load(b);
    const call = () => b.get('mcp__example__echo').execute({}, {});
    await assert.rejects(call(), /outcome unknown/);
    await stalled.promise;
    assert.equal((await app.server()).catalogStale, undefined);
    const pending = waiter === 'loader' ? load(a) : waiter === 'call' ? call() : null;
    const result = pending && Promise.allSettled([pending]);
    clock.tick(10000);
    const swept = await app.server();
    if (waiter === 'none') {
      assert.equal(swept.status, 'sleeping');
      assert.equal(swept.catalogStale, true);
      assert.equal(swept.nextRetryAtMs, 0);
      // Do not wait for the old list before explicitly waking a new generation.
      assert.equal((await call()).content[0].text, 'done');
      resume.resolve();
    } else {
      assert.equal(swept.status, 'reconnecting');
      assert.equal(swept.inFlight, 1);
      resume.resolve();
      assert.equal((await result)[0].status, 'fulfilled');
    }
    const live = await app.server();
    assert.equal(live.status, 'connected');
    assert.equal(live.catalogStale, undefined);
    assert.equal(live.inFlight, 0);
    assert.equal(live.nextRetryAtMs, 0);
    assert.equal(a.has('mcp__example__echo'), waiter === 'loader');
    assert.equal(b.has('mcp__example__echo'), true);
    assert.deepEqual([router.starts, router.lists], waiter === 'none' ? [3, 3] : [2, 2]);
    assert.deepEqual(router.calls, waiter === 'loader' ? ['echo'] : ['echo', 'echo']);
  });
}
