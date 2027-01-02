import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';
import { httpRouter, mount, project, writeConfig } from './support.mjs';

// The client is a single classic script, not an ES module. Exercise its actual
// scheduler with a virtual clock, without loading or emulating the host UI.
const script = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const start = script.indexOf('function createStatusPoller(');
const end = script.indexOf('const statusPoller =', start);
assert.ok(start > 0 && end > start);

function setup(t) {
  const requests = [];
  const page = new EventTarget();
  const clock = t.mock.timers;
  clock.enable({ apis: ['setTimeout', 'Date'] });
  const makePoller = runInNewContext(`(${script.slice(start, end)})`, {
    setTimeout, clearTimeout, Date, AbortController, SyntaxError,
  });
  const poller = makePoller((key, signal, retry, summary) => {
    const request = Promise.withResolvers();
    signal.addEventListener('abort', () => request.reject(signal.reason), { once: true });
    requests.push({ key, signal, retry, summary, ...request });
    return request.promise;
  }, page);
  async function tick(ms = 0) { clock.tick(ms); await setImmediate(); }
  function hidden(value) { page.hidden = value; page.dispatchEvent(new Event('visibilitychange')); }
  return { poller, requests, tick, hidden };
}

const success = { ok: true, sessions: [{ sessionId: 'a', servers: [] }] };

test('panel and header share a single serial request, then downgrade to 5 s summaries', async (t) => {
  const { poller, requests, tick } = setup(t);
  const header = poller.subscribe('a', 5000, () => {});
  const panel = poller.subscribe('a', 3000, () => {});
  await tick(4000);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].summary, false);
  requests[0].resolve(success);
  await tick();
  await tick(2999);
  assert.equal(requests.length, 1);
  await tick(1);
  assert.equal(requests.length, 2);
  panel();
  requests[1].resolve(success);
  await tick();
  await tick(4999);
  assert.equal(requests.length, 2);
  await tick(1);
  assert.equal(requests[2].summary, true);
  header();
  assert.equal(requests[2].signal.aborted, true);
  await tick(30000);
  assert.equal(requests.length, 3);
});

test('opening details during a summary fetch waits for a full snapshot', async (t) => {
  const { poller, requests, tick } = setup(t);
  const header = poller.subscribe('a', 5000, () => {});
  await tick();
  assert.equal(requests[0].summary, true);
  let current;
  const panel = poller.subscribe('a', 3000, state => { current = state; });
  const compact = { ok: true, sessions: [{ summary: {} }] };
  requests[0].resolve(compact);
  await tick();
  assert.equal(current.loading, true);
  assert.equal(current.data, null);
  assert.equal(current.countData, compact);
  assert.equal(requests[1].summary, false);
  requests[1].resolve(success);
  await tick();
  assert.equal(current.data, success);
  panel(); header();
});

test('details retain only confirmed counts from a same-scope summary through failure and recovery', async t => {
  const { poller, requests, tick } = setup(t);
  const header = poller.subscribe('a', 5000, () => {});
  const summary = { ok: true, connections: { connected: 0, sleeping: 1 },
    sessions: [{ sessionId: 'a', summary: { sleepingServers: 1, loadedTools: 3 } }] };
  await tick();
  requests[0].resolve(summary);
  await tick();
  let state;
  const panel = poller.subscribe('a', 3000, next => { state = next; });
  assert.equal(state.data, null);
  assert.equal(state.loading, true);
  assert.equal(state.countData, summary);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].summary, false);
  requests[1].reject(new Error('offline'));
  await tick();
  assert.equal(state.error, 'loadNetwork');
  assert.equal(state.loading, false);
  assert.equal(state.data, null);
  assert.equal(state.countData, summary);
  await tick(3000);
  requests[2].resolve(success);
  await tick();
  assert.equal(state.data, success);
  assert.equal(state.countData, undefined);
  assert.equal(state.error, null);
  assert.deepEqual(requests.map(r => r.summary), [true, false, false]);
  panel(); header();
});

