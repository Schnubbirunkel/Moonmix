// What the AI can do. The same tools serve Claude, Gemini and OpenAI-compatible servers.
// Deliberately missing: anything that edits clips, notes or takes, records, or deletes tracks.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { compare } from './analysis.js';
import { measureFiles } from './measure.js';

const S = (description) => ({ type: 'string', description });
const N = (description) => ({ type: 'number', description });
const B = (description) => ({ type: 'boolean', description });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const list = (items, description) => ({ type: 'array', items, description });
const CH = S('Channel name or id from get_session');
const SLOT = S('Slot id of the plug-in from get_session (inserts[].slot)');
const RANGE = { start_sec: N('Start in seconds. Default: song start'), end_sec: N('End in seconds. Default: song end'), start_bar: N('Start at this bar instead'), end_bar: N('End at the start of this bar instead') };
const TARGET = { channel: CH, target: { type: 'string', enum: ['gain', 'pan', 'plugin_param'], description: 'What to automate' }, slot: S('For plugin_param: slot id'), param: S('For plugin_param: parameter name or id') };

const COLUMNS = ['channel', 'lufs', 'lufs_st_max', 'true_peak', 'crest', 'lra', 'active_%', 'side_%', 'correlation', 'L-R_db', 'sub', 'bass', 'upper_bass', 'low_mid', 'mid', 'high_mid', 'presence', 'sibilance', 'air'];
const row = (name, m) => (m.error ? [name, `error: ${m.error}`] : m.silent ? [name, 'silent'] : [name, m.lufs_integrated, m.lufs_short_term_max, m.true_peak_dbtp, m.crest_db, m.loudness_range_lu, m.active_percent, m.side_percent ?? 0, m.correlation ?? 1, m.left_minus_right_db ?? 0, ...Object.values(m.band_balance_db)]);
const LEGEND = 'Bands are dB relative to the channel\'s own total: sub 20-60 Hz, bass 60-120, upper_bass 120-250, low_mid 250-500, mid 500-1k, high_mid 1-2.5k, presence 2.5-5k, sibilance 5-9k, air 9-20k. active_% = share of the time the channel plays.';

