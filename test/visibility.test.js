import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Run the shipped selectors without mounting the client or opening the host stream.
const script = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
const dictStart = script.indexOf('const zh =');
const dictEnd = script.indexOf('const C =', dictStart);
const start = script.indexOf('function summarize(');
const end = script.indexOf('function ToolList(', start);
assert.ok(dictStart > 0 && dictEnd > dictStart);
assert.ok(start > 0 && end > start);
const {
  zh, en, summarize, connectionValues, connectionLabels, summaryMaxHeight, placeSummary,
  sessionLabels, sameSessionLabels, serverErrorText, createSummaryKeys,
  matchingServers, groupSources, selectView, hasFullName, warningCount, projectWarning, readWarning, toolStatusFor,
} = runInNewContext(
  script.slice(dictStart, dictEnd) + script.slice(start, end) +
  '({ zh, en, summarize, connectionValues, connectionLabels, summaryMaxHeight, placeSummary, ' +
  'sessionLabels, sameSessionLabels, serverErrorText, createSummaryKeys, ' +
  'matchingServers, groupSources, selectView, hasFullName, warningCount, projectWarning, readWarning, toolStatusFor })',
);

const host = { servers: [{ name: 'files', toolCount: 30 }] };
const twoHostServers = { servers: [...host.servers, { name: 'docs', toolCount: 8 }] };
const active = { serverName: 'files', status: 'connected', loadedToolCount: 1, tools: [{ rawName: 'list', loaded: true }] };
const kept = { rawName: 'media__inspect', fullName: 'mcp__router__media__inspect', description: 'View Artwork', loaded: true };
const pending = { rawName: 'docs__write', description: 'Create a report', loaded: false };
const idle = { serverName: 'router', magpieHub: true, status: 'sleeping', loadedToolCount: 1, tools: [kept, pending] };
const unloaded = { ...idle, loadedToolCount: 0, tools: [{ ...kept, loaded: false }, pending] };
const summary = { connectedServers: 1, sleepingServers: 1, totalTools: 3, loadedTools: 2, sleepingLoadedTools: 1 };

test('compact and full views count shared pools once, same-named DSH separately, and registrations per session', () => {
  const full = [
    { summary, servers: [active, idle] },
    { summary: { ...summary, loadedTools: 1, sleepingLoadedTools: 0 }, servers: [active, unloaded] },
  ];
  for (const sessions of [full, full.map(({ summary }) => ({ summary }))]) {
    const counts = summarize({ sessions, connections: { connected: 1, sleeping: 1 } }, host);
    assert.deepEqual({ ...counts }, { dsh: 1, project: 1, sleeping: 1, tools: 6, loaded: 3, retained: 1, abnormal: 0 });
  }
});

test('shared reconnect attempts count affected sessions, unlike connected and sleeping pools', () => {
  const sessions = ['a', 'b'].map(sessionId => ({
    sessionId, summary: { ...summary, reconnectingServers: 1 },
    servers: [active, idle, { serverName: 'shared', status: 'reconnecting' }],
  }));
  const data = { sessions, connections: { connected: 1, sleeping: 1 } };
  const counts = summarize(data, null);
  assert.deepEqual([counts.project, counts.sleeping, counts.abnormal, counts.loaded], [1, 1, 2, 4]);
  assert.deepEqual(Array.from(selectView(data, null, true, 'abnormal', '').blocks, b => b.session.sessionId), ['a', 'b']);
  assert.match(zh['summary.bySession'], /已连接.*休眠.*去重.*异常.*已加载.*按会话/);
  assert.match(en['summary.bySession'], /connected.*sleeping.*once.*issues.*loaded.*per session/i);
});