test('summary counts do not cross sessions, the all-sessions scope or the last unsubscribe', async t => {
  const { poller, requests, tick } = setup(t);
  const header = poller.subscribe('a', 5000, () => {});
  await tick();
  const summary = { ok: true, sessions: [{ sessionId: 'a', summary: { connectedServers: 2 } }] };
  requests[0].resolve(summary);
  await tick();
  let state;
  for (const key of ['b', '', 'a']) {
    const off = poller.subscribe(key, 3000, next => { state = next; });
    assert.equal(state.key, key);
    assert.equal(state.loading, true);
    assert.equal(state.data, null);
    assert.equal(state.countData, key === 'a' ? summary : undefined);
    off();
    await tick();
  }
  header();
  const off = poller.subscribe('a', 3000, next => { state = next; });
  assert.equal(state.countData, undefined);
  assert.equal(state.data, null);
  off();
  await tick();
  assert.deepEqual(requests.map(r => r.key), ['a', 'b', '', 'a', 'a']);
});

test('timeout, business and network failures end loading and retain the last good snapshot', async (t) => {
  const { poller, requests, tick } = setup(t);
  let state;
  const off = poller.subscribe('a', 3000, s => { state = s; });
  await tick(15000);
  assert.equal(state.loading, false);
  assert.equal(state.error, 'loadTimeout');
  await tick(3000);
  requests[1].resolve(success);
  await tick();
  assert.equal(state.error, null);
  await tick(3000);
  requests[2].resolve({ ok: false, sessions: [] });
  await tick();
  assert.equal(state.error, 'loadUnavailable');
  assert.equal(state.data, success);
  await tick(3000);
  requests[3].reject(new Error('offline'));
  await tick();
  assert.equal(state.error, 'loadNetwork');
  assert.equal(state.data, success);
  off();
});

test('manual refresh coalesces per session; hidden pages suspend automatic fetches', async (t) => {
  const { poller, requests, hidden, tick } = setup(t);
  const off = poller.subscribe('a', 3000, () => {});
  poller.refresh('a'); poller.refresh('a');
  requests[0].resolve(success);
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].retry, true);
  requests[1].resolve(success);
  await tick();
  hidden(true);
  await tick(30000);
  assert.equal(requests.length, 2);
  hidden(false);
  assert.equal(requests[2].retry, false);
  off();
  const b = poller.subscribe('b', 3000, s => assert.equal(s.key, 'b'));
  assert.equal(requests[2].signal.aborted, true);
  assert.equal(requests[3].key, 'b');
  b();
});

test('unchanged summaries stay quiet, but configuration warnings, counts and manual refresh publish', async (t) => {
  const { poller, requests, tick } = setup(t);
  const updates = [];
  const off = poller.subscribe('a', 5000, s => updates.push(s));
  async function summary(i, configError, connectedServers = 1) {
    await tick(i ? 5000 : 0);
    assert.equal(requests[i].summary, true);
    requests[i].resolve({
      ok: true, generatedAt: i, pools: i,
      sessions: [{ sessionId: 'a', configError, summary: { totalServers: 1, connectedServers } }],
    });
    await tick();
  }
  for (let i = 0; i < 12; i++) await summary(i);
  assert.equal(updates.length, 2); // Initial loading + the first snapshot.
  await summary(12, true);
  assert.equal(updates.at(-1).data.sessions[0].configError, true);
  await summary(13, true);
  await summary(14, false);
  assert.equal(updates.at(-1).data.sessions[0].configError, false);
  await summary(15, false, 0);
  assert.equal(updates.at(-1).data.sessions[0].summary.connectedServers, 0);
  assert.equal(updates.length, 5);
  await tick(5000);
  poller.refresh('a'); // Queue a refresh behind an unchanged automatic response.
  assert.equal(requests[16].retry, false);
  await summary(16, false, 0);
  assert.equal(updates.length, 5);
  assert.equal(requests[17].retry, true);
  await summary(17, false, 0);
  assert.equal(updates.length, 6);
  off();
});

