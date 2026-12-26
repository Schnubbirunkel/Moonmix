import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { App } from '../src/app.js';
import { Store } from '../src/config.js';
import { LunaDaw } from '../src/daw/luna.js';
import { demoDaw } from '../src/demo.js';
import * as gemini from '../src/providers/gemini.js';
import { textCalls, trim } from '../src/providers/openai.js';
import { writeWav } from '../src/wav.js';

const temp = () => mkdtempSync(join(tmpdir(), 'mm-test-'));
async function start(settings = {}) {
  const store = new Store(temp());
  store.save(settings);
  const app = await new App({ store, port: 0, daws: { luna: await demoDaw() }, toolbox: { outDir: temp() } }).listen();
  const headers = { 'x-moonmix': store.settings.token };
  const api = async (method, name, data, extra = {}) => { const r = await fetch(`http://127.0.0.1:${app.port}/api/${name}`, { method, headers: { ...headers, ...extra }, body: method === 'GET' ? undefined : Buffer.isBuffer(data) ? data : JSON.stringify(data ?? {}) }); return { status: r.status, data: await r.json() }; };
  const chat = async (text) => { const r = await api('POST', 'chat', { text }); assert.equal(r.status, 200); while (app.running) await new Promise((x) => setTimeout(x, 20)); return app.log; };
  return { app, store, api, chat };
}
/** A server that answers with the given messages in turn. */
async function fakeServer(script) {
  const seen = [];
  const s = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => b += c).on('end', () => {
      if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'qwen' }, { id: 'deepseek' }] }));
      const body = JSON.parse(b);
      seen.push({ body, auth: req.headers.authorization });
      const next = script[seen.length - 1];
      res.end(JSON.stringify(typeof next === 'function' ? next(body) : next ? { choices: [{ message: next }] } : { error: { message: 'script over' } }));
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, seen, close: () => s.close() };
}
const call = (name, args, id = 'a') => ({ role: 'assistant', content: null, reasoning_content: 'hm', tool_calls: [{ id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } }] });

test('own server: mixes, keeps the thread, and before/after works', async () => {
  const srv = await fakeServer([
    call('get_session', {}), call('set_mix', '{"changes": [{"channel": "Vocal", "gain_db": -2'), call('set_mix', { changes: [{ channel: 'vocal', gain_db: -2 }] }),
    { role: 'assistant', content: '<tool_call>{"name":"insert_plugin","arguments":{"channel":"Vocal","plugin_id":"uaudio_channel_comp"}}</tool_call>' },
    { role: 'assistant', content: '<think>secret</think>Fertig.' }, { role: 'assistant', content: 'Weiter.' },
  ]);
  const { app, api, chat } = await start({ provider: "openai", openaiUrl: srv.url, openaiKey: 'k', openaiModel: 'qwen' });
  assert.deepEqual((await api('GET', 'models')).data.models, ['deepseek', 'qwen']);
  const vocal = async () => (await api('GET', 'session')).data.session.channels.find((c) => c.name === 'Vocal');
  const log = await chat('Mix it');
  assert.equal(log.at(-1).text, 'Fertig.');
  assert.match(srv.seen[2].body.messages.at(-1).content, /not valid JSON/);
  assert.equal(srv.seen[1].body.messages.at(-2).reasoning_content, 'hm');
  assert.equal(srv.seen[0].auth, 'Bearer k');
  assert.equal((await vocal()).gain_db, -2); assert.equal((await vocal()).inserts.length, 1);
  assert.equal((await api('POST', 'undo')).status, 200);
  assert.equal((await vocal()).gain_db, -8); assert.equal((await vocal()).inserts?.length ?? 0, 0);
  assert.equal((await api('POST', 'redo')).status, 200);
  assert.equal((await vocal()).gain_db, -2); assert.equal((await vocal()).inserts.length, 1);
  await chat('go on');
  assert.ok(srv.seen.at(-1).body.messages.some((m) => m.content === 'Fertig.'));
  // The key belongs to its server only, and never reaches the page.
  assert.equal(JSON.stringify((await api('GET', 'state')).data).includes('"k"'), false);
  await api('POST', 'settings', { openaiUrl: 'http://elsewhere:1' });
  assert.equal(app.store.settings.openaiKey, '');
  srv.close(); await app.close();
});