test('all-session titles distinguish a shared directory across filtering, reordering and local renames', () => {
  const a = { sessionId: 'session-11111111', cwd: '/project', servers: [idle] };
  const b = { sessionId: 'session-22222222', cwd: '/project', servers: [active] };
  const other = { sessionId: 'elsewhere', cwd: '/other', servers: [active] };
  const sessions = [a, b, other];
  const byId = {
    [a.sessionId]: { displayTitle: '目录维护' }, [b.sessionId]: { displayTitle: 'Review' },
    get elsewhere() { throw new Error('single-directory title must not be read'); },
    get outside() { throw new Error('unrelated session must not be read'); },
  };
  const labels = sessionLabels(sessions, byId);
  assert.deepEqual(Object.fromEntries(labels), { [a.sessionId]: '目录维护', [b.sessionId]: 'Review' });
  assert.equal(sameSessionLabels(null, labels), false);
  assert.ok(sameSessionLabels(labels, sessionLabels([other, b, a], byId)));
  const { blocks } = selectView({ sessions }, null, true, 'sleeping', '');
  assert.equal(blocks.length, 1);
  assert.equal(labels.get(blocks[0].session.sessionId), '目录维护');
  assert.equal(blocks[0].session.cwd, '/project');
  assert.equal('displayTitle' in a, false);
  byId[a.sessionId].displayTitle = 'Review';
  const renamed = sessionLabels(sessions, byId);
  assert.equal(sameSessionLabels(labels, renamed), false);
  assert.deepEqual([...renamed.values()], ['Review · #11111111', 'Review · #22222222']);
  assert.ok(sameSessionLabels(renamed, sessionLabels([b, a], byId)));
  assert.equal(sessionLabels([a, other], byId).size, 0);
});

test('missing and duplicate titles have stable ID fallbacks even when short suffixes collide', () => {
  const sessions = ['session-abcdef01', 'session-abcdef02'].map(sessionId => ({ sessionId, cwd: '/same' }));
  const fallback = sessionLabels(sessions);
  assert.deepEqual([...fallback.values()], ['#abcdef01', '#abcdef02']);
  assert.ok(sameSessionLabels(fallback, sessionLabels(sessions.toReversed(), {})));
  const pending = sessionLabels(sessions, { 'session-abcdef01': { displayTitle: '   ' } });
  assert.ok(sameSessionLabels(pending, fallback));
  const collision = sessionLabels([...sessions, { sessionId: 'other-abcdef01', cwd: '/same' }]);
  assert.equal(new Set(collision.values()).size, 3);
  assert.equal(collision.get('session-abcdef01'), '#session-abcdef01');
  assert.equal(sameSessionLabels(fallback, collision), false);
  assert.equal(sessionLabels().size, 0);
});

for (const [kind, titles] of [
  ['a disambiguated title', ['QA', 'QA', 'QA · #11111111']],
  ['a missing title', [undefined, 'Review', '#11111111']],
]) {
  test(`a title imitating ${kind} uses full IDs only in the colliding directory`, () => {
    const ids = ['session-11111111', 'session-22222222', 'session-33333333'];
    const sessions = ids.map(sessionId => ({ sessionId, cwd: '/project' }));
    sessions.push({ sessionId: 'a', cwd: '/other' }, { sessionId: 'b', cwd: '/other' });
    const byId = Object.fromEntries(ids.map((id, i) => [id, { displayTitle: titles[i] }]));
    byId.a = { displayTitle: 'QA' };
    byId.b = { displayTitle: 'Review' };
    const labels = sessionLabels(sessions, byId);
    assert.deepEqual(ids.map(id => labels.get(id)), ids.map(id => '#' + id));
    assert.deepEqual([labels.get('a'), labels.get('b')], ['QA', 'Review']);
    assert.ok(sameSessionLabels(labels, sessionLabels(sessions.toReversed(), byId)));
  });
}

test('each connection count stays unknown until its own source reports, including an empty result', () => {
  const counts = (data, status) => {
    const result = summarize(data, status);
    assert.equal('connected' in result, false);
    return [result.dsh, result.project];
  };
  assert.deepEqual(counts(null, null), [null, null]);
  assert.deepEqual(counts(null, twoHostServers), [2, null]);
  assert.deepEqual(counts({ sessions: [] }, twoHostServers), [2, 0]);
  assert.deepEqual(counts({ sessions: [] }, { servers: [] }), [0, 0]);
  for (const unavailable of [null, { loading: true }, { error: true }]) {
    assert.deepEqual(counts({ sessions: [{ summary }] }, unavailable), [null, 1]);
  }
});