// Simulate distinct responses to verify both edges of one visible change. A new
// timestamp or a freshly parsed copy of the same values must not notify listeners.
async function checkSnapshotChange(t, key, intervalMs, before, after) {
  const { poller, requests, tick } = setup(t);
  const updates = [];
  const off = poller.subscribe(key, intervalMs, state => updates.push(state.data));
  const frames = [before, before, after, after, before].map((data, generatedAt) => ({
    ok: true, generatedAt, ...structuredClone(data),
  }));
  for (const [i, frame] of frames.entries()) {
    await tick(i ? intervalMs : 0);
    assert.equal(requests[i].summary, intervalMs === 5000);
    requests[i].resolve(frame);
    await tick();
  }
  off();
  assert.deepEqual(updates, [null, frames[0], frames[2], frames[4]]);
}

for (const field of ['sleepingServers', 'sleepingLoadedTools']) {
  test(`header publishes a change in ${field} alone`, t => {
    const summary = {
      totalServers: 3, connectedServers: 1, sleepingServers: 1,
      totalTools: 4, loadedTools: 2, sleepingLoadedTools: 1,
    };
    const snapshot = value => ({ sessions: [{ sessionId: 'a', summary: { ...summary, [field]: value } }] });
    return checkSnapshotChange(t, 'a', 5000, snapshot(1), snapshot(2));
  });
}

test('details publish when the same server gains or loses the Magpie hub marker', t => {
  const server = { serverName: 'router', status: 'connected', tools: [] };
  const snapshot = route => ({ sessions: [{ sessionId: 'a', servers: [route] }] });
  return checkSnapshotChange(t, 'a', 3000, snapshot(server), snapshot({ ...server, magpieHub: true }));
});

test('details publish when a local configuration code appears or disappears on the same error', t => {
  const server = { serverName: 'router', status: 'failed', error: 'Expected a command or an HTTP URL.' };
  const frame = value => ({ sessions: [{ sessionId: 'a', servers: [value] }] });
  return checkSnapshotChange(t, 'a', 3000, frame(server), frame({ ...server, errorCode: 'missingTarget' }));
});

test('summary publishes a catalog warning and its recovery without changing connection counts', t => {
  const summary = { connectedServers: 1 };
  const frame = summary => ({ sessions: [{ sessionId: 'a', summary }] });
  return checkSnapshotChange(t, 'a', 5000, frame(summary), frame({ ...summary, staleCatalogs: 1 }));
});

test('a name conflict count appears and clears without changing connections', t => {
  const frame = fields => ({ sessions: [{ sessionId: 'a', summary: { connectedServers: 2, ...fields } }] });
  return checkSnapshotChange(t, 'a', 5000, frame({}), frame({ nameConflicts: 1 }));
});

test('details compare conflict names by value, including a switch to the loader at the same count', t => {
  const frame = name => ({ sessions: [{ sessionId: 'a', summary: { connectedServers: 2, nameConflicts: 1 },
    servers: [{ serverName: 'hub', status: 'connected', nameConflicts: [name] }] }] });
  return checkSnapshotChange(t, 'a', 3000, frame('mcp__hub__repo__list'), frame('mcp__hub__load_tools'));
});

test('details update when only the server with a stale catalog changes', t => {
  const servers = ['one', 'two'].map(serverName => ({ serverName, status: 'connected', tools: [] }));
  const frame = index => ({ sessions: [{ sessionId: 'a', summary: { connectedServers: 2, staleCatalogs: 1 },
    servers: servers.map((server, i) => i === index ? { ...server, catalogStale: true } : server) }] });
  return checkSnapshotChange(t, 'a', 3000, frame(0), frame(1));
});

for (const [view, intervalMs] of [['header', 5000], ['details panel', 3000]]) {
  const session = {
    sessionId: 'a',
    summary: { totalServers: 2, connectedServers: 1, sleepingServers: 1, loadedTools: 0, sleepingLoadedTools: 0 },
  };
  if (intervalMs === 3000) session.servers = [
    { serverName: 'first', status: 'connected' },
    { serverName: 'second', status: 'sleeping' },
  ];
  const connections = { connected: 1, sleeping: 1 };
  for (const field of ['connected', 'sleeping']) {
    test(`${view} publishes a change in unique connections.${field} with identical sessions`, t => {
      const sessions = [session, { ...session, sessionId: 'b' }];
      return checkSnapshotChange(t, '', intervalMs,
        { sessions, connections }, { sessions, connections: { ...connections, [field]: 2 } });
    });
  }

  test(`${view} keeps preview connection counts separate from shared server status`, t => {
    const preview = { sessions: [{ ...session, preview: true }], connections: { connected: 0, sleeping: 0 } };
    return checkSnapshotChange(t, 'a', intervalMs, preview, { sessions: [session], connections });
  });
}