const TOOLS = [
  ['get_session', 'Read the open session: tempo, length, markers and regions with their start (sec, bar) and end (end_sec), every track, bus, folder and the master with level, pan, inserts, sends and routing. Call this first.', obj({}), false],
  ['measure', `Render channels offline as they are now and measure loudness, peaks, dynamics, stereo and frequency balance. Takes a while: ask for what you need in one call. ${LEGEND}`, obj({
    channels: list(CH, 'Channels to measure. Leave out for all channels and the master'), ...RANGE,
    point: { type: 'string', enum: ['post_pan', 'post_effects', 'pre_effects'], description: 'post_pan (default): after inserts and fader. The others work in LUNA only' },
    timeline: B('Also return loudness over time, for one or two channels'),
  }), false],
  ['get_references', 'Measurements of the reference songs or audio files the user attached.', obj({}), false],
  ['compare_to_reference', 'Render the master and compare it with a reference song. Tells per frequency band, loudness, dynamics and stereo width what to add or take away.', obj({ reference: S('Name of the reference. Default: the newest'), ...RANGE }), false],
  ['set_mix', 'Set faders, pans, mutes and solos of one or many channels in one undo step. Values are absolute.', obj({
    changes: list(obj({
      channel: CH, gain_db: N('Fader in dB, -144 to 12'), pan: N('-100 left, 0 centre, 100 right'), pan_left: N('Stereo channels: pan of the left side'), pan_right: N('Stereo channels: pan of the right side'),
      width: N('REAPER only: stereo width in percent, -100 to 100'), mute: B(''), solo: B(''),
    }, ['channel'])),
  }, ['changes']), true],
  ['list_plugins', 'Search installed plug-ins, built-in ones and VST/AU alike. Search one or two words such as "EQ", "compressor", "limiter", "reverb", or a product name.', obj({ search: S('Words to look for'), instruments: B('true: instruments instead of effects'), channel: S('LUNA: only plug-ins that fit this channel') }), false],
  ['insert_plugin', 'Load a plug-in on a channel, after the ones already there.', obj({ channel: CH, plugin_id: S('id from list_plugins'), slot: S('Optional. LUNA: a free slot such as "effect_3", or "console", "tape". REAPER: position, 0 = first'), preset: S('Optional: exact preset name') }, ['channel', 'plugin_id']), true],
  ['remove_plugin', 'Remove a plug-in from a channel.', obj({ channel: CH, slot: SLOT }, ['channel', 'slot']), true],
  ['bypass_plugin', 'Switch a plug-in off or on without removing it.', obj({ channel: CH, slot: SLOT, bypassed: B('true = off') }, ['channel', 'slot', 'bypassed']), true],
  ['move_plugin', 'Change the order of plug-ins on a channel.', obj({ channel: CH, slot: SLOT, to: S('LUNA: a free slot id. REAPER: new position, 0 = first') }, ['channel', 'slot', 'to']), true],
  ['get_plugin_params', 'List a plug-in\'s parameters with their current values. Use search on large plug-ins.', obj({ channel: CH, slot: SLOT, search: S('Only parameters whose name contains one of these words'), offset: N('Skip this many') }, ['channel', 'slot']), false],
  ['set_plugin_params', 'Set parameters of a plug-in. Give the value as the plug-in should display it, with its unit, e.g. "-18 dB", "2.5 kHz", "30 ms", "4:1", "On". The answer shows what the plug-in really displays afterwards: check it.', obj({
    channel: CH, slot: SLOT,
    params: list(obj({ param: S('Parameter name or id'), value: S('Value as displayed'), normalized: N('0 to 1, only if the display value is unknown') }, ['param'])),
  }, ['channel', 'slot', 'params']), true],
  ['list_presets', 'List presets of a loaded plug-in (LUNA).', obj({ channel: CH, slot: SLOT, search: S('Words to look for') }, ['channel', 'slot']), false],
  ['load_preset', 'Load a preset by its exact name.', obj({ channel: CH, slot: SLOT, name: S('Preset name') }, ['channel', 'slot', 'name']), true],
  ['create_bus', 'Create a stereo bus, for groups or for effects such as reverb and delay.', obj({ name: S('Name') }, ['name']), true],
  ['set_output', 'Route a channel\'s main output into a bus. Only when a group bus is needed.', obj({ channel: CH, bus: S('Name or id of the bus, or of the master') }, ['channel', 'bus']), true],
  ['set_send', 'Create, change or remove a send from a channel to a bus.', obj({ channel: CH, bus: S('Name or id of the bus'), gain_db: N('Send level in dB'), pre_fader: B(''), mute: B(''), remove: B('true removes the send') }, ['channel', 'bus']), true],
  ['write_automation', 'Write automation points, replacing the points in that time span. gain is the level in dB the fader should have at that time (same scale as gain_db, so the current gain_db means no change), pan -100 to 100, plug-in parameters 0 to 1. The curve is linear between points: set two points close together for a step. Outside the span from the first to the last point everything stays as it was.', obj({
    ...TARGET, points: list(obj({ sec: N('Time in seconds'), bar: N('Or: start of this bar'), value: N('Value') }, ['value'])),
  }, ['channel', 'target', 'points']), true],
  ['clear_automation', 'Remove all automation points of one target.', obj(TARGET, ['channel', 'target']), true],
  ['undo', 'Take back your last change.', obj({}), true],
  ['export_master', 'Render the master to a WAV file in the user\'s Music/Moonmix folder. Only when the user asks for a file.', obj({ name: S('File name without extension'), bits: { type: 'integer', enum: [16, 24, 32], description: '24 is the default; 32 is float' } }, ['name']), false],
].map(([name, description, inputSchema, writes]) => ({ name, description, inputSchema, writes }));

/** Markers with the time where their part of the song ends: a region says so itself, a marker goes on to the next marker. */
export function sections({ markers = [], length_s }) {
  return markers.map((m) => {
    const next = Math.min(...markers.filter((x) => !x.region && x.sec > m.sec).map((x) => x.sec));
    return { ...m, end_sec: m.end_sec ?? (Number.isFinite(next) ? next : Math.max(length_s, m.sec)) };
  });
}

const clean = (v) => (Array.isArray(v) ? v.map(clean) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null && x !== undefined && !(Array.isArray(x) && !x.length)).map(([k, x]) => [k, clean(x)])) : v);