test('localized connection labels preserve zero and distinguish loading, failure and missing DSH access', () => {
  const labels = (data, status, error = null, dict = zh) =>
    [...connectionLabels(summarize(data, status), status, error, key => dict[key])];
  const live = { sessions: [{ summary }] };
  assert.deepEqual(labels(live, twoHostServers), ['DSH 2', '项目 1']);
  assert.deepEqual(labels({ sessions: [] }, { servers: [] }, null, en), ['DSH 0', 'Project 0']);
  assert.deepEqual(labels({ sessions: [] }, { loading: true }), ['DSH …', '项目 0']);
  assert.deepEqual(labels(null, { error: true }), ['DSH —', '项目 …']);
  assert.deepEqual(labels(null, twoHostServers, 'loadNetwork'), ['DSH 2', '项目 —']);
  assert.deepEqual(labels(live, null), ['项目 1']);
});

test('icon values keep numeric counts and distinguish missing access, loading and uncached errors', () => {
  const values = (data, status, error = null) => ({ ...connectionValues(summarize(data, status), status, error) });
  assert.deepEqual(values({ sessions: [{ summary }] }, twoHostServers, 'loadTimeout'), { dsh: 2, project: 1 });
  assert.deepEqual(values({ sessions: [] }, { servers: [] }, 'loadNetwork'), { dsh: 0, project: 0 });
  assert.deepEqual(values(null, null), { dsh: null, project: '…' });
  assert.deepEqual(values(null, { loading: true }, 'loadNetwork'), { dsh: '…', project: '—' });
  assert.deepEqual(values(null, { error: true }), { dsh: '—', project: '…' });
});

test('unavailable details distinguish retained summary counts, a previous full result and no data', () => {
  const compact = { connections: { connected: 0, sleeping: 1 }, sessions: [{ summary }] };
  const counts = summarize(compact, host);
  assert.deepEqual({ ...connectionValues(counts, host, 'loadNetwork') }, { dsh: 1, project: 0 });
  assert.equal(counts.loaded, 2);
  for (const dict of [zh, en]) {
    const t = key => dict[key];
    assert.equal(readWarning(null, null, t, compact), null);
    assert.equal(readWarning('loadNetwork', null, t, compact), dict.loadNetwork + ' ' + dict.staleCounts);
    assert.equal(readWarning('loadNetwork', { sessions: [] }, t), dict.loadNetwork + ' ' + dict.stale);
    assert.equal(readWarning('loadNetwork', null, t), dict.loadNetwork);
  }
  assert.match(zh.staleCounts, /项目计数.*上次/);
  assert.match(en.staleCounts, /Project counts.*last successful/);
});

test('a summary only consumes an unhandled Escape outside input method composition', () => {
  const keys = createSummaryKeys();
  const esc = { key: 'Escape' };
  assert.equal(keys.dismisses(esc), true);
  assert.equal(keys.dismisses({ key: 'Enter' }), false);
  assert.equal(keys.dismisses({ ...esc, defaultPrevented: true }), false);
  assert.equal(keys.dismisses({ ...esc, isComposing: true }), false);
  assert.equal(keys.dismisses({ ...esc, keyCode: 229 }), false);
  keys.compositionstart();
  keys.keyup();
  assert.equal(keys.dismisses(esc), false);
  keys.compositionend();
  assert.equal(keys.dismisses(esc), false);
  assert.equal(keys.dismisses(esc), true);
  keys.compositionstart();
  keys.compositionend();
  keys.keyup();
  assert.equal(keys.dismisses(esc), true);
});

test('hover summary centers flush below or above the trigger and stays inside narrow viewports', () => {
  const anchor = { left: 300, right: 380, top: 200, bottom: 226 };
  const place = (rect, width, height) => ({ ...placeSummary(rect, 240, 100, width, height) });
  const exactFit = anchor.bottom + 100 + 8;
  assert.deepEqual(place(anchor, 800, exactFit), { left: 220, top: 226 });
  assert.deepEqual(place(anchor, 800, exactFit - 1), { left: 220, top: 100 });
  assert.deepEqual(place({ ...anchor, left: 0, right: 80 }, 320, 500), { left: 8, top: 226 });
  assert.deepEqual(place({ ...anchor, left: 240, right: 320 }, 320, 500), { left: 72, top: 226 });
  const clipped = place({ left: 80, right: 160, top: 55, bottom: 81 }, 260, 136);
  assert.ok(clipped.top >= 8 && clipped.top + 100 <= 136 - 8);
});

