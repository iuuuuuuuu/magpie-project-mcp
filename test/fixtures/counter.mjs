import fs from 'node:fs';
import { createInterface } from 'node:readline';

// A local MCP process. Only initialize counts as a connection, not SDK discovery probes.
const mode = process.argv[2];
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id == null) continue;
  const reply = (body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n');
  if (method === 'initialize') {
    fs.appendFileSync('starts', 'x');
    reply({ result: {
      protocolVersion: '2025-11-25', capabilities: { tools: {} },
      serverInfo: { name: 'fixture', version: '1.0.0' },
    } });
  } else if (method === 'tools/list') {
    const mixed = mode === 'mixed-failures';
    if ((mode === 'fail-once' && fs.statSync('starts').size === 1) ||
        (mixed && fs.statSync('starts').size % 3 !== 1)) {
      reply({ error: { code: -32603, message: 'temporarily offline' } });
      continue;
    }
    if (mode === 'changing' || mode === 'crash-after-list' || mixed) fs.appendFileSync('lists', 'x');
    const changed = mode === 'changing' && fs.statSync('lists').size > 1;
    reply({ result: { tools: [
      { name: changed ? 'replacement' : 'increment', description: changed ? 'Updated tool' : 'Increment local counter', inputSchema: { type: 'object', properties: {} } },
    ] } });
    if (mode === 'crash-after-list' || mixed) process.stdout.end(() => process.exit(1));
  } else if (method === 'tools/call') {
    fs.appendFileSync('count', 'x');
    const count = fs.statSync('count').size;
    if (mode === 'drop-reply' && count === 1) process.exit(0);
    reply({ result: { content: [{ type: 'text', text: String(count) }] } });
  } else {
    reply({ error: { code: -32601, message: 'Method not found' } });
  }
}
