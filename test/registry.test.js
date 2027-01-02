import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import { AgentRegistry } from '@deepseek-ai/dsh-agent';
import { createScope } from '@deepseek-ai/dsh-scope';
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import { defineTool, ToolsService } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import * as bridge from '../index.js';
import { holdConfigReads, httpRouter, project, readStatus, until, writeConfig, writeServers } from './support.mjs';

const loader = 'mcp__example__load_tools';
const prior = 'mcp__example__prior';
const echo = 'mcp__example__echo';
const steady = 'mcp__example__steady';
const outside = name => defineTool({
  name, description: 'Outside the project', parameters: {},
  output: { schema: { type: 'string' }, render: () => [] }, execute: async () => 'outside',
});

// Registry-only prompt assembly needs no session history. Cordis owns the plugins,
// scopes and registrations; the native root resolves and executes each captured step.
async function setup(t, { list, call } = {}) {
  const ctx = new Context();
  const exits = [];
  t.after(() => {
    for (const exit of exits) exit();
    return ctx.fiber.dispose();
  });
  ctx.provide('sessionProjections', { register: () => ({ stateOf: () => assert.fail('unexpected session read') }) });
  await ctx.use(SystemPrompt);
  await ctx.use(AgentRegistry);
  await ctx.use(ToolsService);
  ctx.tools.setRoot(new NativeToolRegistry());
  const cwd = project(t);
  const router = await httpRouter(t, { names: ['prior', 'echo', 'steady'], list, call });
  writeConfig(cwd, { url: router.url });
  const agents = ['a', 'b'].map(id => {
    const agent = { id, session: { id, header: { cwd } } };
    agent.ctx = createScope(ctx, agent).ctx;
    return agent;
  });
  for (const agent of agents) {
    exits.push(ctx.agents.enter(agent));
    await ctx.agents.announce(agent, 'startup');
  }
  const [agent, peer] = agents;
  async function mount(viewer = agent) {
    const plugin = ctx.use(bridge);
    await plugin;
    await until(() => ctx.tools.get(loader, viewer), 'project loader in agent scope');
    return () => plugin.dispose();
  }
  let sequence = 0;
  async function invoke(name, args = {}, viewer = agent) {
    const { results } = await ctx.tools.execute({
      agent: viewer, toolStep: ToolStep.capture(ctx.tools, viewer), signal: t.signal,
      calls: [{ type: 'tool-call', id: String(++sequence), name, arguments: JSON.stringify(args) }],
    });
    return results[0].result;
  }
  return { ctx, router, agent, peer, mount, invoke, detach: exits[0] };
}

test('a late registration conflict rolls back only this selection and restores inherited tools', async t => {
  const { ctx, router, agent, peer, mount, invoke } = await setup(t);
  const inherited = outside(echo), local = outside(steady);
  ctx.tools.register(inherited);
  const release = agent.ctx.get('tools').register(local);
  const unmount = await mount();
  assert.equal((await invoke(loader, { tools: ['prior'] })).isError, false);
  const existing = ctx.tools.get(prior, agent);
  assert.ok(existing);

  const selection = { tools: ['prior', 'echo', 'steady'] };
  const rejected = await invoke(loader, selection);
  assert.equal(rejected.isError, true);
  assert.match(rejected.error.message, /mcp__example__steady/);
  assert.equal(ctx.tools.get(prior, agent), existing);
  assert.equal(ctx.tools.get(steady, agent), local);
  assert.equal(ctx.tools.get(echo, agent), inherited);
  assert.deepEqual(router.calls, []);

  release();
  assert.equal((await invoke(loader, selection)).isError, false);
  assert.equal(ctx.tools.get(prior, agent), existing);
  assert.ok(ctx.tools.get(steady, agent));
  assert.equal(ctx.tools.get(echo, peer), inherited);
  assert.equal(ctx.tools.get(steady, peer), undefined);
  assert.equal((await invoke(echo)).value.content[0].text, 'echo');
  assert.deepEqual(router.calls, ['echo']);
  await unmount();
  assert.equal(ctx.tools.get(echo, agent), inherited);
});