test('an empty summary still upgrades to a complete snapshot when details open', async (t) => {
  const { poller, requests, tick } = setup(t);
  const header = poller.subscribe('a', 5000, () => {});
  await tick();
  requests[0].resolve({ ok: true, sessions: [] });
  await tick();
  const updates = [];
  const panel = poller.subscribe('a', 3000, s => updates.push(s));
  assert.equal(updates[0].loading, true);
  assert.equal(updates[0].data, null);
  assert.deepEqual(updates[0].countData.sessions, []);
  assert.equal(requests[1].summary, false);
  requests[1].resolve({ ok: true, sessions: [] });
  await tick();
  assert.equal(updates.at(-1).loading, false);
  assert.deepEqual(updates.at(-1).data.sessions, []);
  panel(); header();
});

test('details ignore background activity but reflect tool, source and server changes', async (t) => {
  const { poller, requests, tick } = setup(t);
  const updates = [];
  const off = poller.subscribe('a', 3000, s => updates.push(s));
  const tool = { rawName: 'read', fullName: 'files__read', description: 'Initial', loaded: false };
  const server = { serverName: 'files', status: 'connected', sourceFile: '.mcp.json' };
  async function details(i) {
    if (i) await tick(3000);
    const tools = Array.from({ length: 1023 }, (_, n) => ({ rawName: 'tool' + n, fullName: 'files__tool' + n }));
    tools.push({ ...tool }); // A change at the end must not be missed when counts match.
    const servers = [{ ...server, lastUsedAt: i, inFlight: i % 2, tools }];
    const snapshot = { ok: true, generatedAt: i, sessions: [{ sessionId: 'a', servers }] };
    requests[i].resolve(snapshot);
    await tick();
  }
  for (let i = 0; i < 12; i++) await details(i);
  assert.equal(updates.length, 2);
  tool.description = 'Revised';
  await details(12);
  assert.equal(updates.at(-1).data.sessions[0].servers[0].tools.at(-1).description, 'Revised');
  tool.loaded = true;
  await details(13);
  assert.equal(updates.at(-1).data.sessions[0].servers[0].tools.at(-1).loaded, true);
  server.sourceFile = '.agents/mcp_config.json';
  await details(14);
  assert.equal(updates.at(-1).data.sessions[0].servers[0].sourceFile, server.sourceFile);
  server.status = 'inactive';
  await details(15);
  assert.equal(updates.at(-1).data.sessions[0].servers[0].status, 'inactive');
  server.status = 'failed';
  server.attempt = 1;
  await details(16);
  server.nextRetryAtMs = 100000;
  await details(17);
  server.nextRetryAtMs++;
  await details(18);
  assert.equal(updates.length, 8);
  assert.equal(updates.at(-1).data.generatedAt, 17); // Same retry label despite a new deadline.
  off();
});

