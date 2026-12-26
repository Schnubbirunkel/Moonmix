import { createServer } from 'node:http';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { Chats, transcript } from './chats.js';
import { DEFAULTS } from './config.js';
import { LunaDaw } from './daw/luna.js';
import { ReaperDaw, defaultReaperDir, installBridge } from './daw/reaper.js';
import { History } from './history.js';
import { Presets, capture, apply, match, summary } from './presets.js';
import { measureFiles } from './measure.js';
import { serveMcp } from './mcp.js';
import { openInTerminal } from './providers/cli.js';
import * as claude from './providers/claude.js';
import * as gemini from './providers/gemini.js';
import * as openai from './providers/openai.js';
import { Speech } from './speech.js';
import { Toolbox } from './tools.js';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const EDITABLE = Object.keys(DEFAULTS);
const PORT = 4760;

export class App {
  constructor({ store, daws, port = PORT, demo = false, toolbox = {} }) {
    Object.assign(this, { store, port, demo });
    this.daws = daws ?? {};
    this.clients = new Set();
    this.runDir = join(store.dir, 'run');
    mkdirSync(this.runDir, { recursive: true });
    this.history = new History({
      load: (key) => this.histories().find((h) => h.key === key) ?? null,
      save: (h) => store.write('history.json', [h, ...this.histories().filter((x) => x.key !== h.key)].slice(0, 100)),
      onLost: (names) => this.record({ type: 'lost', names }),
    });
    this.toolbox = new Toolbox({ history: this.history, getDaw: async () => this.daw(), settings: () => store.settings, references: () => store.references, onEvent: (e) => this.onTool(e), ...toolbox });
    this.presets = new Presets(join(store.dir, 'presets'));
    this.speech = new Speech({ dir: join(store.dir, 'speech-parakeet-v3'), send: (e) => this.send(e) });
    this.chats = new Chats(join(store.dir, 'chats'));
    this.lastChat();
  }
  /** Only the desktop app can replace itself, so it brings the updater. */
  useUpdater(updater) { this.updater = Object.assign(updater, { busy: () => Boolean(this.running), send: (e) => this.send(e) }); }
  daw() {
    const id = this.store.settings.daw;
    return (this.daws[id] ??= id === 'reaper' ? new ReaperDaw({ reaperDir: this.store.settings.reaperDir || defaultReaperDir() }) : new LunaDaw());
  }
  get mcpUrl() { return `http://127.0.0.1:${this.port}/mcp/${this.store.settings.token}`; }
  /** Without `saved` it is an empty conversation. */
  openChat(saved, song = saved?.key) {
    Object.assign(this, { log: saved?.log ?? [], memory: saved?.memory ?? {}, song, moved: false, resumed: Boolean(saved?.log.length) });
    this.toolbox.reset();
  }
  lastChat() { this.openChat(this.chats.latest(this.store.settings.daw)); }
  newChat() { this.openChat(undefined, this.song); this.saveChat(); }
  saveChat() {
    if (!this.song) return;
    try { this.chats.save(this.song, this); } catch (e) { console.error(e.message); } // A full disk must not stop the work.
  }
  /** Every song has its own conversation: show the one of the song that is open in the DAW. */
  openSong(daw, fresh = []) { return (this.opening = (this.opening ?? Promise.resolve()).catch(() => {}).then(() => this.findSong(daw, fresh))); }
  async findSong(daw, fresh) {
    const { id, song, session } = await daw.status(), key = `${daw.id}:${song ?? id ?? session}`;
    if (this.song === key) return;
    const saved = this.chats.get(key);
    // Saved for the first time or under a new name, it is still the same song, and the conversation goes with it.
    // Nothing has been opened yet: what was said meanwhile belongs to this song.
    if (!saved && (!this.song || await this.history.same(daw))) { this.song = key; return this.saveChat(); }
    const rest = this.log.filter((e) => !fresh.includes(e));
    if (this.song && rest.length) { this.log = rest; this.saveChat(); }
    this.openChat(saved, key);
    this.log.push(...fresh);
    this.send({ type: 'chat', log: this.log });
  }

