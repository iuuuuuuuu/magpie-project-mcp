import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { config, holdConfigReads, httpRouter, mount, project, statusClient, writeConfig, writeServers } from './support.mjs';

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

test('configuration failures keep their original messages and identify only local causes for translation', async t => {
  const dir = project(t);
  writeServers(dir, {
    env: { url: 'http://127.0.0.1:1/mcp/private-marker', env_vars: ['EXAMPLE_VAR'] },
    missing: {},
    invalid: { url: 'http://[invalid' },
  });
  const app = mount(t, [dir]);
  const client = statusClient(app);
  for (const id of ['0', 'preview', '']) {
    const data = await client.read(id);
    assert.equal(data.pools, 0);
    assert.doesNotMatch(JSON.stringify(data), /private-marker|EXAMPLE_VAR/);
    const [session] = data.sessions;
    assert.equal(!!session.preview, id === 'preview');
    assert.equal(session.summary.failedServers, 3);
    assert.deepEqual(session.servers.map(s => [s.serverName, s.status, s.errorCode, s.error]), [
      ['env', 'failed', 'hostEnvironment', 'Project MCP cannot import credentials or variables from the host environment.'],
      ['invalid', 'failed', 'invalidConfig', 'Invalid project MCP server configuration.'],
      ['missing', 'failed', 'missingTarget', 'Expected a command or an HTTP URL.'],
    ]);
  }
});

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
    assert.ok(!('errorCode' in server));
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
  for (const result of [full, compact, summary]) {
    assert.deepEqual(result.sessions.map(s => s.sessionId), ['0', '1', '2', '3', '4', '5']);
  }
  for (const { sessions } of [full, compact]) {
    for (const { servers } of sessions.slice(4)) {
      assert.equal(servers.length, 1);
      assert.deepEqual(servers[0].tools, []);
      assert.ok(!('catalogIndex' in servers[0]) && !('loadedNames' in servers[0]));
    }
  }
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

for (const switchTo of ['agent', 'workspace', 'manual refresh']) {
  test(`a late cold directory cannot undo a newer ${switchTo}`, async t => {
    const a = await source(t, 'old', 1), b = await source(t, 'new', 1);
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    let cwd = a.dir, reads = 0, releases = 0;
    const app = mount(t, [], {}, {
      sessionQuery: { async observeSession(id) {
        const data = { cwd };
        if (++reads === 1) {
          started.resolve();
          await resume.promise;
        }
        return { data, [Symbol.dispose]() { releases++; } };
      } },
      sessionProjections: { getProjections: data => ({ values: { workingDirectory: data.cwd } }) },
    });
    t.after(() => resume.resolve());
    const query = '?sessionId=shared';
    const first = app.status(query);
    await started.promise;
    cwd = b.dir;
    const live = switchTo === 'agent';
    if (switchTo === 'manual refresh') {
      assert.equal((await app.status(query + '&retryFailed=1')).sessions[0].cwd, b.dir);
    } else {
      app.events['session/event']({ id: 'shared' }, { type: 'workspace-root/change' });
      if (live) {
        await app.join('shared', cwd);
        await app.wait('connected', 'shared');
      }
    }
    resume.resolve();
    const [latest] = (await first).sessions;
    assert.equal(latest.cwd, b.dir);
    assert.equal(latest.preview, live ? undefined : true);
    assert.equal(latest.servers[0].status, live ? 'connected' : 'inactive');
    if (live) app.events['agent/disposed']({ agent: { id: 'shared' } });
    const after = await app.status(query);
    assert.equal(after.sessions[0].cwd, b.dir);
    assert.equal(after.sessions[0].preview, true);
    assert.equal(after.pools, 0);
    assert.deepEqual([reads, releases], [2, 2]);
    assert.deepEqual([a.router.starts, b.router.starts], [0, live ? 1 : 0]);
    assert.deepEqual([a.router.calls, b.router.calls], [[], []]);
  });
}

