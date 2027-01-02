import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:http';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { apply } from '../index.js';

const fixture = fileURLToPath(new URL('./fixtures/counter.mjs', import.meta.url));
export const config = (dir) => path.join(dir, '.mcp.json');
export const counter = (dir, mode = 'normal') => ({ command: process.execPath, args: [fixture, mode], cwd: dir });
export function writeServers(dir, mcpServers) {
  fs.writeFileSync(config(dir), JSON.stringify({ mcpServers }));
}

export function writeConfig(dir, entry) {
  writeServers(dir, { example: entry });
}

export function writeAgents(dir, entry = counter()) {
  const file = path.join(dir, '.agents', 'mcp_config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { example: entry } }));
  return file;
}

export function writeCodex(dir) {
  const file = path.join(dir, '.codex', 'config.toml');
  const { command, args } = counter();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    '[mcp_servers.example]',
    `command = ${JSON.stringify(command)}`,
    `args = ${JSON.stringify(args)}`,
  ].join('\n'));
  return file;
}

export async function until(check, label, timeout = 8000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(20);
  } while (Date.now() < end);
  assert.fail(`Timed out waiting for ${label}`);
}

export function project(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-project-test-'));
  fs.mkdirSync(path.join(dir, '.git'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Pause after reading the actual bytes, ahead of parsing or publishing a scan.
export function holdConfigReads(t, ...dirs) {
  const files = dirs.map(config), reads = [];
  const gates = files.map(() => ({ read: Promise.withResolvers(), resume: Promise.withResolvers() }));
  const { readFile } = fs.promises;
  t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
    const text = await readFile(file, ...args);
    if (!files.includes(file)) return text;
    const gate = gates[reads.length];
    reads.push(file);
    if (gate) {
      gate.read.resolve(file);
      await gate.resume.promise;
    }
    return text;
  });
  const timeout = Promise.withResolvers();
  const timer = setTimeout(() => timeout.reject(new Error('Missing project configuration read')), 8000);
  return {
    reads,
    async wait(i) {
      assert.equal(await Promise.race([gates[i].read.promise, timeout.promise]), files[i]);
    },
    resume(i) { gates[i].resume.resolve(); },
    async finish(requests) {
      clearTimeout(timer);
      for (const gate of gates) gate.resume.resolve();
      await Promise.allSettled(requests);
    },
  };
}

export async function readStatus(route, query = '', method = 'GET') {
  let body;
  await route.handler({ method, socket: { remoteAddress: '127.0.0.1' }, url: route.path + query }, {
    writeHead(code) { assert.equal(code, 200); return this; },
    end(value) { if (value) body = JSON.parse(value); },
  });
  return body;
}

function session(id, cwd, effect, onScan = () => {}) {
  const definitions = new Map();
  const tools = {
    register(def) {
      assert.ok(!definitions.has(def.name));
      definitions.set(def.name, def);
      return () => definitions.delete(def.name);
    },
    getAll() { onScan(); return definitions.values(); },
  };
  return { id, definitions, session: { header: { cwd } }, ctx: { effect, get: (name) => name === 'tools' ? tools : undefined } };
}

// Only the DSH session/event boundary is supplied here. The package, filesystem,
// transport, child process, tool definitions and registered status handler are real.
export function mount(t, dirs, options = {}, extraServices = {}) {
  const cleanups = [], events = {}, warnings = [];
  let route, scans = 0;
  const effect = (fn) => {
    let cleanup = fn();
    const dispose = () => {
      const release = cleanup;
      cleanup = null;
      release?.();
    };
    cleanups.push(dispose);
    return dispose;
  };
  const agents = dirs.map((cwd, i) => session(String(i), cwd, effect, () => { scans++; }));
  const services = {
    agents: { list: () => agents },
    webServer: { register(def) { route = def; return () => { route = null; }; } },
    sessionPersistence: { stat: async () => ({ header: { cwd: dirs[0] } }) },
    ...extraServices,
  };
  const released = new Set();
  const ctx = {
    effect, get: (name) => services[name], inject: (_, fn) => fn(services),
    on(name, handler) { events[name] = handler; },
    logger: {
      warn: (msg) => warnings.push(msg),
      info(msg) { if (msg.includes('released unused shared pool')) released.add(msg); },
    },
  };
  apply(ctx, { watchDebounceMs: 50, ...options });
  const dispose = (i) => events['agent/disposed']({ agent: agents[i] });
  const status = (query, method) => readStatus(route, query, method);
  const server = async (id = 0) => (await status(`?sessionId=${id}`)).sessions[0]?.servers[0];
  const wait = (state, id = 0) => until(async () => {
    const current = await server(id);
    if (current?.status === state) return current;
  }, `${id}: ${state}`);
  t.after(() => { for (const cleanup of cleanups.reverse()) cleanup(); });
  const join = (id, cwd) => events['agent/created']({ agent: session(id, cwd, effect) });
  return { route, status, server, wait, dispose, agents, warnings, scans: () => scans, released, join, services, events };
}

// Execute the distributed fetch function against the real registered route.
export function statusClient(app) {
  const script = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  const api = script.match(/const API = [^;]+;/)?.[0];
  const start = script.indexOf('async function fetchStatus(');
  const end = script.indexOf('function createStatusPoller(', start);
  assert.ok(api && start > 0 && end > start);
  const client = { requests: [], legacy: false };
  const fetchStatus = runInNewContext([api, script.slice(start, end), 'fetchStatus'].join('\n'), {
    async fetch(input) {
      const url = new URL(input, 'http://127.0.0.1');
      assert.equal(url.pathname, '/magpie-project-mcp/api/status');
      const query = Object.fromEntries(url.searchParams);
      if (client.legacy) url.searchParams.delete('compact'); // Older hosts ignore this option.
      const body = await app.status(url.search);
      client.requests.push([query, body.catalogs?.length ?? 0]);
      return Response.json(body);
    },
  });
  client.read = async (id = '', retry = false, summary = false) =>
    structuredClone(await fetchStatus(id, undefined, retry, summary));
  return client;
}

export async function httpRouter(t, { route = '/mcp', names = ['increment'], expire = false, list, call } = {}) {
  const router = { starts: 0, lists: 0, calls: [] };
  const http = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    if (req.url !== route) return res.writeHead(404).end();
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    if (id == null) return res.writeHead(202).end();
    const reply = { jsonrpc: '2.0', id };
    if (method === 'initialize') {
      res.setHeader('Mcp-Session-Id', `test-${++router.starts}`);
      reply.result = { protocolVersion: '2025-11-25', capabilities: { tools: {} },
        serverInfo: { name: 'counter', version: '1.0.0' } };
    } else if (method === 'tools/list') {
      router.lists++;
      if (list) Object.assign(reply, await list(router.lists, params));
      else reply.result = { tools: names.map(name => ({ name, inputSchema: { type: 'object' } })) };
    } else if (method === 'tools/call') {
      router.calls.push(params.name);
      if (expire) return res.writeHead(404).end();
      if (call) Object.assign(reply, await call(params.name));
      else reply.result = { content: [{ type: 'text', text: params.name }] };
    } else reply.error = { code: -32601, message: 'Method not found' };
    if (reply.drop) return res.destroy();
    if (reply.status) return res.writeHead(reply.status).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
  });
  await new Promise((resolve, reject) => http.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { http.close(resolve); http.closeAllConnections(); }));
  router.http = http;
  router.url = `http://127.0.0.1:${http.address().port}${route}`;
  return router;
}