test('advice only: write tools are not offered and refused', async () => {
  const srv = await fakeServer([call('set_mix', { changes: [{ channel: 'Vocal', gain_db: 0 }] }), { role: 'assistant', content: 'ok' }]);
  const { app, chat } = await start({ provider: 'openai', openaiUrl: srv.url, openaiModel: 'm', mode: 'advise' });
  await chat('x');
  const names = srv.seen[0].body.tools.map((t) => t.function.name);
  assert.ok(names.includes('measure') && !names.includes('set_mix') && !names.includes('undo'));
  assert.match(srv.seen[1].body.messages.at(-1).content, /advice only/);
  srv.close(); await app.close();
});

test('no tool can reach clips, notes, recording or track deletion', async () => {
  const { app } = await start();
  assert.ok(app.toolbox.list().every((t) => !/clip|note|midi|record|delete|track/i.test(t.name)));
  await assert.rejects(app.toolbox.call('session', {}), /Unknown tool/);
  await assert.rejects(app.toolbox.call('constructor', {}), /Unknown tool/);
  await app.close();
});

test('reference song: measured, offered to the AI and compared', async () => {
  const { app, api } = await start();
  const x = Float32Array.from({ length: 48000 * 6 }, (_, i) => 0.3 * Math.sin(2 * Math.PI * 100 * i / 48000));
  const r = await api('POST', 'reference', writeWav([x, x], 48000), { 'x-name': encodeURIComponent('Lieblingssong ü') });
  assert.equal(r.data.references[0].name, 'Lieblingssong ü');
  const c = await app.toolbox.call('compare_to_reference', {});
  assert.ok(c.difference.band_balance_db.bass > 0 && Number.isFinite(c.difference.loudness_lu));
  assert.match(app.withReferences('hi'), /Lieblingssong/);
  assert.equal((await api('POST', 'reference', Buffer.from('junk'))).status, 400);
  await app.close();
});