for (const broken of [false, true]) {
  test(`a late ${broken ? 'broken' : 'valid'} cold config read cannot undo a workspace switch`, async t => {
    const a = await source(t, 'old', 1), b = await source(t, 'new', 1);
    if (broken) fs.writeFileSync(config(a.dir), '{');
    const released = [];
    let cwd = a.dir;
    const app = mount(t, [], {}, {
      sessionQuery: { async observeSession() {
        const data = { cwd };
        return { data, [Symbol.dispose]() { released.push(data.cwd); } };
      } },
      sessionProjections: { getProjections: data => ({ values: { workingDirectory: data.cwd } }) },
    });
    // Hold real bytes after directory resolution, before either parsing outcome.
    const io = holdConfigReads(t, a.dir);
    const query = '?sessionId=shared', first = app.status(query);
    let newer, late;
    try {
      assert.equal(await Promise.race([io.wait(0).then(() => true), first]), true, 'expected to read the old config');
      assert.deepEqual(released, [a.dir]);
      cwd = b.dir;
      app.events['session/event']({ id: 'shared' }, { type: 'workspace-root/change' });
      newer = await app.status(query);
    } finally {
      await io.finish([first]);
      late = await first;
    }
    assert.deepEqual(io.reads, [config(a.dir)]);
    for (const result of [newer, late, await app.status(query)]) {
      assert.equal(result.ok, true, result.code);
      assert.equal(result.pools, 0);
      const [session] = result.sessions;
      assert.equal(session.preview, true);
      assert.equal(session.configError, undefined);
      assert.equal(session.cwd, b.dir);
      assert.deepEqual(session.servers.map(s => [s.sourceFile, s.status]), [[config(b.dir), 'inactive']]);
    }
    for (const { router } of [a, b]) {
      assert.equal(router.starts, 0);
      assert.equal(router.lists, 0);
      assert.deepEqual(router.calls, []);
    }
  });
}

test('a manual preview cannot re-list an active pool joined before the preview returns', async t => {
  const dir = project(t);
  const router = await httpRouter(t, { list: n => ({
    result: { tools: n === 1 ? [{ name: 'echo', inputSchema: { type: 'object' } }] : [] },
  }) });
  writeConfig(dir, { url: router.url });
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const app = mount(t, [dir], {}, {
    sessionPersistence: { async stat() {
      started.resolve();
      await resume.promise;
      return { header: { cwd: dir } };
    } },
  });
  t.after(() => resume.resolve());
  await app.wait('connected');
  const tools = app.agents[0].definitions;
  await tools.get('mcp__example__load_tools').execute({ tools: ['echo'] }, {});
  const selected = tools.get('mcp__example__echo');
  assert.ok(selected);
  const refresh = () => app.status('?sessionId=cold&retryFailed=1');
  const preview = refresh();
  await started.promise;
  await app.join('cold', dir);
  resume.resolve();
  const [active] = (await preview).sessions;
  assert.equal(active.preview, undefined);
  assert.equal(active.servers[0].sharedSubscribers, 2);
  assert.equal(router.lists, 1);
  assert.equal(tools.get('mcp__example__echo'), selected);
  // Only a new refresh of the live session can adopt the changed catalog.
  await refresh();
  assert.equal(router.lists, 2);
  assert.ok(!tools.has('mcp__example__echo'));
  assert.equal(router.starts, 1);
  assert.deepEqual(router.calls, []);
});

for (const rejoin of [false, true]) {
  test(`scoped refresh follows a session ${rejoin ? 'recreated' : 'closed'} during a catalog read`, async t => {
    const old = project(t), current = await source(t, 'current', 1);
    const started = Promise.withResolvers(), resume = Promise.withResolvers();
    const router = await httpRouter(t, { async list(n) {
      if (n === 2) {
        started.resolve(true);
        await resume.promise;
      }
      return { result: { tools: [{ name: 'old', inputSchema: { type: 'object' } }] } };
    } });
    t.after(() => resume.resolve());
    writeConfig(old, { url: router.url });
    // The other subscriber keeps the pending list alive after session 0 exits.
    const app = mount(t, [old, old, current.dir], {}, {
      sessionPersistence: { stat: async () => ({ header: { cwd: current.dir } }) },
    });
    await Promise.all([app.wait('connected'), app.wait('connected', 2)]);
    const pending = app.status('?sessionId=0&retryFailed=1');
    try {
      assert.equal(await Promise.race([started.promise, pending]), true);
      app.dispose(0);
      if (rejoin) await app.join('0', current.dir);
    } finally {
      resume.resolve();
    }
    const reply = await pending;
    assert.equal(reply.ok, true);
    assert.equal(reply.sessions.length, 1);
    const [session] = reply.sessions;
    assert.equal(session.sessionId, '0');
    assert.equal(session.cwd, current.dir);
    assert.equal(session.preview, rejoin ? undefined : true);
    assert.equal(reply.connections.connected, rejoin ? 1 : 0);
    assert.equal(session.servers[0].sharedSubscribers, rejoin ? 2 : 1);
    assert.deepEqual(session.servers[0].tools, current.rows);
    assert.deepEqual([router.starts, router.lists, router.calls], [1, 2, []]);
    assert.deepEqual([current.router.starts, current.router.lists, current.router.calls], [1, 1, []]);
  });
}
