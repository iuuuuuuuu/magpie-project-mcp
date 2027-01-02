import fs from 'node:fs';
import { createInterface } from 'node:readline';

const mode = process.argv[2];
const notifyAt = Number(mode);
const record = event => fs.appendFileSync('events', event + '\n');
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const notify = () => send({ method: 'notifications/tools/list_changed' });
let lists = 0, pending;

function catalog(updated) {
  const inputSchema = { type: 'object', properties: {} };
  return { tools: [
    { name: 'lookup', description: updated ? 'New lookup' : 'Old lookup', inputSchema },
    { name: 'echo', description: 'Echo value', inputSchema: {
      type: 'object', required: ['value'], properties: { value: { type: updated ? 'integer' : 'string' } },
    } },
    { name: 'steady', description: 'Unchanged', inputSchema },
  ] };
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (id == null) continue;
  if (method === 'initialize') {
    record('start');
    send({ id, result: {
      protocolVersion: '2025-11-25', capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'catalog', version: '1.0.0' },
    } });
  } else if (method === 'tools/list') {
    record('list');
    lists++;
    if (mode === 'exit-during-refresh' && lists === 2) process.exit(0);
    if (mode === 'feedback') {
      record('at:' + Date.now());
      send({ id, result: catalog(lists === 4) });
      if (lists < 4) send({ id: 'published', method: 'ping' });
    } else if (lists === notifyAt || (mode === 'burst' && lists >= 2 && lists <= 5)) {
      // Two ping round trips let the client process the changes while this list is still pending.
      pending = id;
      notify();
      send({ id: 'again', method: 'ping' });
    } else send({ id, result: catalog(lists > (notifyAt || 1)) });
  } else if (id === 'published' && result) {
    notify();
  } else if (id === 'again' && result) {
    notify();
    notify();
    send({ id: 'release', method: 'ping' });
  } else if (id === 'release' && result) {
    record('release');
    send({ id: pending, result: catalog(false) });
  } else if (method === 'tools/call') {
    record(`call:${params.name}`);
    send({ id, result: { content: [{ type: 'text', text: String(params.arguments.value) }] } });
  } else send({ id, error: { code: -32601, message: 'Method not found' } });
}