test('all-session polling compares each shared catalog pair once without hiding splits or later changes', async t => {
  const { poller, requests, tick } = setup(t);
  const catalog = Array.from({ length: 48 }, (_, i) => ({
    rawName: `tool_${i}`, fullName: `mcp__files__tool_${i}`, description: 'original', loaded: false,
  }));
  let body = { ok: true, catalogs: [catalog], sessions: Array.from({ length: 32 }, (_, i) => ({
    sessionId: String(i), summary: { totalTools: 48, loadedTools: i ? 0 : 1 },
    servers: [{ serverName: 'files', catalogIndex: 0, loadedNames: i ? [] : [catalog.at(-1).rawName] }],
  })) };
  const fetchStart = script.indexOf('async function fetchStatus(');
  assert.ok(fetchStart > 0 && fetchStart < start);
  const read = runInNewContext(`(${script.slice(fetchStart, start)})`, {
    API: '/status', fetch: async () => Response.json(body),
  });
  const tools = (data, i) => data.sessions.at(i).servers[0].tools;
  const updates = [];
  t.after(poller.subscribe('', 3000, ({ data }) => { if (data) updates.push(data); }));
  let round = 0;
  async function receive(data) {
    if (round) await tick(3000);
    requests[round++].resolve(data);
    await tick();
  }

  const first = await read(), again = await read();
  await receive(first);
  assert.equal(tools(first, 0)[0].loaded, true);
  assert.equal(tools(first, 1).at(-1).loaded, false);
  assert.notEqual(tools(first, 1), tools(again, 1));
  // Count actual row visits after parsing, without timing the test or patching Array globally.
  const lists = new Set(again.sessions.map(s => s.servers[0].tools));
  assert.equal(lists.size, 2); // The first session has a private loaded-first overlay.
  let visits = 0;
  for (const list of lists) list.forEach((row, i) => {
    Object.defineProperty(list, i, { get() { visits++; return row; } });
  });
  await receive(again);
  const unchangedVisits = visits;

  // One previous list now corresponds to two new lists. Only the second differs.
  body.catalogs.push(structuredClone(catalog));
  body.catalogs[1].at(-1).description = 'split';
  for (const session of body.sessions.slice(-2)) session.servers[0].catalogIndex = 1;
  await receive(await read());
  const repeated = await read();
  await receive(repeated);
  // Reuse the unreported response to catch a comparison cache surviving into the next poll.
  tools(repeated, -1).at(-1).description = 'later';
  await receive(repeated);

  // Legacy responses carry separate arrays even when the contents are identical.
  body = JSON.parse(JSON.stringify(repeated));
  tools(body, -1).at(-1).description = 'legacy';
  await receive(await read());
  await receive(await read());
  tools(body, -2).at(-1).description = 'independent';
  await receive(await read());
  assert.deepEqual(updates.map(data => [1, -2, -1].map(i => tools(data, i).at(-1).description)), [
    ['original', 'original', 'original'], ['original', 'split', 'split'], ['original', 'later', 'later'],
    ['original', 'later', 'legacy'], ['original', 'independent', 'legacy'],
  ]);
  assert.equal(unchangedVisits, 2 * 48);
});

test('slow polls retain good data, suppress duplicate timeouts and publish recovery', async (t) => {
  const { poller, requests, tick } = setup(t);
  const updates = [];
  const off = poller.subscribe('a', 3000, s => updates.push(s));
  requests[0].resolve(success);
  await tick();
  for (let i = 1; i <= 2; i++) {
    await tick(3000);
    await tick(15000);
    assert.equal(requests[i].signal.aborted, true);
    assert.equal(updates.at(-1).error, 'loadTimeout');
    assert.equal(updates.at(-1).data, success);
  }
  assert.equal(updates.length, 3);
  await tick(3000);
  await tick(14999);
  requests[3].resolve({ ...success, generatedAt: 1 });
  await tick();
  assert.equal(updates.at(-1).error, null);
  assert.equal(updates.at(-1).loading, false);
  assert.equal(updates.length, 4);
  await tick(2999);
  assert.equal(requests.length, 4);
  await tick(1);
  assert.equal(requests.length, 5);
  off();
});

test('preview transitions publish even when shared connection counts stay the same', async (t) => {
  const { poller, requests, tick } = setup(t);
  const updates = [];
  const off = poller.subscribe('a', 3000, s => updates.push(s));
  const summary = { totalServers: 1, connectedServers: 1 };
  const servers = [{ serverName: 'shared', status: 'connected' }];
  for (const preview of [true, true, undefined, true]) {
    requests.at(-1).resolve({ ok: true, sessions: [{ sessionId: 'a', summary, servers, preview }] });
    await tick();
    await tick(3000);
  }
  assert.deepEqual(updates.slice(1).map(u => u.data.sessions[0].preview), [true, undefined, true]);
  off();
});