test('a short viewport caps the summary on one side without covering the trigger', () => {
  const fit = (top, bottom) => {
    const anchor = { left: 80, right: 160, top, bottom };
    const height = Math.min(100, summaryMaxHeight(anchor, 136));
    return { height, top: placeSummary(anchor, 240, height, 260, 136).top };
  };
  assert.deepEqual(fit(55, 81), { height: 47, top: 81 });
  assert.deepEqual(fit(84, 110), { height: 76, top: 8 });
  assert.equal(summaryMaxHeight({ top: 4, bottom: 30 }, 34), 0);
});

test('the connected filter keeps both same-named sources and excludes sleeping registrations', () => {
  const data = { sessions: [{ summary, servers: [active, idle] }] };
  const view = selectView(data, host, false, 'connected', '');
  assert.deepEqual([...view.connected], host.servers);
  assert.deepEqual([...view.blocks].flatMap(block => block.matches.map(row => row.server)), [active]);
});

test('a cold preview can list shared catalogs but cannot claim project connections or registrations', () => {
  const preview = {
    preview: true, summary: { ...summary, loadedTools: 0, sleepingLoadedTools: 0 },
    servers: [{ ...active, loadedToolCount: 0, tools: [{ rawName: 'list', loaded: false }] }, unloaded],
  };
  const counts = summarize({ sessions: [preview], connections: { connected: 0, sleeping: 0 } }, host);
  assert.deepEqual({ ...counts }, { dsh: 1, project: 0, sleeping: 0, tools: 0, loaded: 0, retained: 0, abnormal: 0 });
  assert.equal(matchingServers(preview, 'all', '').length, 2);
  for (const filter of ['connected', 'sleeping', 'loaded']) assert.equal(matchingServers(preview, filter, '').length, 0);
});

test('prioritize live connections and retained tools, keeping failures distinct from sleep', () => {
  const session = {
    summary: { ...summary, sleepingServers: 2, failedServers: 1, reconnectingServers: 1 },
    servers: [
      { serverName: 'broken', status: 'failed' }, { serverName: 'waiting', status: 'reconnecting' },
      { ...unloaded, serverName: 'quiet' }, idle, active,
    ],
  };
  const names = filter => Array.from(matchingServers(session, filter, ''), row => row.server.serverName);
  assert.deepEqual(names('all').slice(0, 3), ['files', 'router', 'quiet']);
  assert.deepEqual(names('connected'), ['files']);
  assert.deepEqual(names('sleeping'), ['router', 'quiet']);
  assert.deepEqual(names('abnormal'), ['broken', 'waiting']);
  const counts = summarize({ sessions: [session] }, { error: true });
  assert.equal(counts.dsh, null);
  assert.equal(counts.project, 1);
  assert.equal(counts.abnormal, 2);
});

test('search the loaded subset of a sleeping service by source, tool, description or full name', () => {
  const session = { servers: [idle, { ...unloaded, serverName: 'quiet' }] };
  const results = (filter, needle) => Array.from(matchingServers(session, filter, needle),
    row => [row.server.serverName, ...row.tools.map(tool => tool.rawName)]);
  for (const needle of ['', 'media', 'inspect', 'artwork', kept.fullName]) {
    assert.deepEqual(results('loaded', needle), [['router', kept.rawName]], needle);
  }
  assert.deepEqual(results('loaded', 'report'), []);
  assert.deepEqual(results('sleeping', 'report'), [['router', pending.rawName], ['quiet', pending.rawName]]);
});

test('short queries ignore the public namespace but still find names, descriptions and normalized public names', () => {
  const plain = { rawName: 'list', fullName: 'mcp__box__list', loaded: true };
  const named = { rawName: 'check', fullName: 'mcp__box__check', description: 'MCP help' };
  const described = { rawName: 'read.item', fullName: 'mcp__box__read_item_123456789012', description: 'Records', loaded: true };
  const server = { serverName: 'box', rawKey: 'Box!', status: 'connected', tools: [plain, named, described] };
  const data = { sessions: [{ servers: [server] }] };
  const search = (text, filter = 'all') => selectView(data, null, false, filter, text).blocks[0]?.matches[0];
  assert.deepEqual([...search(' C ').tools], [named, described]);
  assert.deepEqual([...search('mcp').tools], [named]);
  assert.equal(search('mcp__'), undefined);
  assert.equal(search('mcp', 'loaded'), undefined);
  assert.equal(search('box!').defaultOpen, false);
  for (const text of [described.rawName, described.fullName.toUpperCase(), 'read_item']) {
    const match = search(text, 'loaded');
    assert.equal(match.defaultOpen, true);
    assert.deepEqual([...match.tools], [described]);
  }
});

