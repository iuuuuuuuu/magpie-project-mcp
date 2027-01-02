import fs from 'node:fs';
import { createInterface } from 'node:readline';

const hold = process.argv[2] === 'hold';
// Bound even an orphaned probe or an unexpected session process on a failing run.
if (hold) setTimeout(() => process.exit(2), 3000).unref();

let calls = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id == null) continue;
  fs.appendFileSync('requests', `${method}\n`);
  const reply = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n');
  if (method === 'server/discover') {
    if (hold) continue;
    reply({ result: { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } } });
  } else if (method === 'tools/list') {
    reply({ result: {
      resultType: 'complete', ttlMs: 60000, cacheScope: 'private',
      tools: [{ name: 'increment', inputSchema: { type: 'object' } }],
    } });
  } else if (method === 'tools/call') {
    if (++calls === 1) reply({ error: { code: -32020, message: 'Parameter header mismatch' } });
    else reply({ result: { resultType: 'complete', content: [{ type: 'text', text: String(calls) }] } });
  } else {
    reply({ error: { code: -32601, message: 'Method not found' } });
  }
}
