// Model Context Protocol over HTTP, just what tool servers need.
import { readFileSync } from 'node:fs';
import { SYSTEM } from './prompt.js';
const { version: VERSION } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export async function handleRpc(message, toolbox, opts) {
  const { id, method, params } = message;
  if (id === undefined || id === null) return undefined; // A notification needs no answer.
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  switch (method) {
    case 'initialize': return ok({ protocolVersion: VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'moonmix', version: VERSION }, instructions: SYSTEM });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: toolbox.list().map(({ name, description, inputSchema, writes }) => ({ name, description, inputSchema, annotations: { readOnlyHint: !writes, destructiveHint: false } })) });
    case 'tools/call':
      try {
        const result = await toolbox.call(params?.name, params?.arguments ?? {}, opts);
        return ok({ content: [{ type: 'text', text: JSON.stringify(result) }] });
      } catch (e) { return ok({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true }); }
    default: return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method ${method}` } };
  }
}

export async function serveMcp(req, res, body, toolbox, opts) {
  if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return; }
  let message;
  try { message = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
  const one = async (m) => handleRpc(m, toolbox, opts);
  const many = Array.isArray(message);
  if (!many && (message.id === undefined || message.id === null)) { res.writeHead(202).end(); return; }
  const work = many ? Promise.all(message.map(one)).then((a) => a.filter(Boolean)) : one(message);
  if (!String(req.headers.accept ?? '').includes('text/event-stream')) {
    const answer = await work;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
    return;
  }
  // A render can take minutes: comments keep the connection alive.
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const timer = setInterval(() => res.write(': working\n\n'), 10_000);
  const answer = await work;
  clearInterval(timer);
  for (const m of many ? answer : [answer]) res.write(`event: message\ndata: ${JSON.stringify(m)}\n\n`);
  res.end();
}