test('only a distinct public name enables the full-name disclosure in the visible source', () => {
  const { groups } = groupSources(idle, [kept, pending]);
  assert.equal(groups.get('media').some(hasFullName), true);
  assert.equal(groups.get('docs').some(hasFullName), false);
  assert.equal(hasFullName({ rawName: 'read', fullName: 'read' }), false);
  assert.equal(hasFullName({ rawName: 'read', fullName: '' }), false);
  assert.equal(zh['tool.showFullNames'], '显示完整工具名');
  assert.equal(zh['tool.hideFullNames'], '隐藏完整工具名');
  assert.equal(en['tool.showFullNames'], 'Show full tool names');
  assert.equal(en['tool.hideFullNames'], 'Hide full tool names');
});

test('only known configuration errors use the panel language, independent of the original text', () => {
  const error = 'Expected a command or an HTTP URL.';
  for (const [errorCode, chinese, english] of [
    ['hostEnvironment', /宿主环境.*凭据/, /credentials.*environment/],
    ['missingTarget', /命令.*HTTP 地址/, /command.*HTTP URL/],
    ['invalidConfig', /配置无效/, /Invalid configuration/],
  ]) {
    assert.match(serverErrorText({ error, errorCode }, k => zh[k]), chinese);
    assert.match(serverErrorText({ error, errorCode }, k => en[k]), english);
  }
  for (const errorCode of [undefined, 'futureCode']) {
    assert.equal(serverErrorText({ error, errorCode }, () => assert.fail()), error);
  }
});

test('a configuration warning stays visible without counting as a filtered result or an empty project', () => {
  const session = { configError: true, servers: [] };
  const data = { sessions: [session] };
  const view = (filter, text = '', status = host, error) => selectView(data, status, false, filter, text, error);
  for (const [filter, text, expected] of [['all', 'missing', 'empty.filter'], ['loaded', '', 'scope.noLoaded'],
    ['sleeping', '', 'empty.filter'], ['abnormal', '', 'empty.filter']]) {
    const result = view(filter, text);
    assert.equal(result.blocks[0].session, session);
    assert.equal(result.blocks[0].matches.length, 0);
    assert.equal(result.filtered, true);
    assert.equal(result.empty, expected);
  }
  assert.equal(view('all', ' ').empty, undefined);
  assert.equal(view('all', 'files').empty, undefined);
  assert.equal(view('connected').empty, undefined);
  assert.equal(view('connected', '', null).empty, 'scope.nothing');
  assert.equal(view('connected', '', { error: true }).empty, undefined);
  assert.equal(view('loaded', '', null, 'loadNetwork').empty, undefined);
  assert.equal(selectView(null, null, false, 'all', 'missing').empty, undefined);
});

for (const signal of ['staleCatalogs', 'nameConflicts']) {
  test(`${signal} stays visible on a filter miss without hiding the reset, and clears on recovery`, () => {
    const session = { sessionId: 'a', summary: { connectedServers: 1, [signal]: 1 }, servers: [active] };
    const view = (filter, search) => selectView({ sessions: [session] }, null, true, filter, search);
    for (const [filter, search] of [['all', 'missing'], ['abnormal', '']]) {
      const { blocks, filtered, empty } = view(filter, search);
      assert.equal(blocks.length, 1);
      assert.equal(blocks[0].session, session);
      assert.equal(blocks[0].matches.length, 0);
      assert.equal(filtered, true);
      assert.equal(empty, 'empty.filter');
    }
    assert.equal(view('connected', '').empty, undefined);
    delete session.summary[signal];
    assert.equal(view('all', 'missing').blocks.length, 0);
  });
}