test('cold configuration failures use a fixed message key and recover with or without prior data', async (t) => {
  const { poller, requests, tick } = setup(t);
  let state;
  const off = poller.subscribe('a', 3000, s => { state = s; });
  const failure = { ok: false, code: 'configError', error: 'untrusted details', sessions: [] };
  requests[0].resolve(failure);
  await tick();
  assert.equal(state.error, 'configError');
  assert.equal(state.data, null);
  assert.equal(state.loading, false);
  await tick(3000);
  requests[1].resolve(success);
  await tick();
  assert.equal(state.error, null);
  await tick(3000);
  requests[2].resolve(failure);
  await tick();
  assert.equal(state.error, 'configError');
  assert.equal(state.data, success);
  await tick(3000);
  requests[3].resolve({ ...failure, code: 'unknown' });
  await tick();
  assert.equal(state.error, 'loadUnavailable');
  assert.equal(state.data, success);
  await tick(3000);
  requests[4].resolve(success);
  await tick();
  assert.equal(state.error, null);
  off();
});

test('only the panel reports a queued or active manual refresh; success and timeout clear it', async (t) => {
  const { poller, requests, tick } = setup(t);
  const header = [], panel = [];
  const offHeader = poller.subscribe('a', 5000, s => header.push(s));
  const offPanel = poller.subscribe('a', 3000, s => panel.push(s));
  requests[0].resolve(success);
  await tick();
  await tick(3000);
  assert.equal(panel.length, 2); // The automatic request starts silently.
  poller.refresh('a'); poller.refresh('a');
  assert.equal(panel.length, 3);
  assert.equal(panel.at(-1).refreshing, true);
  assert.equal(panel.at(-1).data, success);
  assert.equal(header.length, 2);
  requests[1].resolve(success);
  await tick();
  assert.equal(requests[2].retry, true);
  poller.refresh('a');
  assert.equal(panel.at(-1).refreshing, true);
  requests[2].resolve(success);
  await tick();
  assert.equal(requests.length, 3);
  assert.equal(panel.at(-1).refreshing, false);
  poller.refresh('a');
  assert.equal(panel.at(-1).refreshing, true);
  await tick(20000);
  assert.equal(panel.at(-1).error, 'loadTimeout');
  assert.equal(panel.at(-1).refreshing, false);
  assert.equal(panel.at(-1).data, success);
  offPanel(); offHeader();
});

test('a refresh queued behind a summary stays busy until details arrive', async (t) => {
  const { poller, requests, tick } = setup(t);
  const header = poller.subscribe('a', 5000, () => {});
  await tick();
  let state;
  const panel = poller.subscribe('a', 3000, s => { state = s; });
  poller.refresh('a');
  requests[0].resolve({ ok: true, sessions: [{ sessionId: 'a', preview: true, summary: {} }] });
  await tick();
  assert.equal(state.refreshing, true);
  assert.equal(state.data, null);
  assert.equal(requests[1].summary, false);
  assert.equal(requests[1].retry, true);
  requests[1].resolve(success);
  await tick();
  assert.equal(state.refreshing, false);
  assert.equal(state.data, success);
  panel(); header();
});

function panelPoller(app, fetch) {
  const fetchStart = script.indexOf('async function fetchStatus(');
  assert.ok(fetchStart > 0 && fetchStart < start);
  return runInNewContext(script.slice(fetchStart, end) + '\ncreateStatusPoller(fetchStatus, page)', {
    API: app.route.path, page: new EventTarget(), setTimeout, clearTimeout, Date, AbortController, SyntaxError, fetch,
  });
}