export class Toolbox {
  /** `getDaw`: the selected DAW. `settings`: { mode, allowInstruments }. `references`: attached songs. */
  constructor({ getDaw, settings, references, history, onEvent = () => {}, outDir = join(homedir(), 'Music', 'Moonmix') }) {
    Object.assign(this, { getDaw, settings, references, history, onEvent, outDir });
    this.queue = Promise.resolve();
  }
  list() { return TOOLS.filter((t) => !t.writes || this.settings().mode !== 'advise'); }
  reset() { this.cached = undefined; }
  /** Nothing else may touch the DAW while `fn` runs. */
  exclusive(fn) { const run = this.queue.then(fn); this.queue = run.catch(() => {}); return run; }

  /** One tool at a time: a render must not see half of another change. */
  call(name, args = {}, { signal } = {}) {
    return this.exclusive(async () => {
      if (signal?.aborted) throw new Error('Stopped by the user');
      const tool = this.list().find((t) => t.name === name);
      if (!tool) throw new Error(TOOLS.some((t) => t.name === name) ? 'The user has switched to advice only: describe the change instead' : `Unknown tool ${name}`);
      for (const k of tool.inputSchema.required) if (args?.[k] === undefined) throw new Error(`Missing "${k}"`);
      this.onEvent({ type: 'tool', state: 'start', name, args });
      try {
        const daw = await this.getDaw();
        if (tool.writes) await this.history.begin(daw);
        const where = tool.writes && name !== 'undo' ? await this.where(daw, args ?? {}) : undefined;
        let result;
        try { result = await this[name](daw, args ?? {}); } finally {
          // Also after an error: part of the change may have happened.
          if (where) { this.cached = undefined; await this.history.add(daw, { tool: name, ...where, ...this.round?.() }); }
        }
        this.onEvent({ type: 'tool', state: 'done', name, args, writes: tool.writes });
        return clean(result ?? { ok: true });
      } catch (e) {
        this.cached = undefined;
        this.onEvent({ type: 'tool', state: 'error', name, args, error: e.message });
        throw e;
      }
    });
  }
  /** Which channels a change is about, and whether it is mastering. */
  async where(daw, a) {
    const { channels } = await this.session(daw), names = a.changes ? [a.changes].flat().map((c) => c?.channel) : [a.channel ?? a.name];
    const hit = names.map((n) => channels.find((c) => c.id === n || c.name.toLowerCase() === String(n).trim().toLowerCase()) ?? (['master', 'main', 'master bus'].includes(String(n).toLowerCase()) ? { name: n, kind: 'master' } : { name: n }));
    return { where: hit.map((c) => c.name).filter(Boolean).join(', ').slice(0, 120), master: hit.every((c) => c.kind === 'master') };
  }