test('only the server blocked by a public name shows a conflict, even when a filter hides that server', () => {
  const fullName = 'mcp__hub__repo__list';
  const owner = { ...active, serverName: 'hub__repo', tools: [{ rawName: 'list', fullName, loaded: true }] };
  const tool = { rawName: 'repo__list', fullName, loaded: false };
  const waiting = { serverName: 'hub', status: 'connected', tools: [tool], nameConflicts: [fullName] };
  const session = { summary: { connectedServers: 2, loadedTools: 1, nameConflicts: 1 }, servers: [owner, waiting] };
  const data = { sessions: [session] };
  const counts = summarize(data, null);
  assert.deepEqual([counts.project, counts.loaded, counts.abnormal], [2, 1, 0]);
  const [block] = selectView(data, null, false, 'loaded', '').blocks;
  assert.deepEqual(Array.from(block.matches, m => m.server), [owner]);
  assert.deepEqual(block.session.servers[1].nameConflicts, [fullName]);
  assert.equal(toolStatusFor(owner)(owner.tools[0]), 'tool.loaded');
  assert.equal(toolStatusFor(waiting)(tool), 'tool.nameConflict');
  assert.equal(toolStatusFor(waiting)({ fullName: 'mcp__hub__other' }), 'tool.onDemand');
  assert.equal(toolStatusFor({ ...waiting, nameConflicts: undefined })(tool), 'tool.onDemand');
  assert.equal(zh['tool.nameConflict'], '名称冲突，未加载');
  assert.equal(en['tool.nameConflict'], 'Not loaded: name conflict');
  assert.equal(zh['summary.nameConflicts'], '工具名冲突');
  assert.equal(en['summary.nameConflicts'], 'Tool name conflicts');
  assert.match(zh['hint.nameConflicts'], /服务名.*刷新/);
  assert.match(en['hint.nameConflicts'], /Rename.*refresh/);
});

test('a blocked loader affects only unloaded tools of that exact normalized server', () => {
  const tool = { rawName: 'read', fullName: 'mcp__a-b__read', loaded: false };
  const service = { rawKey: 'a b', serverName: 'a-b', nameConflicts: ['mcp__a-b__load_tools'] };
  const statusFor = toolStatusFor(service);
  assert.equal(zh[statusFor(tool)], '加载器名称冲突，未加载');
  assert.equal(en[statusFor(tool)], 'Not loaded: loader name conflict');
  assert.equal(statusFor({ ...tool, loaded: true }), 'tool.loaded');
  assert.equal(toolStatusFor({ ...service, nameConflicts: ['mcp__a-b__repo__load_tools'] })(tool), 'tool.onDemand');
});

test('an eager load_tools conflict belongs to that business tool, not a loader', () => {
  const service = { serverName: 'box', nameConflicts: ['mcp__box__load_tools'] };
  const blocked = { rawName: 'load_tools', fullName: 'mcp__box__load_tools', loaded: false };
  const other = { rawName: 'read', fullName: 'mcp__box__read', loaded: false };
  const eager = toolStatusFor({ ...service, loadingMode: 'eager' });
  assert.equal(eager(blocked), 'tool.nameConflict');
  assert.equal(eager(other), 'tool.onDemand');
  assert.equal(eager({ ...other, loaded: true }), 'tool.loaded');
  assert.equal(toolStatusFor({ ...service, loadingMode: 'on-demand' })(other), 'tool.loaderConflict');
  assert.equal(toolStatusFor(service)(other), 'tool.loaderConflict');
});

test('a stale catalog stays connected, searchable and loaded without counting as a failed connection', () => {
  const server = { ...active, catalogStale: true };
  const session = { summary: { connectedServers: 1, staleCatalogs: 1, loadedTools: 1 }, servers: [server] };
  const counts = summarize({ sessions: [session] }, null);
  assert.equal(warningCount(session, 'staleCatalogs', k => zh[k]), '工具目录刷新失败 1');
  assert.equal(warningCount(session, 'staleCatalogs', k => en[k]), 'Catalog refresh failures 1');
  assert.equal(warningCount({ summary }, 'staleCatalogs', k => zh[k]), null);
  assert.equal(warningCount(undefined, 'staleCatalogs', k => en[k]), null);
  assert.match(zh.catalogStale, /刷新失败.*上次/);
  assert.match(en.catalogStale, /refresh failed.*last known/);
  assert.equal(counts.project, 1);
  assert.equal(counts.abnormal, 0);
  assert.equal(matchingServers(session, 'abnormal', '').length, 0);
  for (const filter of ['all', 'connected', 'loaded']) {
    const [match] = matchingServers(session, filter, 'list');
    assert.equal(match.server.catalogStale, true);
    assert.deepEqual([...match.tools], active.tools);
  }
});