test('a manual preview reaches the host before activation despite a pending automatic poll', { timeout: 12000 }, async t => {
  const dir = project(t);
  const router = await httpRouter(t, { list: n => ({
    result: { tools: n === 1 ? [{ name: 'echo', inputSchema: { type: 'object' } }] : [] },
  }) });
  writeConfig(dir, { url: router.url });
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const app = mount(t, [dir], {}, {
    sessionQuery: { async observeSession(id, { signal }) {
      started.resolve(signal);
      // A late lease must not hold up the manual GET or turn it into a live refresh.
      await release.promise;
      return { data: { workingDirectory: dir }, [Symbol.dispose]() {} };
    } },
    sessionProjections: { getProjections: values => ({ values }) },
  });
  await app.wait('connected');
  const peer = app.agents[0].definitions;
  await peer.get('mcp__example__load_tools').execute({ tools: ['echo'] }, {});
  const selected = peer.get('mcp__example__echo');
  assert.ok(selected);

  const manual = Promise.withResolvers(), done = Promise.withResolvers();
  const requests = [], handlers = [];
  const server = createServer((req, res) => {
    const params = new URL(req.url, 'http://127.0.0.1').searchParams;
    requests.push([req.method, params.get('sessionId'), params.get('retryFailed')]);
    handlers.push(app.route.handler(req, res));
    if (params.get('retryFailed') === '1') manual.resolve();
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  let automatic;
  const poller = panelPoller(app, (input, options) => {
    automatic ??= options.signal;
    return fetch(new URL(input, `http://127.0.0.1:${server.address().port}`), options);
  });
  const off = poller.subscribe('cold', 3000, state => {
    if (!state.loading && !state.refreshing) done.resolve(state);
  });
  try {
    const observation = await started.promise;
    poller.refresh('cold');
    assert.equal(automatic.aborted, true, 'the click must preempt the automatic preview');
    await manual.promise;
    assert.deepEqual(requests, [['GET', 'cold', null], ['GET', 'cold', '1']]);
    assert.equal(observation.aborted, true);
    await app.join('cold', dir);
    release.resolve();
    const { data, error } = await done.promise;
    assert.equal(error, null);
    assert.equal(data.sessions[0].preview, undefined);
    assert.equal(data.sessions[0].servers[0].sharedSubscribers, 2);
    assert.deepEqual([router.starts, router.lists, router.calls], [1, 1, []]);
    assert.equal(peer.get('mcp__example__echo'), selected);
  } finally {
    off();
    release.resolve();
    await Promise.all(handlers);
  }
});

test('refreshing a confirmed preview updates its directory but cannot re-list a newly active pool', { timeout: 12000 }, async t => {
  const dir = project(t), router = await httpRouter(t);
  writeConfig(dir, { url: router.url });
  let cwd = project(t);
  const app = mount(t, [dir], {}, { sessionPersistence: { stat: async () => ({ header: { cwd } }) } });
  await app.wait('connected');
  const queries = [];
  const poller = panelPoller(app, async input => {
    const url = new URL(input, 'http://127.0.0.1');
    queries.push(Object.fromEntries(url.searchParams));
    return Response.json(await app.status(url.search));
  });
  const ready = Promise.withResolvers();
  let state;
  t.after(poller.subscribe('cold', 3000, next => {
    state = next;
    if (!next.loading) ready.resolve();
  }));
  await ready.promise;
  assert.equal(state.data.sessions[0].cwd, cwd);
  cwd = dir;
  await poller.refresh('cold');
  assert.equal(state.data.sessions[0].cwd, dir);
  assert.equal(state.data.sessions[0].preview, true);

  // The agent starts before the click reaches the host, but the panel still shows the preview.
  await app.join('cold', dir);
  await poller.refresh('cold');
  assert.equal(state.error, null);
  assert.equal(state.refreshing, false);
  assert.equal(state.data.sessions[0].sessionId, 'cold');
  assert.equal(state.data.sessions[0].preview, undefined);
  assert.equal(state.data.sessions[0].servers[0].sharedSubscribers, 2);
  assert.equal(router.lists, 1);
  await poller.refresh('cold');
  assert.equal(state.error, null);
  assert.equal(state.refreshing, false);
  assert.deepEqual([router.starts, router.lists, router.calls], [1, 2, []]);
  assert.deepEqual(queries, [
    { sessionId: 'cold' }, { sessionId: 'cold', refreshPreview: '1' },
    { sessionId: 'cold', refreshPreview: '1' }, { sessionId: 'cold', retryFailed: '1' },
  ]);
});
