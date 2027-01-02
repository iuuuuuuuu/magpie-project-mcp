import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setImmediate } from 'node:timers/promises';
import { counter, httpRouter, mount, project, writeConfig } from './support.mjs';

const query = '?sessionId=cold';

function coldPreview(t) {
  const dir = project(t);
  writeConfig(dir, counter(dir));
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const projected = [], released = [];
  let reads = 0;
  const app = mount(t, [], {}, {
    sessionQuery: { async observeSession(id, { signal }) {
      const read = ++reads;
      if (read === 1) {
        // A provider can still hand out a lease after cancellation wins the race.
        started.resolve(signal);
        await resume.promise;
      }
      return { data: { read }, header: { cwd: '' }, [Symbol.dispose]() { released.push(read); } };
    } },
    sessionProjections: { getProjections({ read }) {
      projected.push(read);
      return { values: { workingDirectory: read === 1 ? null : dir } };
    } },
  });
  t.after(() => resume.resolve());
  async function check(cancelled) {
    await setImmediate();
    assert.deepEqual({ cancelled, projected, released }, { cancelled: true, projected: [], released: [1] });
    // The late observation must not seed the directory cache. A fresh one can.
    const header = await app.status(query + '&summary=1');
    const details = await app.status(query);
    assert.equal(header.sessions[0].preview, true);
    assert.equal(header.sessions[0].summary.totalServers, 1);
    assert.equal(details.sessions[0].cwd, dir);
    assert.equal(details.sessions[0].servers[0].status, 'inactive');
    assert.equal(details.pools, 0);
    assert.deepEqual({ reads, projected, released }, { reads: 2, projected: [2], released: [1, 2] });
  }
  return { app, started: started.promise, resume: resume.resolve, check };
}

test('a cold summary timeout cancels observation and releases a late lease without projecting it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { app, started, resume, check } = coldPreview(t);
  const request = app.status(query + '&summary=1');
  const signal = await started;
  t.mock.timers.tick(4000);
  const timeout = await Promise.race([request, setImmediate()]);
  const cancelled = signal?.aborted;
  resume();
  await request;
  assert.equal(timeout?.ok, false, 'the response should not wait for the late lease');
  await check(cancelled);
});

test('closing a cold details request cancels only that observation before its lease arrives', { timeout: 8000 }, async t => {
  const { app, started, resume, check } = coldPreview(t);
  const closed = Promise.withResolvers(), handled = Promise.withResolvers();
  const server = createServer((req, res) => {
    res.once('close', closed.resolve);
    handled.resolve(app.route.handler(req, res));
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const controller = new AbortController();
  const url = `http://127.0.0.1:${server.address().port}${app.route.path}${query}`;
  const request = fetch(url, { signal: controller.signal }).then(res => res.json());
  const signal = await started;
  controller.abort();
  await assert.rejects(request, { name: 'AbortError' });
  await closed.promise;
  const cancelled = signal?.aborted;
  resume();
  await handled.promise;
  await check(cancelled);
});

test('one timed out observer cannot cancel a second ordinary read of the same cold session', async t => {
  const clock = t.mock.timers;
  clock.enable({ apis: ['setTimeout'] });
  const dir = project(t);
  writeConfig(dir, counter(dir));
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const signals = [], released = [], projected = [];
  const app = mount(t, [], {}, {
    sessionQuery: { async observeSession(id, { signal }) {
      const read = signals.push(signal);
      await (read === 1 ? first : second).promise;
      return { data: read, [Symbol.dispose]() { released.push(read); } };
    } },
    sessionProjections: { getProjections(read) {
      projected.push(read);
      return { values: { workingDirectory: dir } };
    } },
  });
  t.after(() => { first.resolve(); second.resolve(); });
  const older = app.status(query + '&summary=1');
  clock.tick(1000);
  const newer = app.status(query);
  clock.tick(3000);
  assert.equal((await older).ok, false);
  assert.deepEqual(signals.map(s => s?.aborted), [true, false]);
  second.resolve();
  assert.equal((await newer).sessions[0].cwd, dir);
  first.resolve();
  await setImmediate();
  assert.equal((await app.status(query)).sessions[0].cwd, dir);
  assert.deepEqual({ projected, released }, { projected: [2], released: [2, 1] });
  assert.equal(signals.length, 2);
});

test('a live session invalidates a previous cold fallback even without a workspace event', async t => {
  const a = project(t), b = project(t);
  let cwd = a, reads = 0;
  const app = mount(t, [], {}, {
    sessionPersistence: { async stat() { reads++; return { header: { cwd } }; } },
  });
  assert.equal((await app.status(query)).sessions[0].cwd, a);
  cwd = b;
  await app.join('cold', b);
  const [live] = (await app.status(query)).sessions;
  assert.equal(live.cwd, b);
  assert.equal(live.preview, undefined);
  app.events['agent/disposed']({ agent: { id: 'cold' } });
  const [next] = (await app.status(query)).sessions;
  assert.equal(next.preview, true);
  assert.equal(next.cwd, b);
  assert.equal(reads, 2);
});

test('a manual cold refresh cancels a pending persistence stat without starting the project server', async t => {
  const dir = project(t), router = await httpRouter(t);
  writeConfig(dir, { url: router.url });
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const cancelled = [];
  let reads = 0;
  const app = mount(t, [], {}, {
    sessionPersistence: { async stat(id, { signal } = {}) {
      if (++reads > 1) return { header: { cwd: dir } };
      signal?.addEventListener('abort', () => {
        cancelled.push(id);
        pending.reject(signal.reason);
      }, { once: true });
      started.resolve(true);
      return pending.promise;
    } },
  });
  const first = app.status(query);
  assert.equal(await Promise.race([started.promise, first]), true, 'expected a cold persistence read');
  // Even with a missing signal, finish the old read without waiting for a timeout.
  const fresh = await app.status(query + '&retryFailed=1').finally(pending.resolve);
  for (const result of [fresh, await first]) {
    assert.equal(result.ok, true, result.error);
    assert.equal(result.pools, 0);
    const [session] = result.sessions;
    assert.equal(session.preview, true);
    assert.equal(session.cwd, dir);
    assert.deepEqual(session.servers.map(s => [s.serverName, s.status]), [['example', 'inactive']]);
  }
  assert.deepEqual([router.starts, router.lists, router.calls], [0, 0, []]);
  assert.deepEqual(cancelled, ['cold']);
});