  async session(daw, fresh = false) {
    if (fresh || !this.cached || this.cached.daw !== daw || Date.now() - this.cached.at > 30_000) this.cached = { daw, at: Date.now(), data: await daw.overview() };
    return this.cached.data;
  }
  async find(daw, key) {
    if (typeof key !== 'string') throw new Error('Give the channel as a name or id');
    const look = async (fresh) => {
      const { channels } = await this.session(daw, fresh), k = key.trim().toLowerCase();
      const byId = channels.find((c) => c.id === key);
      if (byId) return [byId];
      const same = channels.filter((c) => c.name.toLowerCase() === k);
      return same.length ? same : ['master', 'main', 'master bus'].includes(k) ? channels.filter((c) => c.kind === 'master') : [];
    };
    let hits = await look(false);
    if (!hits.length) hits = await look(true);
    if (!hits.length) throw new Error(`No channel "${key}". Channels: ${this.cached.data.channels.map((c) => c.name).join(', ')}`);
    if (hits.length > 1) throw new Error(`Several channels are called "${key}". Use an id: ${hits.map((c) => c.id).join(', ')}`);
    return hits[0];
  }
  async insert(daw, a, changing = false) {
    const c = await this.find(daw, a.channel), slot = c.inserts.find((i) => i.slot === a.slot) ?? (await this.session(daw, true), await this.find(daw, a.channel)).inserts.find((i) => i.slot === a.slot);
    if (!slot) throw new Error(`"${c.name}" has no slot "${a.slot}". Slots: ${c.inserts.map((i) => `${i.slot} = ${i.plugin}`).join('; ') || 'none'}`);
    if (changing && slot.instrument && !this.settings().allowInstruments) throw new Error('The user has locked instruments');
    return { c, slot };
  }
  async param(daw, c, slotId, key, all) {
    all ??= await daw.params(c.id, slotId);
    const k = String(key).trim().toLowerCase();
    const hit = all.filter((p) => p.name.toLowerCase() === k);
    if (hit.length === 1) return hit[0];
    const byId = all.find((p) => p.id === String(key));
    if (byId) return byId;
    if (hit.length) throw new Error(`Several parameters are called "${key}". Use an id: ${hit.map((p) => p.id).join(', ')}`);
    const near = all.filter((p) => p.name.toLowerCase().includes(k)).slice(0, 12);
    throw new Error(`No parameter "${key}".${near.length ? ` Similar: ${near.map((p) => p.name).join(', ')}` : ' Use get_plugin_params.'}`);
  }
  async range(daw, a) {
    const { length_s } = await this.session(daw);
    const start = a.start_bar !== undefined ? await daw.barToSec(a.start_bar) : a.start_sec ?? 0;
    const end = a.end_bar !== undefined ? await daw.barToSec(a.end_bar) : a.end_sec ?? length_s;
    if (!(length_s > 0)) throw new Error('The session is empty');
    if (!(end > start)) throw new Error('The end must be after the start');
    return { startSec: Math.max(0, start), stopSec: end };
  }
  /** Render and analyse in batches: a full song is about 25 MB per minute and channel. */
  async renderAndMeasure(daw, channels, range, point, options = {}) {
    const results = [];
    for (let i = 0; i < channels.length; i += 8) {
      const batch = channels.slice(i, i + 8), dir = mkdtempSync(join(tmpdir(), 'moonmix-'));
      this.onEvent({ type: 'progress', done: i, total: channels.length });
      try {
        const files = await daw.render({ ids: batch.map((c) => c.id), point, ...range, dir });
        results.push(...await measureFiles(files, options));
      } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
    }
    return results;
  }
  reference(name) {
    const refs = this.references();
    if (!refs.length) throw new Error('No reference song attached. Ask the user to add one.');
    const hit = name ? refs.find((r) => r.name.toLowerCase().includes(name.toLowerCase())) : refs.at(-1);
    if (!hit) throw new Error(`No reference "${name}". Attached: ${refs.map((r) => r.name).join(', ')}`);
    return hit;
  }

