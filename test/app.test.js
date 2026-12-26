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
import { History } from '../src/history.js';
import { openInTerminal } from '../src/providers/cli.js';
import * as gemini from '../src/providers/gemini.js';
import { match } from '../src/presets.js';
import { complete, textCalls, trim } from '../src/providers/openai.js';
import * as claude from '../src/providers/claude.js';
import { transcript } from '../src/chats.js';
import { sections } from '../src/tools.js';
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
  assert.equal((await api('POST', 'goto', { index: 0 })).status, 200);
  assert.equal((await vocal()).gain_db, -8); assert.equal((await vocal()).inserts?.length ?? 0, 0);
  assert.equal((await api('POST', 'goto', { index: 2 })).status, 200);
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
  assert.match(app.withNotes('hi'), /Lieblingssong/);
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
  const home = temp(), p = gemini.paths(home), out = join(home, 'seen.json');
  let bin = join(home, 'agy');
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
  const oldProfile = process.env.USERPROFILE;
  process.env.HOME = process.env.USERPROFILE = temp(); process.env.GEMINI_API_KEY = 'x';
  try {
    gemini.setup('http://u', true);
    const script = join(home, 'agy.cjs'), win = process.platform === 'win32';
    writeFileSync(script, `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{require('fs').writeFileSync(${JSON.stringify(out)},JSON.stringify({args:process.argv.slice(2),in:JSON.parse(s),key:process.env.GEMINI_API_KEY}));
const o=x=>console.log(JSON.stringify(x));o({event:'init',conversation_id:'c1',init:{}});o({event:'step_update',step_update:{conversation_id:'c1',step_index:1,state:'ACTIVE',step_type:'agent',text_delta:'Hal'}});o({event:'step_update',step_update:{step_index:1,text_delta:'lo'}});o({event:'result',result:{conversation_id:'c1',status:'SUCCESS',response:'Hallo'}});});`);
    if (win) writeFileSync((bin += '.cmd'), `@"${process.execPath}" "${script}" %*\r\n`);
    else { writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`); chmodSync(bin, 0o755); }
    let text = '';
    const r = await gemini.run({ text: 'mix', settings: { agyPath: bin }, dir: home, mcpUrl: 'http://u', resume: 'c0', onText: (x) => text += x });
    assert.equal(text, 'Hallo'); assert.equal(r.resume, 'c1');
    const seen = JSON.parse(readFileSync(out));
    assert.deepEqual(seen.args.slice(-2), ['--conversation', 'c0']); assert.equal(seen.in.message.content, 'mix'); assert.equal(seen.key, undefined);
  } finally { process.env.HOME = oldHome; if (oldProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = oldProfile; delete process.env.GEMINI_API_KEY; }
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

test('history: raw, mix and master, step by step, new work after going back', async () => {
  const srv = await fakeServer([
    call('set_mix', { changes: [{ channel: 'Vocal', gain_db: -4 }] }), call('set_mix', { changes: [{ channel: 'Bass', gain_db: -5 }] }), call('insert_plugin', { channel: 'MASTER', plugin_id: 'uaudio_limiter' }), { role: 'assistant', content: 'ok' },
    call('set_mix', { changes: [{ channel: 'Kick', gain_db: -9 }] }), call('undo', {}), call('undo', {}), { role: 'assistant', content: 'ok' },
  ]);
  const { app, api, chat, store } = await start({ provider: 'openai', openaiUrl: srv.url, openaiModel: 'm' });
  const look = async () => { const { session, history } = (await api('GET', 'session')).data, c = (n) => session.channels.find((x) => x.name === n); return { v: c('Vocal').gain_db, b: c('Bass').gain_db, k: c('Kick').gain_db, m: c('Main Output').inserts?.length ?? 0, history }; };
  const go = async (index) => { const r = await api('POST', 'goto', { index }); assert.equal(r.status, 200, r.data.error); };
  await chat('Mix und Master');
  let s = await look();
  assert.deepEqual(s.history.marks, { raw: 0, mix: 2, master: 3 });
  assert.deepEqual(s.history.points.map((p) => p.where), [undefined, 'Vocal', 'Bass', 'MASTER']);
  assert.equal(JSON.stringify(s.history).includes('token'), false);
  await go(0); s = await look(); assert.deepEqual([s.v, s.b, s.m, s.history.pos], [-8, 2, 0, 0]);
  await go(1); s = await look(); assert.deepEqual([s.v, s.b, s.m], [-4, 2, 0]);
  await go(3); s = await look(); assert.deepEqual([s.v, s.b, s.m], [-4, -5, 1]);
  await go(2); s = await look(); assert.deepEqual([s.v, s.b, s.m], [-4, -5, 0]);
  assert.equal((await api('POST', 'goto', { index: 9 })).data.error, 'no_state');
  // A restarted app finds its way back.
  const again = new App({ store, port: 0, daws: app.daws });
  await again.recall(app.daws.luna);
  assert.equal(again.history.view().points.length, 4); assert.equal(again.history.pos, 2);
  await chat('Weiter');
  assert.match(srv.seen[4].body.messages.at(-1).content, /earlier or later state/);
  assert.match(srv.seen.at(-1).body.messages.at(-1).content, /Nothing of yours/, 'the AI may not undo earlier rounds');
  s = await look(); assert.equal(s.k, 0); assert.equal(s.history.pos, 2); assert.equal(s.history.marks.master, null);
  srv.close(); await app.close();
});

test('history follows edits made by hand in LUNA', async () => {
  const daw = await demoDaw(), native = LunaDaw.prototype;
  for (const k of ['checkpoint', 'restore', 'locate']) daw[k] = native[k].bind(daw);
  const { slot } = await daw.insertPlugin('t5', 'uaudio_channel_comp'), set = (to) => daw.setParams('t5', slot, [{ id: 'threshold', to }]);
  const now = async () => (await daw.params('t5', slot)).find((p) => p.name === 'Threshold').normalized.toFixed(1);
  const h = new History();
  await h.begin(daw); const raw = await now();
  await set('-18 dB'); await h.add(daw, { tool: 'x' }); const one = await now();
  h.release(); await set('-42 dB'); const hand = await now();
  await h.go(daw, 0); assert.equal(await now(), raw);
  assert.deepEqual(h.points.map((p) => p.kind), ['raw', 'step', 'hand']);
  await h.go(daw, 2); assert.equal(await now(), hand);
  await h.go(daw, 1); assert.equal(await now(), one);
  h.release(); await set('-6 dB'); h.release(); await h.begin(daw);
  assert.equal(h.points[h.pos].kind, 'hand'); await h.go(daw, 0); assert.equal(await now(), raw);
  await daw.close();
});

test('own states: saved by name after work by hand, back to raw and to them again', async () => {
  const srv = await fakeServer([call('set_mix', { changes: [{ channel: 'Vocal', gain_db: -4 }] }), call('insert_plugin', { channel: 'MASTER', plugin_id: 'uaudio_limiter' }), { role: 'assistant', content: 'ok' }, call('set_mix', { changes: [{ channel: 'Kick', gain_db: -9 }] }), { role: 'assistant', content: 'ok' }]);
  const { app, api, chat, store } = await start({ provider: 'openai', openaiUrl: srv.url, openaiModel: 'm' }), daw = app.daws.luna;
  const vocal = async () => (await api('GET', 'session')).data.session.channels.find((c) => c.name === 'Vocal');
  const byHand = async (gain_db) => { await daw.setMix([{ id: 't5', gain_db }], 'Hand'); await daw.checkpoint(); };
  await chat('Mix und Master');
  await byHand(-1);
  let r = await api('POST', 'save-state', { name: ' Mein Stand ' });
  assert.equal(r.status, 200, r.data.error);
  assert.deepEqual(r.data.history.points.map((p) => p.saved ?? p.kind), ['raw', 'step', 'step', 'Mein Stand']);
  assert.deepEqual(r.data.history.marks, { raw: 0, mix: 1, master: 2 });
  for (const [index, gain] of [[0, -8], [3, -1], [2, -4], [3, -1]]) { assert.equal((await api('POST', 'goto', { index })).status, 200); assert.equal((await vocal()).gain_db, gain); }
  // The same name moves on to the new state; the old one stays as a step.
  await byHand(-2);
  r = await api('POST', 'save-state', { name: 'Mein Stand' });
  assert.deepEqual(r.data.history.points.map((p) => p.saved ?? p.kind), ['raw', 'step', 'step', 'hand', 'Mein Stand']);
  // Another song in between does not make Moonmix forget it.
  store.write('history.json', [{ key: 'luna:other', points: [], pos: 0 }, ...app.histories()]);
  const again = new App({ store, port: 0, daws: app.daws });
  await again.recall(daw);
  assert.equal(again.history.view().points.at(-1).saved, 'Mein Stand');
  assert.equal((await api('POST', 'save-state', { name: ' ' })).status, 400);
  // New work from an earlier state cuts it off, and Moonmix says so.
  await api('POST', 'goto', { index: 0 });
  await chat('Neu');
  assert.deepEqual(app.log.find((e) => e.type === 'lost').names, ['Mein Stand']);
  srv.close(); await app.close();
});

test('presets: a finished mix and master on another song', async () => {
  const { app, api, store } = await start(), daw = app.daws.luna;
  const wait = async () => { while (app.running) await new Promise((r) => setTimeout(r, 20)); };
  const look = async () => { const { channels } = (await api('GET', 'session')).data.session; return Object.fromEntries(channels.map((c) => [c.name, c])); };
  const value = async (c, slot, name) => (await daw.params(c.id, slot)).find((p) => p.name === name).value;
  const start0 = await look(), master = Object.values(start0).find((c) => c.kind === 'master');
  // The mix: levels, a compressor, a bus with a send, a limiter on the master.
  await daw.setMix([{ id: start0.Vocal.id, gain_db: -3, pan: 10 }], 'x');
  const { slot } = await daw.insertPlugin(start0.Vocal.id, 'uaudio_channel_comp');
  await daw.setParams(start0.Vocal.id, slot, [{ id: 'threshold', to: '-20 dB' }, { id: 'mode', to: 'Opto' }]);
  const threshold = await value(start0.Vocal, slot, 'Threshold');
  await daw.insertPlugin(start0.Vocal.id, 'uaudio_channel_eq');
  const bus = await daw.createBus('Hall', 'x');
  await daw.setSend(start0.Vocal.id, bus.id, { gain_db: -9 }, 'x');
  const lim = await daw.insertPlugin(master.id, 'uaudio_limiter');
  await daw.setParams(master.id, lim.slot, [{ id: 'gain', normalized: 0.25 }]);
  await daw.bypassPlugin(master.id, lim.slot, true);
  const amp = start0['Guitar L'].inserts[0];
  assert.equal((await api('POST', 'preset-save', { name: 'Rock', mix: true, master: true, without: [`${start0['Guitar L'].id}/${amp.slot}`] })).status, 200);
  await wait();
  const [p] = (await api('GET', 'state')).data.presets;
  assert.deepEqual(p.channels.find((c) => c.name === 'Vocal').plugins, ['LUNA Compressor', 'LUNA EQ']);
  assert.deepEqual([p.channels.find((c) => c.name === 'Guitar L').plugins, p.channels.find((c) => c.name === 'Guitar R').plugins, p.channels.find((c) => c.name === 'Bass').plugins], [[], ['Demo Guitar Amp'], []]);
  assert.equal((await api('POST', 'preset-save', { name: ' ', mix: true })).status, 400);
  // Another song, with a compressor already there and one plug-in missing.
  const other = await demoDaw();
  app.daws.luna = other;
  const v = (await look()).Vocal, had = await other.insertPlugin(v.id, 'uaudio_channel_comp');
  const plan = (await api('POST', 'preset-plan', { name: 'Rock' })).data;
  assert.equal(plan.map[plan.channels.findIndex((c) => c.name === 'Vocal')], v.id);
  assert.equal(plan.map[plan.channels.findIndex((c) => c.name === 'Hall')], 'new');
  const saved = app.presets.get('rock');
  saved.channels.find((c) => c.name === 'Snare').inserts.push({ plugin: 'Gone', pluginId: 'gone', values: {} });
  assert.equal((await api('POST', 'preset-apply', { name: 'Rock', map: plan.map })).status, 200);
  await wait();
  const now = await look(), m = Object.values(now).find((c) => c.kind === 'master');
  assert.deepEqual([now.Vocal.gain_db, now.Vocal.pan, now.Vocal.inserts.map((i) => i.plugin)], [-3, 10, ['LUNA Compressor', 'LUNA EQ']]);
  assert.equal(await value(now.Vocal, had.slot, 'Threshold'), threshold);
  assert.equal(await value(now.Vocal, had.slot, 'Mode'), 'Opto');
  assert.deepEqual(now.Vocal.sends.map((s) => [s.to, s.gain_db]), [['Hall', -9]]);
  assert.deepEqual([m.inserts[0].plugin, m.inserts[0].bypassed, await value(m, m.inserts[0].slot, 'Gain')], ['LUNA Limiter', true, '6.0 dB']);
  assert.deepEqual(app.log.at(-1), { type: 'preset', problems: [{ channel: 'Snare', what: 'Gone', error: 'not_installed' }] });
  const h = (await api('GET', 'state')).data.history;
  assert.deepEqual(h.marks, { raw: 0, mix: 1, master: 2 });
  await api('POST', 'goto', { index: 0 }); assert.equal((await look()).Vocal.gain_db, -8);
  // Presets survive a restart and belong to one DAW.
  assert.equal(new App({ store, port: 0, daws: {} }).presets.list().length, 1);
  saved.daw = 'reaper';
  assert.equal((await api('POST', 'preset-plan', { name: 'Rock' })).data.error, 'preset_daw');
  assert.deepEqual((await api('POST', 'preset-delete', { name: 'Rock' })).data.presets, []);
  await app.close(); await daw.close();
});

test('presets: finds the track that fits', () => {
  const from = [{ name: 'Vocal', kind: 'audio' }, { name: 'Kick In', kind: 'audio' }, { name: 'Gtr', kind: 'audio' }, { name: 'Hall', kind: 'bus' }, { name: 'MASTER', kind: 'master' }];
  const to = [{ id: '1', name: 'Lead Vocal', kind: 'audio' }, { id: '2', name: 'kick-in', kind: 'audio' }, { id: '3', name: 'Gtr L', kind: 'audio' }, { id: '4', name: 'Gtr R', kind: 'audio' }, { id: 'm', name: 'MASTER', kind: 'master' }];
  assert.deepEqual(match(from, to), ['1', '2', '', 'new', 'master']);
});

test('own states in LUNA, also after undo by hand', async () => {
  const daw = await demoDaw(), native = LunaDaw.prototype;
  for (const k of ['checkpoint', 'restore', 'locate']) daw[k] = native[k].bind(daw);
  const { slot } = await daw.insertPlugin('t5', 'uaudio_channel_comp'), set = (to) => daw.setParams('t5', slot, [{ id: 'threshold', to }]);
  const now = async () => (await daw.params('t5', slot)).find((p) => p.name === 'Threshold').normalized.toFixed(1);
  const h = new History();
  await h.begin(daw); const raw = await now();
  await set('-18 dB'); const middle = await now(), uid = await daw.checkpoint();
  await set('-42 dB'); const end = await now();
  await h.name(daw, 'Ende');
  await daw.restore(uid); // As with undo in LUNA itself.
  await h.name(daw, 'Mitte');
  assert.deepEqual(h.points.map((p) => p.saved), [undefined, 'Mitte', 'Ende']);
  await h.go(daw, 0); assert.equal(await now(), raw);
  await h.go(daw, 2); assert.equal(await now(), end);
  await h.go(daw, 1); assert.equal(await now(), middle);
  await daw.close();
});

test('the sign-in button starts the program in a terminal', { skip: !process.env.CI || process.platform === 'linux' }, async () => {
  const dir = temp(), out = join(dir, 'ran.txt'), win = process.platform === 'win32', bin = join(dir, win ? 'my claude.cmd' : 'my claude');
  writeFileSync(bin, win ? `@echo ok> "${out}"\r\n@exit\r\n` : `#!/bin/sh\necho ok > "${out}"\n`);
  chmodSync(bin, 0o755);
  await openInTerminal(bin);
  for (let i = 0; i < 600 && !existsSync(out); i++) // The first start of the Terminal can take a while.
    await new Promise((r) => setTimeout(r, 200));
  assert.ok(existsSync(out));
});