test('unloading the bridge leaves no tools, guidance or cleanup callbacks on live agent scopes', async t => {
  const { ctx, router, agent, peer, mount, invoke } = await setup(t);
  const effects = () => [agent, peer].map(a => a.ctx.fiber.getEffects().map(e => e.label));
  const catalog = async () => (await ctx.systemPrompt.assemble({ scope: agent })).sections
    .find(section => section.name === 'mcp:example:tools');
  const initial = effects(), remaining = [];
  for (let i = 0; i < 3; i++) {
    const unmount = await mount();
    assert.equal((await invoke(loader, { tools: ['echo'] })).isError, false);
    assert.ok(ctx.tools.get(echo, agent));
    assert.equal(ctx.tools.get(echo, peer), undefined);
    assert.match((await catalog()).text, /- echo/);
    await unmount();
    assert.equal(ctx.tools.get(loader, agent), undefined);
    assert.equal(ctx.tools.get(echo, agent), undefined);
    assert.equal(await catalog(), undefined);
    remaining.push(effects());
  }
  assert.equal(router.starts, 3);
  assert.deepEqual(router.calls, []);
  assert.deepEqual(remaining, [initial, initial, initial]);
});

for (const conflict of [false, true]) {
  test(`synchronous agent exit during a selection ${conflict ? 'with' : 'without'} a later conflict`, async t => {
    const { ctx, router, agent, peer, mount, invoke, detach } = await setup(t);
    const inherited = outside(echo);
    ctx.tools.register(inherited);
    if (conflict) agent.ctx.get('tools').register(outside(steady));
    const effects = () => agent.ctx.fiber.getEffects().map(e => e.label);
    const initial = effects();
    const unmount = await mount();
    // tools/change is synchronous: the first item is owned, but the second
    // registration has not returned its disposer to the bridge yet.
    let first;
    const stop = ctx.on('tools/change', () => {
      if (ctx.tools.get(echo, agent) === inherited) return;
      stop();
      first = ctx.tools.get(prior, agent);
      detach();
    });
    const rejected = await invoke(loader, { tools: ['prior', 'echo', 'steady'] });
    assert.ok(first);
    assert.equal(ctx.agents.get(agent.id), undefined);
    assert.equal(rejected.isError, true);
    assert.doesNotMatch(rejected.error.message, /undefined|destructur/i);
    assert.match(rejected.error.message, /session|no longer|disposed/i);
    assert.equal(ctx.tools.get(prior, agent), undefined);
    assert.equal(ctx.tools.get(echo, agent), inherited);
    assert.equal(ctx.tools.get(loader, agent), undefined);
    assert.deepEqual(effects(), initial);
    assert.equal((await invoke(loader, { tools: ['prior'] }, peer)).isError, false);
    assert.ok(ctx.tools.get(prior, peer));
    assert.equal(ctx.tools.get(echo, peer), inherited);
    assert.deepEqual(router.calls, []);
    await unmount();
    assert.deepEqual(effects(), initial);
  });
}

test('synchronous agent exit during loader restoration removes the late registration', async t => {
  const { ctx, router, agent, peer, mount, invoke, detach } = await setup(t);
  const release = agent.ctx.get('tools').register(outside(loader));
  const unmount = await mount(peer);
  assert.equal((await invoke(loader, { tools: ['prior'] }, peer)).isError, false);
  const current = ctx.tools.get(prior, peer);
  assert.ok(current);
  release();
  assert.equal(ctx.tools.get(loader, agent), undefined);
  const stop = ctx.on('tools/change', () => {
    if (!ctx.tools.get(loader, agent)) return;
    stop();
    detach();
  });
  ctx.emit('session/event', agent.session, { type: 'workspace-root/change' });
  await until(() => !ctx.agents.get(agent.id), 'agent exit during loader registration');
  assert.equal(ctx.tools.get(loader, agent), undefined);
  assert.deepEqual(agent.ctx.fiber.getEffects(), []);
  assert.equal(ctx.tools.get(prior, peer), current);
  assert.deepEqual(router.calls, []);
  await unmount();
});

function statusReader(ctx) {
  let route;
  ctx.provide('webServer', { register(handler) { route = handler; return () => { route = null; }; } });
  return query => readStatus(route, query);
}