  async get_session(daw) { const s = await this.session(daw, true); return { ...s, markers: sections(s) }; }
  async measure(daw, a) {
    const { channels } = await this.session(daw, true);
    const chosen = a.channels?.length ? await Promise.all(a.channels.map((c) => this.find(daw, c))) : channels.filter((c) => !c.mute);
    const range = await this.range(daw, a), results = await this.renderAndMeasure(daw, chosen, range, a.point, { timeline: a.timeline === true });
    // The times of the song, not of the part that was measured.
    for (const r of results) for (const p of r.loudness_over_time ?? []) p.sec = Math.round((p.sec + range.startSec) * 10) / 10;
    const failed = results.filter((r) => r.error);
    if (failed.length === results.length) throw new Error(`Nothing was rendered: ${failed[0]?.error}`);
    const m = chosen.findIndex((c) => c.kind === 'master'), solo = channels.filter((c) => c.solo).map((c) => c.name);
    this.onEvent({ type: 'measured', rows: chosen.map((c, i) => ({ name: c.name, kind: c.kind, ...results[i] })) });
    return {
      range_s: [range.startSec, range.stopSec], columns: COLUMNS, rows: chosen.map((c, i) => row(c.name, results[i])),
      ...(a.timeline ? { loudness_over_time: Object.fromEntries(chosen.map((c, i) => [c.name, results[i].loudness_over_time ?? []])) } : {}),
      ...(solo.length && results.some((r) => r.silent) ? { solo_warning: `Silence can come from solo: ${solo.join(', ')} is on solo, so other channels are not heard` } : {}),
      ...(m >= 0 && results[m].samples_over_0dbfs ? { warning: `The master goes over 0 dBFS (${results[m].samples_over_0dbfs} samples)` } : {}),
    };
  }
  async get_references() { return this.references().length ? { references: this.references() } : { references: 'none attached' }; }
  async compare_to_reference(daw, a) {
    const ref = this.reference(a.reference), master = (await this.session(daw, true)).channels.find((c) => c.kind === 'master');
    const [mix] = await this.renderAndMeasure(daw, [master], await this.range(daw, a));
    if (mix.error || mix.silent) throw new Error(mix.error ?? 'The master is silent');
    this.onEvent({ type: 'measured', rows: [{ name: master.name, kind: 'master', ...mix }] });
    return { reference_name: ref.name, difference: compare(mix, ref), mix, reference: ref };
  }
  async set_mix(daw, a) {
    if (!Array.isArray(a.changes) || !a.changes.length) throw new Error('"changes" must be a list');
    const changes = [];
    for (const { channel, ...c } of a.changes) {
      if (c.gain_db !== undefined && !(c.gain_db >= -144 && c.gain_db <= 12)) throw new Error('gain_db must be between -144 and 12');
      for (const k of ['pan', 'pan_left', 'pan_right', 'width']) if (c[k] !== undefined && !(Math.abs(c[k]) <= 100)) throw new Error(`${k} must be between -100 and 100`);
      changes.push({ id: (await this.find(daw, channel)).id, ...c });
    }
    await daw.setMix(changes, 'Moonmix: Mix');
    const now = await this.session(daw, true);
    return { now: changes.map((c) => { const x = now.channels.find((y) => y.id === c.id); return { channel: x.name, gain_db: x.gain_db, pan: x.pan, pan_left: x.pan_left, pan_right: x.pan_right, width: x.width, mute: x.mute, solo: x.solo }; }) };
  }
  async list_plugins(daw, a) {
    const c = a.channel ? await this.find(daw, a.channel) : undefined;
    const all = await daw.listPlugins({ search: a.search, instruments: a.instruments, channelId: c?.id });
    // The DAW's own plug-ins first: the user prefers them for EQ and compression.
    const own = (p) => (/universal audio|cockos/i.test(`${p.maker ?? ''} ${p.name}`) || /^uaudio_|^com\.uaudio/.test(p.id) ? 0 : 1);
    all.sort((x, y) => own(x) - own(y));
    return { found: all.length, plugins: all.slice(0, 60).map((p) => ({ ...p, built_in: own(p) === 0 })), ...(all.length > 60 ? { note: 'Only the first 60: search more narrowly' } : {}) };
  }
  async insert_plugin(daw, a) {
    const c = await this.find(daw, a.channel), { slot } = await daw.insertPlugin(c.id, a.plugin_id, { slot: a.slot, preset: a.preset });
    const params = await daw.params(c.id, slot);
    return { slot, params: params.slice(0, 60).map(({ name, value, choices }) => ({ name, value, choices })), ...(params.length > 60 ? { note: `${params.length} parameters: use get_plugin_params with search` } : {}) };
  }
  async remove_plugin(daw, a) { const { c } = await this.insert(daw, a, true); await daw.removePlugin(c.id, a.slot); }
  async bypass_plugin(daw, a) { const { c } = await this.insert(daw, a, true); await daw.bypassPlugin(c.id, a.slot, a.bypassed); }
  async move_plugin(daw, a) { const { c } = await this.insert(daw, a, true); await daw.movePlugin(c.id, a.slot, a.to); }
  async get_plugin_params(daw, a) {
    const { c, slot } = await this.insert(daw, a), all = await daw.params(c.id, a.slot);
    const words = (a.search ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean);
    const hits = words.length ? all.filter((p) => words.some((w) => p.name.toLowerCase().includes(w))) : all;
    const from = a.offset ?? 0, page = hits.slice(from, from + 80);
    return { plugin: slot.plugin, total: hits.length, params: page.map(({ id, name, value, choices }) => ({ id, name, value, choices })), ...(from + page.length < hits.length ? { note: `More: offset ${from + page.length}, or use search` } : {}) };
  }
  async set_plugin_params(daw, a) {
    if (!Array.isArray(a.params) || !a.params.length) throw new Error('"params" must be a list');
    const { c } = await this.insert(daw, a, true), all = await daw.params(c.id, a.slot), changes = [];
    for (const p of a.params) {
      const { id } = await this.param(daw, c, a.slot, p.param, all);
      if (p.value === undefined && !(p.normalized >= 0 && p.normalized <= 1)) throw new Error(`"${p.param}" needs a value`);
      changes.push(p.value !== undefined ? { id, to: p.value } : { id, normalized: p.normalized });
    }
    return { params: await daw.setParams(c.id, a.slot, changes) };
  }
  async list_presets(daw, a) { const { c } = await this.insert(daw, a); return { presets: await daw.presets(c.id, a.slot, a.search) }; }
  async load_preset(daw, a) { const { c } = await this.insert(daw, a, true); await daw.loadPreset(c.id, a.slot, a.name); }
  async create_bus(daw, a) { return daw.createBus(a.name, 'Moonmix: New bus'); }
  async set_output(daw, a) {
    const c = await this.find(daw, a.channel), bus = await this.find(daw, a.bus);
    if (c.kind === 'master' || c.id === bus.id) throw new Error('That routing would feed back');
    if (!['bus', 'folder', 'master'].includes(bus.kind) && daw.id === 'luna') throw new Error(`"${bus.name}" is not a bus`);
    await this.noLoop(daw, c, bus);
    await daw.routeOutput(c.id, bus.id);
  }
  async set_send(daw, a) {
    const c = await this.find(daw, a.channel), bus = await this.find(daw, a.bus);
    if (a.gain_db !== undefined && !(a.gain_db >= -144 && a.gain_db <= 12)) throw new Error('gain_db must be between -144 and 12');
    if (!a.remove) await this.noLoop(daw, c, bus);
    await daw.setSend(c.id, bus.id, { gain_db: a.gain_db, pre_fader: a.pre_fader, mute: a.mute, remove: a.remove }, 'Moonmix: Send');
  }
  /** Refuse a route whose target already feeds the source. */
  async noLoop(daw, from, to) {
    const { channels } = await this.session(daw, true), seen = new Set(), todo = [to.id];
    while (todo.length) {
      const id = todo.pop();
      if (id === from.id) throw new Error('That routing would feed back');
      if (seen.has(id)) continue;
      seen.add(id);
      const c = channels.find((x) => x.id === id);
      todo.push(...(c?.sends ?? []).map((s) => s.to_id).filter(Boolean), ...channels.filter((x) => x.kind !== 'master' && c?.output && x.name === c.output).map((x) => x.id), ...(c?.folder ? [c.folder] : []));
    }
  }
  async target(daw, a) {
    if (a.target !== 'plugin_param') return { c: await this.find(daw, a.channel), target: { what: a.target } };
    const { c } = await this.insert(daw, a, true);
    return { c, target: { what: 'param', slot: a.slot, param: (await this.param(daw, c, a.slot, a.param)).id } };
  }
  async write_automation(daw, a) {
    const { c, target } = await this.target(daw, a), points = [];
    for (const p of a.points ?? []) {
      const sec = p.bar !== undefined ? await daw.barToSec(p.bar) : p.sec;
      if (!(sec >= 0) || !Number.isFinite(p.value)) throw new Error('Every point needs sec or bar, and a value');
      if (a.target === 'gain' && p.value > 12) throw new Error('gain must not exceed 12 dB');
      if (a.target === 'pan' && Math.abs(p.value) > 100) throw new Error('pan must be between -100 and 100');
      if (a.target === 'plugin_param' && !(p.value >= 0 && p.value <= 1)) throw new Error('Plug-in parameters go from 0 to 1');
      points.push({ sec, value: p.value });
    }
    if (!points.length) throw new Error('"points" is empty');
    await daw.writeAutomation(c.id, target, points.sort((x, y) => x.sec - y.sec), 'Moonmix: Automation');
  }
  async clear_automation(daw, a) { const { c, target } = await this.target(daw, a); await daw.clearAutomation(c.id, target); }
  async undo(daw) {
    const h = this.history;
    // Only the AI's own last step, never the user's work.
    if (h.points[h.pos]?.kind !== 'step' || (this.round && h.points[h.pos].round !== this.round().round)) throw new Error('Nothing of yours to undo in this round');
    await h.go(daw, h.pos - 1);
    this.cached = undefined;
  }
  async export_master(daw, a) {
    const master = (await this.session(daw, true)).channels.find((c) => c.kind === 'master'), range = await this.range(daw, {});
    range.stopSec += 4; // Let reverb and delay ring out.
    mkdirSync(this.outDir, { recursive: true });
    const safe = a.name.replace(/\.wav$/i, '').replace(/[^\p{L}\p{N} ._()-]/gu, '').trim().replace(/^\.+/, '') || 'Master';
    const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '-'), file = join(this.outDir, `${safe} ${stamp}.wav`);
    const [m] = await this.renderAndMeasure(daw, [master], range, 'post_pan', { convertTo: file, bits: a.bits ?? 24 });
    if (m.error) throw new Error(m.error);
    return { file, lufs: m.lufs_integrated, true_peak: m.true_peak_dbtp };
  }
}