test('only a confirmed hub groups 47 prefixed tools by five sources, leaving the router tool separate', () => {
  const prefixes = ['wiki', 'media', 'git-tools', 'calc', 'docs_2'];
  const tools = Array.from({ length: 47 }, (_, i) => ({ rawName: `${prefixes[i % 5]}__tool_${i}` }));
  tools.push({ rawName: 'run_code' });
  assert.equal(groupSources({ serverName: 'magpie' }, tools), null);
  const { names, groups } = groupSources(idle, tools);
  assert.deepEqual([...names], ['calc', 'docs_2', 'git-tools', 'media', 'wiki']);
  assert.deepEqual(prefixes.map(source => groups.get(source).length), [10, 10, 9, 9, 9]);
  assert.deepEqual([...groups.get('')], [tools.at(-1)]);
});

test('ambiguous or incomplete tool names stay visible without inventing sources', () => {
  const other = ['a__b__c', '__read', 'missing__', 'bad.name__read'].map(rawName => ({ rawName }));
  const { names, groups } = groupSources(idle, [kept, ...other]);
  assert.deepEqual([...names], ['media']);
  assert.deepEqual([...groups.get('')], other);
});

test('filtering leaves an escape from empty project, preview and zero-loaded views, even with DSH connections', () => {
  const data = { sessions: [{ servers: [] }] };
  const current = selectView(data, host, false, 'all', '');
  assert.equal(current.connected.length, 1);
  assert.equal(current.empty, 'empty.session');
  assert.equal(current.filtered, false);
  assert.equal(selectView(data, host, true, 'all', '').empty, 'empty.all');
  assert.equal(selectView({ sessions: [{ preview: true }] }, host, false, 'all', '').empty, 'empty.preview');
  assert.equal(selectView(data, host, false, 'connected', '').empty, undefined);
  assert.equal(selectView(data, host, false, 'connected', 'missing').empty, 'empty.filter');
  const loaded = selectView({ sessions: [{ servers: [unloaded] }] }, { loading: true }, false, 'loaded', '');
  assert.equal(loaded.empty, 'scope.noLoaded');
  assert.equal(loaded.filtered, true);
  assert.equal(loaded.showHost, false);
  const asleep = selectView({ sessions: [{ servers: [unloaded] }] }, host, false, 'all', '');
  assert.equal(asleep.empty, undefined);
  assert.equal(asleep.blocks.length, 1);
});

test('service searches stay compact; tool hits, retained registrations and matching details open directly', () => {
  const sessions = [{ servers: [{ ...idle, instructions: 'Workspace usage' }] }];
  const first = (filter, search) => selectView({ sessions }, host, false, filter, search).blocks[0]?.matches[0];
  assert.equal(first('all', ' ROUTER ').defaultOpen, false);
  assert.equal(first('loaded', 'ROUTER').defaultOpen, true);
  const tool = first('sleeping', '  ARTWORK ');
  assert.equal(tool.defaultOpen, true);
  assert.deepEqual([...tool.tools], [kept]);
  const details = first('all', 'workspace');
  assert.equal(details.defaultOpen, true);
  assert.equal(details.detailsOnly, true);
  assert.equal(details.tools.length, 0);
  assert.equal(first('loaded', 'workspace'), undefined);
  assert.equal(selectView({ sessions }, host, false, 'connected', ' FILES ').connected[0].name, 'files');
});

test('header warnings use summary counts without loading tools or changing connections', () => {
  const data = { sessions: [{ summary: { connectedServers: 2, nameConflicts: 2, staleCatalogs: 1 } }] };
  assert.equal(projectWarning(data, null, k => zh[k]), '工具目录刷新失败 1 · 工具名冲突 2');
  assert.equal(projectWarning(data, null, k => en[k]), 'Catalog refresh failures 1 · Tool name conflicts 2');
  delete data.sessions[0].summary.staleCatalogs;
  assert.equal(projectWarning(data, null, k => zh[k]), '工具名冲突 2');
  delete data.sessions[0].summary.nameConflicts;
  assert.equal(projectWarning(data, null, k => en[k]), '');
  assert.equal(summarize(data, null).project, 2);
  assert.equal(projectWarning(null, 'loadNetwork', k => en[k]), en.loadNetwork);
});
