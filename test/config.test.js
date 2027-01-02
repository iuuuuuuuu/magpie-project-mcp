import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { config, counter, mount, project, writeAgents, writeCodex, writeConfig } from './support.mjs';

const manualOnly = { watchDebounceMs: 60000, rescanIntervalMs: 60000 };
const refresh = '?sessionId=0&retryFailed=1';

for (const [flag, value] of [['disabled', true], ['enabled', false]]) {
  test(`bare ${flag}: ${value} masks lower copies in live and cold sessions until removed`, async (t) => {
    const dir = project(t);
    fs.writeFileSync(config(dir), JSON.stringify({ example: { [flag]: value } }));
    const agents = writeAgents(dir);
    writeCodex(dir);
    const app = mount(t, [dir], manualOnly);
    const [live] = (await app.status()).sessions;
    const cold = await app.status('?sessionId=cold&retryFailed=1');
    assert.equal(cold.sessions[0].preview, true);
    assert.equal(cold.sessions[0].cwd, dir);
    assert.deepEqual([live.servers, cold.sessions[0].servers], [[], []]);
    assert.equal(cold.pools, 0);
    assert.equal(app.agents[0].definitions.size, 0);
    assert.equal(fs.existsSync(path.join(dir, 'starts')), false);

    fs.rmSync(config(dir));
    const unmasked = await app.status(refresh);
    assert.deepEqual(unmasked.sessions[0].sourceFiles, [agents]);
    assert.equal(unmasked.pools, 1);
    assert.equal((await app.wait('connected')).sourceFile, agents);
    assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
  });
}

test('deleting a nearer config falls back to Agents while the parent is broken, then switches to the repaired parent', async (t) => {
  const dir = project(t), child = path.join(dir, 'sub');
  fs.mkdirSync(child);
  fs.writeFileSync(config(dir), '{');
  writeConfig(child, counter(child));
  const agents = writeAgents(dir);
  const app = mount(t, [child], manualOnly);
  const tools = app.agents[0].definitions;
  const tool = 'mcp__example__increment';
  const load = () => tools.get('mcp__example__load_tools').execute({ tools: ['increment'] }, {});
  assert.equal((await app.wait('connected')).sourceFile, config(child));
  await load();
  assert.equal(tools.has(tool), true);

  fs.rmSync(config(child));
  const fallback = await app.status(refresh);
  assert.equal(fallback.sessions[0].configError, true);
  assert.deepEqual(fallback.sessions[0].sourceFiles, [agents]);
  assert.equal(fallback.pools, 1);
  assert.equal(tools.has(tool), false);
  assert.equal((await app.wait('connected')).sourceFile, agents);
  await load();
  await tools.get(tool).execute({}, {});
  assert.equal(fs.statSync(path.join(dir, 'count')).size, 1);
  assert.equal(fs.existsSync(path.join(child, 'count')), false);
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);

  writeConfig(dir, counter(dir));
  const repaired = await app.status(refresh);
  assert.equal(repaired.sessions[0].configError, undefined);
  assert.deepEqual(repaired.sessions[0].sourceFiles, [config(dir)]);
  assert.equal(repaired.pools, 1);
  assert.equal(tools.has(tool), false);
  assert.equal((await app.wait('connected')).sourceFile, config(dir));
  assert.equal(fs.statSync(path.join(dir, 'starts')).size, 2);
  assert.equal(fs.statSync(path.join(child, 'starts')).size, 1);
});

for (const change of ['parent removed', 'new Git boundary']) {
  test(`an incomplete nearer source stops protecting a parent after ${change}`, async (t) => {
    const dir = project(t), child = path.join(dir, 'sub');
    fs.mkdirSync(child);
    writeConfig(dir, counter(dir));
    const app = mount(t, [child], { ...manualOnly, defaultToolLoading: 'eager' });
    await app.wait('connected');
    fs.writeFileSync(config(child), '{');
    const retained = await app.status(refresh);
    assert.equal(retained.sessions[0].configError, true);
    assert.deepEqual(retained.sessions[0].sourceFiles, [config(dir)]);
    assert.equal(app.agents[0].definitions.size, 1);

    if (change === 'parent removed') fs.rmSync(config(dir));
    else fs.mkdirSync(path.join(child, '.git'));
    const withdrawn = await app.status(refresh);
    assert.equal(withdrawn.sessions[0].configError, true);
    assert.deepEqual(withdrawn.sessions[0].servers, []);
    assert.equal(withdrawn.pools, 0);
    assert.equal(app.agents[0].definitions.size, 0);
    assert.equal(fs.statSync(path.join(dir, 'starts')).size, 1);
  });
}
