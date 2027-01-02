import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { counter, httpRouter, mount, project, until, writeConfig } from './support.mjs';

const increment = 'mcp__example__increment';
const loader = 'mcp__example__load_tools';

function assertNotDispatched(dir, attempt) {
  assert.deepEqual({ status: attempt.status, sent: fs.existsSync(path.join(dir, 'count')) },
    { status: 'rejected', sent: false });
  assert.doesNotMatch(attempt.reason.message, /outcome unknown/i);
}

test('waking a sleeping pool cannot dispatch a tool withdrawn on reconnect', async (t) => {
  const dir = project(t);
  writeConfig(dir, counter(dir, 'changing'));
  const app = mount(t, [dir], { idleReleaseMs: 10000, rescanIntervalMs: 1000 });
  await app.wait('connected');
  const tools = app.agents[0].definitions;
  await tools.get(loader).execute({ tools: ['increment'] }, {});
  const old = tools.get(increment);
  await until(async () => (await app.server()).status === 'sleeping', 'idle release', 15000);

  // The old call itself triggers discovery. The fixture accepts any tools/call, even a stale name.
  const [wake] = await Promise.allSettled([old.execute({}, {})]);
  const awake = await app.wait('connected');
  assert.deepEqual(awake.tools.map(tool => tool.rawName), ['replacement']);
  assert.equal(awake.loadedToolCount, 0);
  assert.equal(tools.has(increment), false);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 2);
  assert.equal(fs.statSync(path.join(dir, 'lists')).size, 2);
  assertNotDispatched(dir, wake);
  const [revoked] = await Promise.allSettled([old.execute({}, {})]);
  assertNotDispatched(dir, revoked);

  await tools.get(loader).execute({ tools: ['replacement'] }, {});
  const result = await tools.get('mcp__example__replacement').execute({}, {});
  assert.equal(result.content[0].text, '1');
  assert.equal(fs.statSync(path.join(dir, 'count')).size, 1);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 2);
  assert.equal(fs.statSync(path.join(dir, 'lists')).size, 2);
});

test('disposing one subscriber revokes its captured tool but not the other subscriber’s tool', async (t) => {
  const dir = project(t);
  writeConfig(dir, counter(dir));
  const app = mount(t, [dir, dir], { defaultToolLoading: 'eager' });
  assert.equal((await app.wait('connected')).sharedSubscribers, 2);
  const [old, active] = app.agents.map(agent => agent.definitions.get(increment));
  app.dispose(0);
  assert.equal(app.agents[0].definitions.size, 0);
  assert.equal((await app.server(1)).sharedSubscribers, 1);
  const [revoked] = await Promise.allSettled([old.execute({}, {})]);
  assertNotDispatched(dir, revoked);
  const result = await active.execute({}, {});
  assert.equal(result.content[0].text, '1');
  assert.equal(fs.statSync(path.join(dir, 'count')).size, 1);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
});

test('loads cancelled before or while awaiting the shared connection register nothing', async (t) => {
  const dir = project(t);
  writeConfig(dir, counter(dir));
  const app = mount(t, [dir, dir]);
  await app.status(); // The loaders are available before the first tools/list completes.
  const pending = new AbortController();
  const signals = [AbortSignal.abort(new Error('Cancelled')), pending.signal];
  const loads = app.agents.map(({ definitions }, i) =>
    definitions.get(loader).execute({ tools: ['increment'] }, { signal: signals[i] }));
  pending.abort(new Error('Cancelled'));
  const attempts = await Promise.allSettled(loads);
  await app.wait('connected');
  assert.deepEqual((await app.status()).sessions.map(s => s.summary.loadedTools), [0, 0]);
  for (const [i, attempt] of attempts.entries()) {
    assert.equal(app.agents[i].definitions.has(increment), false);
    assertNotDispatched(dir, attempt);
  }
  const tools = app.agents[0].definitions;
  await tools.get(loader).execute({ tools: ['increment'] }, {});
  assert.equal(tools.has(increment), true);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
});