test('text tool calls and context trimming', () => {
  assert.deepEqual(textCalls('[TOOL_CALLS] [{"name":"measure","arguments":{}}]').calls, [{ name: 'measure', arguments: {} }]);
  assert.equal(textCalls('Just <b>text</b>').calls.length, 0);
  const m = [{ role: 'system', content: 's' }];
  for (let i = 0; i < 20; i++) m.push({ role: 'user', content: `q${i}` }, { role: 'assistant', content: '', tool_calls: [{ id: `${i}` }] }, { role: 'tool', tool_call_id: `${i}`, content: 'x'.repeat(5000) });
  trim(m, 9000);
  assert.ok(JSON.stringify(m).length < 9100); assert.equal(m[0].role, 'system'); assert.equal(m[1].role, 'user'); assert.equal(m.at(-1).content.length, 5000);
});

test('a conversation belongs to its song and goes on after a restart', async () => {
  const ok = (content) => ({ role: 'assistant', content });
  const srv = await fakeServer([ok('Merke ich mir.'), ok('Neuer Song.'), ok('Ja, der Refrain.'), ok('Weiter.'), ok('Neu.')]);
  const { app, api, chat, store } = await start({ provider: 'openai', openaiUrl: srv.url, openaiModel: 'm' }), daw = app.daws.luna;
  const status = daw.status.bind(daw), song = (id) => { daw.status = async () => ({ session: id, id }); };
  const texts = (a) => a.log.filter((e) => e.text).map((e) => e.text), sent = (i) => srv.seen[i].body.messages.map((m) => m.content);
  song('raven');
  await chat('Automation nur im Refrain');
  song('other');
  await chat('Hallo'); // The other song was opened without Moonmix noticing.
  assert.deepEqual(texts(app), ['Hallo', 'Neuer Song.']);
  assert.equal(sent(1).length, 2, 'nothing of the first song');
  await app.close();
  const again = await new App({ store, port: 0, daws: { luna: daw } }).listen(), talk = async (text) => { await again.chat(text); };
  assert.deepEqual(texts(again), ['Hallo', 'Neuer Song.'], 'there before the DAW is');
  song('raven');
  await again.openSong(daw);
  assert.deepEqual(texts(again), ['Automation nur im Refrain', 'Merke ich mir.']);
  await talk('Weißt du noch?');
  assert.ok(sent(2).includes('Automation nur im Refrain') && sent(2).includes('Merke ich mir.'));
  assert.match(sent(2).at(-1), /Time has passed/);
  // An AI that was not there hears what was said.
  again.memory = {};
  await talk('Und jetzt?');
  assert.match(sent(3).at(-1), /User: Automation nur im Refrain\nYou: Merke ich mir\.[^]*Und jetzt\?$/);
  // Saved under a new name it is the same song.
  song('raven 2'); daw.pathIsId = true;
  await again.openSong(daw);
  assert.equal(texts(again).length, 6);
  assert.ok(again.chats.get('luna:raven') && again.chats.get('luna:raven 2'));
  again.newChat();
  assert.equal(again.chats.get('luna:raven 2'), null);
  await talk('Von vorn');
  assert.equal(sent(4).at(-1), 'Von vorn');
  daw.status = status;
  srv.close(); await again.close();
});