test('MCP: handshake, tools, errors, event stream', async () => {
  const { app } = await start();
  const rpc = async (m, accept = 'application/json') => (await fetch(app.mcpUrl, { method: 'POST', headers: { accept }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...m }) }));
  assert.equal((await (await rpc({ method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json()).result.protocolVersion, '2025-06-18');
  assert.ok((await (await rpc({ method: 'tools/list' })).json()).result.tools.length > 15);
  const bad = (await (await rpc({ method: 'tools/call', params: { name: 'set_mix', arguments: { changes: [{ channel: 'Nope', gain_db: 1 }] } } })).json()).result;
  assert.ok(bad.isError && /No channel "Nope".*Vocal/.test(bad.content[0].text));
  assert.match(await (await rpc({ method: 'tools/call', params: { name: 'get_session' } }, 'application/json, text/event-stream')).text(), /event: message\ndata: \{.*Demo Song/);
  assert.equal((await fetch(app.mcpUrl, { method: 'POST', body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' })).status, 202);
  await app.close();
});

test('other websites and wrong tokens stay out', async () => {
  const { app } = await start();
  const get = (path, headers) => new Promise((r) => http.get({ port: app.port, host: '127.0.0.1', path, headers }, (res) => { res.resume(); r(res.statusCode); }));
  assert.equal(await get('/', { host: 'evil.example' }), 403);
  assert.equal(await get('/', { origin: 'https://evil.example', host: `127.0.0.1:${app.port}` }), 403);
  assert.equal(await get('/api/state', { host: `127.0.0.1:${app.port}` }), 403);
  assert.equal(await get('/mcp/guess', { host: `127.0.0.1:${app.port}` }), 404);
  assert.equal(await get('/../package.json', { host: `127.0.0.1:${app.port}` }), 404);
  await app.close();
});

test('Gemini: agy is called correctly, its settings keep what was there', async () => {
  const home = temp(), p = gemini.paths(home), bin = join(home, 'agy'), out = join(home, 'seen.json');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(home, '.gemini/config'), { recursive: true });
  writeFileSync(p.mcp, '{"mcpServers":{"other":{"command":"x"}}}');
  gemini.setup('http://u', true, p); gemini.setup('http://u', true, p);
  assert.deepEqual(JSON.parse(readFileSync(p.mcp)), { mcpServers: { other: { command: 'x' }, moonmix: { serverUrl: 'http://u' } } });
  assert.deepEqual(JSON.parse(readFileSync(p.settings)).permissions.allow, ['mcp(moonmix/*)']);
  assert.ok(gemini.isSetUp('http://u', p) && existsSync(`${p.mcp}.before-moonmix`));
  gemini.setup('http://u', false, p);
  assert.deepEqual(JSON.parse(readFileSync(p.mcp)), { mcpServers: { other: { command: 'x' } } });
  writeFileSync(p.mcp, '{broken');
  assert.throws(() => gemini.setup('http://u', true, p), /left unchanged/);
  assert.equal(readFileSync(p.mcp, 'utf8'), '{broken');

  const oldHome = process.env.HOME;
  process.env.HOME = temp(); process.env.GEMINI_API_KEY = 'x';
  try {
    gemini.setup('http://u', true);
    writeFileSync(bin, `#!${process.execPath}
let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{require('fs').writeFileSync(${JSON.stringify(out)},JSON.stringify({args:process.argv.slice(2),in:JSON.parse(s),key:process.env.GEMINI_API_KEY}));
const o=x=>console.log(JSON.stringify(x));o({event:'init',conversation_id:'c1',init:{}});o({event:'step_update',step_update:{conversation_id:'c1',step_index:1,state:'ACTIVE',step_type:'agent',text_delta:'Hal'}});o({event:'step_update',step_update:{step_index:1,text_delta:'lo'}});o({event:'result',result:{conversation_id:'c1',status:'SUCCESS',response:'Hallo'}});});`);
    chmodSync(bin, 0o755);
    let text = '';
    const r = await gemini.run({ text: 'mix', settings: { agyPath: bin }, dir: home, mcpUrl: 'http://u', resume: 'c0', onText: (x) => text += x });
    assert.equal(text, 'Hallo'); assert.equal(r.resume, 'c1');
    const seen = JSON.parse(readFileSync(out));
    assert.deepEqual(seen.args.slice(-2), ['--conversation', 'c0']); assert.equal(seen.in.message.content, 'mix'); assert.equal(seen.key, undefined);
  } finally { process.env.HOME = oldHome; delete process.env.GEMINI_API_KEY; }
});

test("LUNA's own undo history: back to a checkpoint and forward again", async () => {
  const daw = await demoDaw(), native = LunaDaw.prototype;
  const { slot } = await daw.insertPlugin('t5', 'uaudio_channel_comp');
  const threshold = async () => (await daw.params('t5', slot)).find((p) => p.name === 'Threshold').normalized;
  const a = await native.checkpoint.call(daw), was = await threshold();
  const [r] = await daw.setParams('t5', slot, [{ id: 'threshold', to: '-18 dB' }]);
  assert.equal(r.now, '-18.0 dB');
  const b = await native.checkpoint.call(daw), now = await threshold();
  assert.notEqual(a, b);
  await native.restore.call(daw, a); assert.equal(await threshold(), was);
  await native.restore.call(daw, b); assert.equal(await threshold(), now);
  await daw.writeAutomation('t5', { what: 'param', slot, param: 'threshold' }, [{ sec: 0, value: 0.2 }, { sec: 4, value: 0.8 }]);
  assert.equal(await threshold(), now);
  await daw.writeAutomation(daw.luna.sessions.current().master.id, { what: 'pan' }, [{ sec: 0, value: 0 }, { sec: 4, value: 50 }]);
  await daw.close();
});

test('text tool calls and context trimming', () => {
  assert.deepEqual(textCalls('[TOOL_CALLS] [{"name":"measure","arguments":{}}]').calls, [{ name: 'measure', arguments: {} }]);
  assert.equal(textCalls('Just <b>text</b>').calls.length, 0);
  const m = [{ role: 'system', content: 's' }];
  for (let i = 0; i < 20; i++) m.push({ role: 'user', content: `q${i}` }, { role: 'assistant', content: '', tool_calls: [{ id: `${i}` }] }, { role: 'tool', tool_call_id: `${i}`, content: 'x'.repeat(5000) });
  trim(m, 9000);
  assert.ok(JSON.stringify(m).length < 9100); assert.equal(m[0].role, 'system'); assert.equal(m[1].role, 'user'); assert.equal(m.at(-1).content.length, 5000);
});