test('an HTTP tool RPC error mentioning fetch failure leaves the concurrent call connected', { timeout: 15000 }, async (t) => {
  const dir = project(t);
  const received = Promise.withResolvers(), release = Promise.withResolvers();
  const rpcError = { code: -32603, message: 'upstream fetch failed' };
  const success = { content: [{ type: 'text', text: 'completed' }] };
  const router = await httpRouter(t, {
    names: ['slow', 'fail'],
    async call(name) {
      if (name === 'fail') return { error: rpcError };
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

  // Hold the first reply until the second caller has received its JSON-RPC error.
  const [slow, failed] = await Promise.allSettled([
    app.agents[0].definitions.get('mcp__example__slow').execute({}, {}),
    received.promise.then(() => app.agents[1].definitions.get('mcp__example__fail').execute({}, {}))
      .finally(release.resolve),
  ]);
  const after = await app.wait('connected');
  const { starts, calls } = router;
  assert.deepEqual({ starts, calls, slow: slow.status, error: failed.reason?.message },
    { starts: 1, calls: ['slow', 'fail'], slow: 'fulfilled', error: rpcError.message });
  assert.deepEqual(slow.value, success);
  assert.equal(failed.status, 'rejected');
  assert.equal(failed.reason.code, rpcError.code);
  assert.equal(after.connectedAt, initial.connectedAt);
});

test('a cancelled loader returns its reason while another session is still waiting for discovery',
  { timeout: 12000 }, async t => {
    const dir = project(t);
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const router = await httpRouter(t, {
      async list() {
        started.resolve();
        await release.promise;
        return { result: { tools: [{ name: 'increment', inputSchema: { type: 'object' } }] } };
      },
    });
    t.after(() => release.resolve());
    writeConfig(dir, { url: router.url });
    const app = mount(t, [dir, dir]);
    await started.promise;
    const cancelled = new AbortController();
    const reason = new Error('No longer needed');
    const load = (i, signal) => app.agents[i].definitions.get(loader).execute({ tools: ['increment'] }, { signal });
    const first = Promise.allSettled([load(0, cancelled.signal)]);
    const second = load(1);
    cancelled.abort(reason);
    try {
      const result = await Promise.race([first, setImmediate()]);
      assert.equal(result?.[0].reason, reason);
    } finally {
      release.resolve();
      await second;
    }
    assert.deepEqual((await app.status()).sessions.map(s => s.summary.loadedTools), [0, 1]);
    assert.equal(router.starts, 1);
    assert.equal(router.lists, 1);
  });

test('disposing the last subscriber during wake reports that the request was not sent',
  { timeout: 25000 }, async t => {
    const dir = project(t);
    const waking = Promise.withResolvers(), release = Promise.withResolvers();
    const router = await httpRouter(t, {
      async list(n) {
        if (n === 2) {
          waking.resolve();
          await release.promise;
        }
        return { result: { tools: [{ name: 'increment', inputSchema: { type: 'object' } }] } };
      },
    });
    t.after(() => release.resolve());
    writeConfig(dir, { url: router.url });
    const app = mount(t, [dir], { idleReleaseMs: 10000, rescanIntervalMs: 1000 });
    await app.wait('connected');
    const tools = app.agents[0].definitions;
    await tools.get(loader).execute({ tools: ['increment'] }, {});
    const tool = tools.get(increment);
    await until(async () => (await app.server()).status === 'sleeping', 'idle release', 15000);

    const caller = new AbortController();
    const reason = new Error('No longer needed');
    const calls = Promise.allSettled([tool.execute({}, {}), tool.execute({}, { signal: caller.signal })]);
    await waking.promise;
    caller.abort(reason);
    app.dispose(0);
    release.resolve();
    const [revoked, cancelled] = await calls;
    await until(() => app.released.size, 'pool release');
    assert.equal((await app.status()).pools, 0);
    assert.equal(router.starts, 2);
    assert.equal(router.lists, 2);
    assert.deepEqual(router.calls, []);
    assert.equal(cancelled.status, 'rejected');
    assert.equal(cancelled.reason, reason);
    assert.equal(revoked.status, 'rejected');
    assert.match(revoked.reason.message, /request not sent/i);
    assert.doesNotMatch(revoked.reason.message, /outcome unknown/i);
  });