test('Claude: a conversation it has forgotten is told again', { skip: process.platform === 'win32' }, async () => {
  const dir = temp(), bin = join(dir, 'claude');
  writeFileSync(bin, `#!/bin/sh\nin=$(cat)\ncase "$*" in *--resume*) echo '{"type":"result","subtype":"error","is_error":true,"errors":["No conversation found with session ID"]}';; *) printf '{"type":"result","subtype":"success","session_id":"new","result":"%s"}\\n' "$in"; echo "$in" > '${dir}/heard';; esac\n`);
  chmodSync(bin, 0o755);
  const r = await claude.run({ text: 'weiter', retold: 'alles, dann weiter', settings: { claudePath: bin }, dir, mcpUrl: 'x', resume: 'old', onText() {} });
  assert.equal(r.resume, 'new');
  assert.equal(readFileSync(join(dir, 'heard'), 'utf8').trim(), 'alles, dann weiter');
});

test('a long conversation is retold from its newest part, and markers know where their part ends', () => {
  const log = Array.from({ length: 100 }, (_, i) => ({ type: 'user', text: `Nummer ${i}` }));
  const t = transcript(log, 100);
  assert.ok(t.length <= 100 && t.endsWith('Nummer 99') && !t.includes('Nummer 1\n'));
  assert.deepEqual(sections({ length_s: 30, markers: [{ name: 'A', sec: 0 }, { name: 'R', sec: 5, end_sec: 9, region: true }, { name: 'B', sec: 12 }] }).map((m) => m.end_sec), [12, 9, 30]);
});

