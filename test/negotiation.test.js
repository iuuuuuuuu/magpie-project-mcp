import test from 'node:test';
import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mount, project, writeConfig } from './support.mjs';

const fixture = fileURLToPath(new URL('./fixtures/negotiation.mjs', import.meta.url));
const entry = (dir, mode) => ({ command: process.execPath, args: [fixture, mode], cwd: dir });
const log = dir => path.join(dir, 'requests');
const requests = dir => fs.readFileSync(log(dir), 'utf8').trim().split('\n');

test('disposing the last subscriber stops the pending stdio probe without starting a session process',
  { timeout: 12000 }, async (t) => {
    const dir = project(t);
    writeConfig(dir, entry(dir, 'hold'));
    fs.writeFileSync(log(dir), '');
    const watcher = fs.watch(log(dir));
    t.after(() => watcher.close());
    const discovery = once(watcher, 'change');

    // Observe actual children, including a session that starts but never sends initialize.
    const children = [];
    const observe = ({ process: child }) => child.once('spawn', () => {
      if (child.spawnargs[1] === fixture && child.spawnargs[2] === 'hold') children.push(once(child, 'close'));
    });
    subscribe('child_process', observe);
    t.after(() => unsubscribe('child_process', observe));
    const app = mount(t, [dir]);
    await discovery;
    assert.deepEqual(requests(dir), ['server/discover']);
    assert.equal(children.length, 1);

    // Join the same connect so a late fallback is counted before checking the total.
    const tools = app.agents[0].definitions;
    const loading = Promise.allSettled([tools.get('mcp__example__load_tools').execute({ tools: ['increment'] }, {})]);
    const deadline = AbortSignal.timeout(1000);
    app.dispose(0);
    await children[0];
    const stoppedPromptly = !deadline.aborted;
    const [load] = await loading;
    await Promise.all(children);
    assert.deepEqual({ stoppedPromptly, starts: children.length, load: load.status },
      { stoppedPromptly: true, starts: 1, load: 'rejected' });
    assert.deepEqual(requests(dir), ['server/discover']);
    assert.equal(tools.size, 0);
    assert.equal((await app.status()).pools, 0);
  });

test('a modern stdio header mismatch preserves the first RPC error without replaying tools/call', async (t) => {
  const dir = project(t);
  writeConfig(dir, entry(dir, 'modern'));
  const app = mount(t, [dir], { defaultToolLoading: 'eager' });
  const server = await app.wait('connected');
  assert.deepEqual(server.tools.map(tool => tool.rawName), ['increment']);
  assert.deepEqual(requests(dir), ['server/discover', 'tools/list']);

  const tool = app.agents[0].definitions.get('mcp__example__increment');
  const [attempt] = await Promise.allSettled([tool.execute({}, {})]);
  const calls = requests(dir).filter(method => method === 'tools/call');
  assert.deepEqual({ calls, status: attempt.status, code: attempt.reason?.code, message: attempt.reason?.message },
    { calls: ['tools/call'], status: 'rejected', code: -32020, message: 'Parameter header mismatch' });
});