test('both sessions validate a refreshed output schema with the same $id', async t => {
  let kind = 'first';
  const { ctx, router, agent, peer, mount, invoke } = await setup(t, {
    list(n) {
      const type = n === 1 ? 'string' : 'integer';
      return { result: { tools: [{
        name: 'echo', inputSchema: { type: 'object' },
        outputSchema: { $id: 'urn:example:echo', type: 'object', required: ['kind'], properties: { kind: { type } } },
      }] } };
    },
    call: () => ({ result: { content: [], structuredContent: { kind } } }),
  });
  const read = statusReader(ctx);
  const unmount = await mount();
  for (const viewer of [agent, peer]) {
    assert.equal((await invoke(loader, { tools: ['echo'] }, viewer)).isError, false);
  }
  assert.equal((await invoke(echo)).value.structuredContent.kind, 'first');
  const original = ctx.tools.get(echo, peer);
  const { sessions: [session] } = await read(`?sessionId=${agent.id}&retryFailed=1`);
  assert.equal(session.servers[0].sharedSubscribers, 2);
  assert.equal(session.summary.loadedTools, 1);
  assert.equal(session.summary.staleCatalogs ?? 0, 0);
  assert.notEqual(ctx.tools.get(echo, peer), original);

  kind = 27;
  const valid = await invoke(echo, {}, peer);
  kind = 'wrong';
  const invalid = await invoke(echo);
  assert.equal(router.starts, 1);
  assert.equal(router.lists, 2);
  assert.deepEqual(router.calls, ['echo', 'echo', 'echo']);
  assert.equal(valid.isError, false, valid.error?.message);
  assert.equal(valid.value.structuredContent.kind, 27);
  assert.equal(invalid.isError, true);
  assert.match(invalid.error.message, /integer/i);
  await unmount();
});

test('exiting when the first loader appears does not subscribe to the next server', async t => {
  const { ctx, router, agent, peer, mount, invoke, detach } = await setup(t);
  const read = statusReader(ctx);
  const unmount = await mount();
  assert.equal((await invoke(loader, { tools: ['prior'] }, peer)).isError, false);
  const dir = project(t);
  writeServers(dir, { early: { url: router.url }, late: { url: router.url } });
  const stop = ctx.on('tools/change', () => {
    if (!ctx.tools.get('mcp__early__load_tools', agent)) return;
    stop();
    detach();
  });
  agent.session.header.cwd = dir;
  ctx.emit('session/event', agent.session, { type: 'workspace-root/change' });
  await until(() => !ctx.agents.get(agent.id), 'agent exit during first registration');
  const status = await read();
  assert.deepEqual(status.sessions.map(s => s.sessionId), [peer.id]);
  assert.equal(status.pools, 1);
  assert.deepEqual(agent.ctx.fiber.getEffects(), []);
  assert.equal((await invoke(prior, {}, peer)).value.content[0].text, 'prior');
  assert.equal(router.starts, 1);
  assert.deepEqual(router.calls, ['prior']);
  await unmount();
});

test('the initial status request of an entered agent cannot refresh another project', async t => {
  const { ctx, router, agent, mount, invoke } = await setup(t);
  const status = statusReader(ctx);
  const unmount = await mount();
  assert.equal((await invoke(loader, { tools: ['prior'] })).isError, false);
  const dir = project(t), shared = agent.session.header.cwd;
  writeServers(dir, {});
  const session = { id: 'entering', header: { cwd: dir } };
  const next = { id: session.id, session };
  next.ctx = createScope(ctx, next).ctx;
  t.after(ctx.agents.enter(next));
  const io = holdConfigReads(t, dir);
  const request = status(`?sessionId=${next.id}&retryFailed=1`);
  try {
    await io.wait(0);
    session.header.cwd = shared;
    ctx.emit('session/event', session, { type: 'workspace-root/change' });
  } finally {
    await io.finish([request]);
  }
  const [selected] = (await request).sessions;
  assert.equal(selected.cwd, shared);
  assert.equal(selected.servers[0].sharedSubscribers, 3);
  await ctx.agents.announce(next, 'resume');
  assert.equal(router.lists, 1);
  assert.equal(router.starts, 1);
  assert.deepEqual(router.calls, []);
  await unmount();
});
