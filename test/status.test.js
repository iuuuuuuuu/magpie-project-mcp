import test from 'node:test';
import assert from 'node:assert/strict';
import { httpRouter, mount, project, statusClient, writeConfig } from './support.mjs';

async function source(t, label, count = 48) {
  const dir = project(t);
  const tools = Array.from({ length: count }, (_, i) => {
    const name = `tool_${String(i + 1).padStart(2, '0')}`;
    return { name, description: `${label}: ${name}`.padEnd(160, '.'), inputSchema: { type: 'object' } };
  });
  // The MCP list is deliberately not in display order.
  const router = await httpRouter(t, { list: () => ({ result: { tools: tools.toReversed() } }) });
  writeConfig(dir, { url: router.url });
  const rows = tools.map(({ name, description }) => ({
    rawName: name, fullName: `mcp__example__${name}`, description, loaded: false,
  }));
  return { dir, router, rows };
}

test('compact all-session status shares a catalog, not per-session registrations', async t => {
  const shared = await source(t, 'shared');
  const other = await source(t, 'independent');
  const app = mount(t, [...Array(32).fill(shared.dir), other.dir]);
  await Promise.all([app.wait('connected'), app.wait('connected', 32)]);
  const last = shared.rows.at(-1);
  await app.agents[0].definitions.get('mcp__example__load_tools').execute({ tools: [last.rawName] }, {});

  const full = await app.status();
  const compact = await app.status('?compact=1');
  for (const result of [full, compact]) {
    assert.equal(result.ok, true);
    assert.equal(result.pools, 2);
    assert.deepEqual(result.connections, { connected: 2, sleeping: 0 });
    assert.equal(result.sessions.length, 33);
  }
  assert.ok(!('catalogs' in full));
  const loadedFirst = [{ ...last, loaded: true }, ...shared.rows.slice(0, -1)];
  for (const [i, session] of full.sessions.entries()) {
    const [server] = session.servers;
    assert.equal(session.sessionId, String(i));
    assert.equal(session.summary.totalTools, 48);
    assert.equal(session.summary.loadedTools, i === 0 ? 1 : 0);
    assert.equal(server.loadedToolCount, session.summary.loadedTools);
    assert.equal(server.sharedSubscribers, i === 32 ? 1 : 32);
    assert.ok(!('catalogIndex' in server) && !('loadedNames' in server));
    assert.deepEqual(server.tools, i === 32 ? other.rows : i === 0 ? loadedFirst : shared.rows);
  }
  for (const { router } of [shared, other]) {
    assert.equal(router.starts, 1);
    assert.equal(router.lists, 1);
    assert.deepEqual(router.calls, []);
  }
  const before = Buffer.byteLength(JSON.stringify(full));
  const after = Buffer.byteLength(JSON.stringify(compact));
  t.diagnostic(`32 shared sessions + 1 independent: ${before} -> ${after} JSON bytes`);
  assert.ok(after < before / 3, 'shared catalogs should reduce the response by at least two thirds');
  assert.deepEqual(compact.catalogs, [shared.rows]);
  assert.deepEqual(compact.sessions[32], full.sessions[32]);
  for (const [i, session] of full.sessions.slice(0, 32).entries()) {
    const { tools, ...server } = session.servers[0];
    assert.deepEqual(compact.sessions[i], { ...session, servers: [
      { ...server, catalogIndex: 0, loadedNames: i === 0 ? [last.rawName] : [] },
    ] });
  }
});

test('compact status isolates same-named pools and leaves empty, scoped and summary views inline', async t => {
  const a = await source(t, 'first', 2);
  const b = await source(t, 'second', 2);
  const empty = await source(t, 'empty', 0);
  const app = mount(t, [a.dir, a.dir, b.dir, b.dir, empty.dir, empty.dir]);
  await Promise.all([0, 2, 4].map(i => app.wait('connected', i)));
  const full = await app.status();
  const single = await app.status('?sessionId=0&compact=1');
  const preview = await app.status('?sessionId=cold&compact=1');
  const summary = await app.status('?summary=1&compact=1');
  for (const result of [single, preview, summary]) {
    assert.equal(result.ok, true);
    assert.ok(!('catalogs' in result));
  }
  assert.deepEqual(single.sessions, [full.sessions[0]]);
  assert.equal(preview.sessions[0].preview, true);
  assert.deepEqual(preview.connections, { connected: 0, sleeping: 0 });
  assert.deepEqual(preview.sessions[0].servers[0].tools, a.rows);
  assert.ok(summary.sessions.every(s => !('servers' in s)));
  assert.deepEqual(summary.sessions.map(s => s.summary), full.sessions.map(s => s.summary));

  const compact = await app.status('?compact=1');
  assert.deepEqual(compact.connections, { connected: 3, sleeping: 0 });
  assert.deepEqual(compact.sessions.slice(4), full.sessions.slice(4));
  assert.ok(Array.isArray(compact.catalogs));
  assert.equal(compact.catalogs.length, 2);
  for (const [i, source] of [a, a, b, b].entries()) {
    const [server] = compact.sessions[i].servers;
    assert.deepEqual(compact.catalogs[server.catalogIndex], source.rows);
  }
});

test('fetchStatus requests compact all-session details and restores the full response after refresh', async t => {
  const dir = project(t);
  const router = await httpRouter(t, { list(n) {
    const names = ['zeta', n === 1 ? 'gamma' : 'delta', 'beta', 'alpha'];
    return { result: { tools: names.map(name => ({ name, description: `v${n} ${name}`, inputSchema: { type: 'object' } })) } };
  } });
  writeConfig(dir, { url: router.url });
  const app = mount(t, [dir, dir]);
  await app.wait('connected');
  for (const [i, tools] of [['zeta', 'gamma'], ['beta']].entries()) {
    await app.agents[i].definitions.get('mcp__example__load_tools').execute({ tools }, {});
  }

  const client = statusClient(app);
  const snapshot = ({ generatedAt, ...data }) => data;
  const read = async (...args) => snapshot(await client.read(...args));
  const loaded = data => data.sessions.map(s => s.servers[0].tools.filter(t => t.loaded).map(t => t.rawName));
  const initial = await read();
  assert.deepEqual(initial, snapshot(await app.status()));
  assert.deepEqual(loaded(initial), [['gamma', 'zeta'], ['beta']]);
  assert.deepEqual(await read('0'), snapshot(await app.status('?sessionId=0')));
  assert.deepEqual(await read('', false, true), snapshot(await app.status('?summary=1')));
  assert.deepEqual(await read('1', false, true), snapshot(await app.status('?sessionId=1&summary=1')));

  const refreshed = await read('', true);
  assert.deepEqual(refreshed, snapshot(await app.status()));
  assert.deepEqual(loaded(refreshed), [['zeta'], ['beta']]);
  assert.deepEqual(refreshed.sessions[0].servers[0].tools.map(t => t.description),
    ['v2 zeta', 'v2 alpha', 'v2 beta', 'v2 delta']);
  client.legacy = true;
  assert.deepEqual(await read(), refreshed);
  assert.equal(router.lists, 2);
  assert.deepEqual(router.calls, []);
  assert.deepEqual(client.requests, [
    [{ compact: '1' }, 1], [{ sessionId: '0' }, 0], [{ summary: '1' }, 0],
    [{ sessionId: '1', summary: '1' }, 0], [{ retryFailed: '1', compact: '1' }, 1], [{ compact: '1' }, 0],
  ]);
});