  send(event) {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of this.clients) res.write(line);
  }
  /** Events that belong to the conversation are kept, so a reloaded page shows it again. */
  record(event) { this.log.push(event); this.send(event); }
  onTool(e) {
    if (e.type === 'tool') {
      const { args, ...rest } = e;
      const where = args?.channel ?? (Array.isArray(args?.channels) ? args.channels.join(', ') : Array.isArray(args?.changes) ? args.changes.map((c) => c.channel).join(', ') : args?.name);
      this.record({ ...rest, where: where && String(where).slice(0, 120) });
      if (e.state !== 'start' && e.writes !== false) this.send({ type: 'session_changed', history: this.history.view() });
    } else this.send(e);
  }
  /** Streamed text. `fresh` starts a new paragraph block; it may come without text. */
  text(chunk, fresh) {
    this.freshText ||= fresh;
    if (!chunk) return;
    const last = this.log.at(-1), append = !this.freshText && last?.type === 'text';
    if (append) last.text += chunk; else this.log.push({ type: 'text', text: chunk });
    this.freshText = false;
    this.send({ type: 'text', text: chunk, fresh: !append });
  }

  async chat(text) {
    if (this.running) throw new Error('busy');
    const s = this.store.settings, abort = (this.running = new AbortController());
    const said = { type: 'user', text };
    this.record(said);
    this.send({ type: 'running', running: true });
    const round = Math.max(0, ...this.history.points.map((p) => p.round ?? 0)) + 1, title = text.length > 90 ? `${text.slice(0, 88)} …` : text;
    this.toolbox.round = () => ({ round, title });
    try {
      const daw = this.daw();
      await this.openSong(daw, [said]);
      this.saveChat();
      this.history.release();
      await this.toolbox.exclusive(() => this.history.begin(daw));
      const own = this.withNotes(text), before = transcript(this.log.slice(0, this.log.indexOf(said)));
      // For an AI that does not know this conversation yet, or no longer.
      const retold = before ? `[The conversation about this song so far. You are continuing it.]\n${before}\n[End of the conversation so far]\n\n${own}` : own;
      const common = { text: own, retold, settings: s, dir: this.runDir, mcpUrl: this.mcpUrl, toolbox: this.toolbox, signal: abort.signal, onText: (t, fresh) => this.text(t, fresh) };
      // Each AI keeps its own memory of this conversation.
      const mem = (this.memory[s.provider] ??= {});
      if (s.provider === 'openai') mem.history = (await openai.run({ ...common, text: mem.history ? own : retold, history: mem.history })).history;
      else mem.resume = (await (s.provider === 'gemini' ? gemini : claude).run({ ...common, text: mem.resume ? own : retold, resume: mem.resume })).resume;
    } catch (e) {
      if (e.history) (this.memory[s.provider] ??= {}).history = e.history;
      this.record(e.message === 'stopped' ? { type: 'stopped' } : { type: 'error', error: e.message });
    } finally {
      await this.toolbox.queue; // Let a tool that is still working finish.
      this.history.release();
      this.toolbox.round = undefined;
      this.running = undefined;
      this.saveChat();
      this.send({ type: 'running', running: false, history: this.history.view() });
    }
  }
  withNotes(text) {
    const names = this.store.references.map((r) => r.name), notes = [];
    if (names.length) notes.push(`[Attached reference audio, already measured, see get_references: ${names.join('; ')}]`);
    if (this.moved) notes.push('[The user has moved the session to an earlier or later state since your last answer. What you changed may no longer be there: call get_session first.]');
    if (this.resumed) notes.push('[Time has passed since your last answer, and the session may have changed since: call get_session first.]');
    this.moved = this.resumed = false;
    return [text, ...notes].join('\n\n');
  }
  /** One history per session, the latest first. Up to 0.3.0 there was only one in the file. */
  histories() { return [this.store.read('history.json', [])].flat().filter((h) => h?.key); }
  /** After a restart: is there a history for the session that is open now? */
  async recall(daw) {
    if (this.running || this.history.ready) return;
    const { id, session } = await daw.status(), key = `${daw.id}:${id ?? session}`;
    if (this.history.key === key) return;
    if (this.histories().some((h) => h.key === key)) return this.toolbox.exclusive(async () => { await this.history.begin(daw); this.history.release(); });
    Object.assign(this.history, { key: undefined, points: [], pos: 0 });
  }
  /** Show any state between the raw session and the finished master. */
  async goTo(index) {
    if (this.running) throw new Error('busy');
    const daw = this.daw();
    await this.toolbox.exclusive(async () => {
      try { await this.history.go(daw, index); } finally { this.history.release(); this.toolbox.cached = undefined; }
    });
    this.moved = true;
    this.send({ type: 'session_changed', history: this.history.view() });
  }

  /** Something longer that is not a conversation: the window shows it as running, and Stop ends it. */
  async work(fn) {
    if (this.running) throw new Error('busy');
    const { signal } = (this.running = new AbortController());
    this.send({ type: 'running', running: true });
    try {
      return await this.toolbox.exclusive(async () => fn(await this.connected(), signal));
    } catch (e) { this.record(e.message === 'stopped' ? { type: 'stopped' } : { type: 'error', error: e.message }); } finally {
      this.history.release();
      this.toolbox.cached = undefined;
      this.running = undefined;
      this.saveChat();
      this.send({ type: 'running', running: false, history: this.history.view() });
    }
  }
  /** A finished mix or master as a preset for other songs. */
  savePreset({ name: given, mix, master, without = [] }) {
    const name = String(given ?? '').replace(/\p{C}/gu, '').trim().slice(0, 60);
    if (!name || !(mix || master)) throw new Error('empty');
    if (this.running) throw new Error('busy');
    void this.work(async (daw, signal) => {
      this.record({ type: 'tool', state: 'start', name: 'save_preset', where: name });
      try {
        const preset = await capture(daw, { mix: mix === true, master: master === true, without: new Set(without), signal });
        this.presets.save({ name, daw: daw.id, saved: new Date().toISOString(), ...preset });
      } catch (e) { this.record({ type: 'tool', state: 'error', name: 'save_preset', where: name, error: e.message }); return; }
      this.record({ type: 'tool', state: 'done', name: 'save_preset', where: name, writes: true });
      this.send({ type: 'presets', presets: this.presets.list() });
    });
  }
  async planPreset(name) {
    const preset = this.presets.get(name), daw = await this.connected();
    if (preset.daw !== daw.id) throw new Error('preset_daw');
    const { channels } = await this.toolbox.exclusive(() => this.toolbox.session(daw, true));
    return { ...summary(preset), map: match(preset.channels, channels), targets: channels.filter((c) => c.kind !== 'master').map((c) => ({ id: c.id, name: c.name, kind: c.kind })) };
  }
  applyPreset({ name, map = [], mix = true, master = true }) {
    const preset = this.presets.get(name);
    if (this.running) throw new Error('busy');
    void this.work(async (daw, signal) => {
      if (preset.daw !== daw.id) throw new Error('preset_daw');
      this.history.release();
      await this.history.begin(daw);
      this.record({ type: 'tool', state: 'start', name: 'apply_preset', where: name });
      const problems = [];
      try {
        // Mix and master are steps of their own, so Raw, Mix and Master keep working.
        for (const part of ['mix', 'master']) {
          if (!(part === 'mix' ? mix : master) || !preset.channels.some((c) => (c.kind === 'master') === (part === 'master'))) continue;
          try { await apply(daw, preset, { part, map, problems, signal }); } finally { await this.history.add(daw, { tool: 'apply_preset', where: `${name} (${part === 'mix' ? 'Mix' : 'Master'})`, master: part === 'master' }); }
        }
        this.moved = true;
      } catch (e) { this.record({ type: 'tool', state: 'error', name: 'apply_preset', where: name, error: e.message }); return; } finally { this.send({ type: 'session_changed', history: this.history.view() }); }
      this.record({ type: 'tool', state: 'done', name: 'apply_preset', where: name, writes: true });
      this.record({ type: 'preset', problems });
    });
  }

  /** Save the state the DAW shows now, so the user can always come back to it. */
  async saveState(given) {
    if (this.running) throw new Error('busy');
    const name = String(given ?? '').replace(/\p{C}/gu, '').trim().slice(0, 60);
    if (!name) throw new Error('empty');
    const daw = this.daw();
    await this.toolbox.exclusive(async () => { try { await this.history.name(daw, name); } finally { this.history.release(); } });
    return { history: this.history.view() };
  }

  async addReference(name, wav) {
    const file = join(this.runDir, `ref-${Date.now()}.wav`);
    writeFileSync(file, wav);
    try {
      const [m] = await measureFiles([file], { timeline: false });
      if (m.error || m.silent) throw new Error(m.error ?? 'The file is silent');
      const clean = name.replace(/[\p{C}[\]]/gu, '').slice(0, 120) || 'Audio';
      this.store.setReferences([...this.store.references.filter((r) => r.name !== clean), { name: clean, ...m }]);
    } finally { rmSync(file, { force: true }); }
  }

  publicSettings() {
    const { token, openaiKey, ...s } = this.store.settings;
    return { ...s, hasOpenaiKey: Boolean(openaiKey) };
  }
  state() {
    const daw = this.store.settings.daw;
    const s = this.store.settings;
    return {
      settings: this.publicSettings(), references: this.store.references, presets: this.presets.list(), log: this.log, running: Boolean(this.running), update: this.updater?.view() ?? null, speech: this.speech.view(), history: this.history.key?.startsWith(`${daw}:`) ? this.history.view() : null, demo: this.demo,
      reaperDir: defaultReaperDir(), platform: process.platform,
      providers: { claude: Boolean(claude.find(s)), agy: Boolean(gemini.find(s)), agySetUp: gemini.isSetUp(this.mcpUrl) },
    };
  }

  routes = {
    'GET state': () => this.state(),
    'GET session': async () => { const daw = await this.connected(); if (!this.running) await this.openSong(daw); await this.recall(daw); return { session: await this.toolbox.session(daw, true), history: this.history.view() }; },
    'GET models': async () => ({ models: await openai.models(this.store.settings) }),
    'POST chat': (b) => { const text = String(b.text ?? '').trim(); if (!text) throw new Error('empty'); if (this.running) throw new Error('busy'); void this.chat(text); },
    'POST stop': () => { this.running?.abort(); },
    'POST new': () => { if (this.running) throw new Error('busy'); this.newChat(); return this.state(); },
    'POST update-check': async () => { await this.updater?.check(); return this.state(); },
    'POST update': () => { if (!this.updater) throw new Error('not found'); if (this.running) throw new Error('busy'); void this.updater.update(); },
    'POST goto': (b) => this.goTo(b.index),
    'POST save-state': (b) => this.saveState(b.name),
    'POST forget-state': (b) => { if (this.running) throw new Error('busy'); this.history.unname(b.name); return { history: this.history.view() }; },
    'POST preset-save': (b) => { this.savePreset(b); },
    'POST preset-plan': (b) => { if (this.running) throw new Error('busy'); return this.planPreset(b.name); },
    'POST preset-apply': (b) => { this.applyPreset(b); },
    'POST preset-delete': (b) => { this.presets.remove(b.name); return { presets: this.presets.list() }; },
    'POST speech-load': () => { void this.speech.load(); },
    'POST speech-cancel': () => { this.speech.cancel(); },
    'POST speech-remove': () => { this.speech.remove(); return this.state(); },
    'POST speech-warm': () => { this.speech.warm(); },
    'POST measure': async () => { await this.toolbox.call('measure', {}); },
    'POST settings': (b) => {
      if (this.running) throw new Error('busy');
      const changes = Object.fromEntries(Object.entries(b).filter(([k, v]) => EDITABLE.includes(k) && typeof v === typeof DEFAULTS[k]));
      const old = { ...this.store.settings };
      // A stored key goes only to the server it was entered for.
      if (changes.openaiUrl !== undefined && changes.openaiUrl !== old.openaiUrl && changes.openaiKey === undefined) changes.openaiKey = '';
      this.store.save(changes);
      if (changes.reaperDir !== undefined && changes.reaperDir !== old.reaperDir && !this.demo) delete this.daws.reaper;
      if (changes.daw && changes.daw !== old.daw) { this.saveChat(); this.lastChat(); }
      return this.state();
    },
    'POST reaper': () => ({ dir: installBridge(this.store.settings.reaperDir || defaultReaperDir()) }),
    'POST login': async (b) => {
      const program = (b.tool === 'agy' ? gemini : claude).find(this.store.settings);
      if (!program) throw new Error(b.tool === 'agy' ? 'agy_missing' : 'claude_missing');
      await openInTerminal(program);
    },
    'POST gemini': (b) => { gemini.setup(this.mcpUrl, b.on !== false); return this.state(); },
    'POST reference-remove': (b) => { this.store.setReferences(this.store.references.filter((r) => r.name !== b.name)); return this.state(); },
  };
  async connected() { const d = this.daw(); await d.status(); return d; }

  allowed(given) { const a = Buffer.from(String(given ?? '')), b = Buffer.from(this.store.settings.token); return a.length === b.length && timingSafeEqual(a, b); }
  async handle(req, res) {
    const json = (code, data) => res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(data));
    // Only this computer, under its own name: keeps other websites and DNS tricks out.
    if (![`127.0.0.1:${this.port}`, `localhost:${this.port}`].includes(req.headers.host)) return res.writeHead(403).end();
    if (req.headers.origin && ![`http://127.0.0.1:${this.port}`, `http://localhost:${this.port}`].includes(req.headers.origin)) return res.writeHead(403).end();
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    if (path.startsWith('/mcp/')) {
      if (!this.allowed(path.slice(5))) return res.writeHead(404).end();
      return serveMcp(req, res, await body(req, 4e6), this.toolbox, { signal: this.running?.signal });
    }
    if (path.startsWith('/api/')) {
      const name = path.slice(5);
      if (!this.allowed(name === 'events' ? url.searchParams.get('token') : req.headers['x-moonmix'])) return json(403, { error: 'forbidden' });
      if (name === 'events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }).write(': hello\n\n');
        this.clients.add(res);
        const beat = setInterval(() => res.write(': beat\n\n'), 20_000);
        return req.on('close', () => { clearInterval(beat); this.clients.delete(res); });
      }
      try {
        if (name === 'reference' && req.method === 'POST') {
          await this.addReference(decodeURIComponent(req.headers['x-name'] ?? 'Audio'), await body(req, 1.5e9, true));
          return json(200, this.state());
        }
        if (name === 'speech' && req.method === 'POST') {
          const b = await body(req, 4 * 16000 * 300, true); // 5 minutes at most.
          return json(200, { text: await this.speech.transcribe(new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length - (b.length % 4)))) });
        }
        const route = this.routes[`${req.method} ${name}`];
        if (!route) return json(404, { error: 'not found' });
        return json(200, (await route(req.method === 'POST' ? JSON.parse((await body(req, 1e6)) || '{}') : {})) ?? { ok: true });
      } catch (e) { return json(400, { error: e.message }); }
    }
    const file = path === '/' ? 'index.html' : path.slice(1);
    if (!['index.html', 'app.js', 'i18n.js', 'style.css', 'icon.svg'].includes(file)) return res.writeHead(404).end();
    const security = { 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store', 'content-security-policy': "default-src 'self'; img-src 'self' data:; media-src blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'" };
    const content = readFileSync(join(PUBLIC, file));
    if (file === 'index.html') return res.writeHead(200, { ...security, 'content-type': 'text/html; charset=utf-8' }).end(content.toString().replace('__TOKEN__', this.store.settings.token));
    return res.writeHead(200, { ...security, 'content-type': `${TYPES[extname(file)]}; charset=utf-8` }).end(content);
  }
  listen() {
    this.server = createServer((req, res) => this.handle(req, res).catch((e) => { if (!res.headersSent) res.writeHead(500); res.end(e.message); }));
    this.server.requestTimeout = 0;
    return new Promise((resolve, reject) => this.server.once('error', reject).listen(this.port, '127.0.0.1', () => { this.port = this.server.address().port; resolve(this); }));
  }
  async close() { this.saveChat(); this.running?.abort(); this.speech.cancel(); this.speech.close(); for (const c of this.clients) c.end(); this.server?.closeAllConnections(); this.server?.close(); await Promise.all(Object.values(this.daws).map((d) => d.close())); }
}
function body(req, limit, raw) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('The file is too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { const b = Buffer.concat(chunks); resolve(raw ? b : b.toString('utf8')); }).on('error', reject);
  });
}