test('an answer that broke off is not forgotten, and stays readable for the server', () => {
  const calls = [{ id: 'a' }, { id: 'b' }], sys = { role: 'system', content: 's' }, u = { role: 'user', content: 'u' }, asks = { role: 'assistant', content: '', tool_calls: calls }, a = { role: 'tool', tool_call_id: 'a', content: '1' };
  assert.deepEqual(complete([sys, u]), [sys]);
  assert.deepEqual(complete([sys, u, asks, a, { role: 'assistant', content: '' }]).slice(0, 4), [sys, u, asks, a]);
  assert.deepEqual(complete([sys, u, asks, a, { role: 'tool', tool_call_id: 'b', content: '2' }, u, asks, a]).at(-1).tool_call_id, 'b');
  assert.equal(complete([sys, u, asks, a, u]).length, 5);
});

test('LUNA: automation changes only its span, and times of a part are those of the song', async () => {
  const { app } = await start(), daw = app.daws.luna, box = app.toolbox;
  const points = async () => { const { controls: [c] } = await daw.automated('t5', { what: 'gain' }); await c.automation.load(); return c.automation.breakpoints.map((b) => b.value); };
  await box.call('write_automation', { channel: 't5', target: 'gain', points: [{ sec: 4, value: -3 }, { sec: 8, value: -3 }] });
  assert.deepEqual(await points(), [-8, -3, -3, -8]);
  await box.call('write_automation', { channel: 't5', target: 'gain', points: [{ sec: 5, value: 0 }, { sec: 6, value: 0 }] });
  assert.deepEqual(await points(), [-8, -3, -3, 0, 0, -3, -3, -8]);
  await assert.rejects(box.call('write_automation', { channel: 't5', target: 'pan', points: [{ sec: 5, value: 200 }] }), /between -100 and 100/);
  const m = await box.call('measure', { channels: ['t5'], start_sec: 4, end_sec: 8, timeline: true });
  assert.equal(Object.values(m.loudness_over_time)[0][0].sec, 4);
  await app.close();
});
