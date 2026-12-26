// Presets: the settings of a finished mix or master, to be used on other songs.
// They hold levels, pans, buses, sends and plug-ins. Automation belongs to one song and stays out, and so do instruments.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LEVELS = ['gain_db', 'pan', 'pan_left', 'pan_right', 'width', 'mute'];
const plain = (name) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const stopped = (signal) => { if (signal?.aborted) throw new Error('stopped'); };

/** What the window needs to know about a preset; the settings themselves can be large. */
export const summary = (p) => ({ name: p.name, daw: p.daw, saved: p.saved, channels: p.channels.map((c) => ({ name: c.name, kind: c.kind, plugins: c.inserts.map((i) => i.plugin) })) });

export class Presets {
  constructor(dir) { this.dir = dir; }
  file(name) { return join(this.dir, `${createHash('sha256').update(name.toLowerCase()).digest('hex').slice(0, 24)}.json`); }
  all() {
    if (this.known) return this.known;
    this.known = new Map();
    let files = [];
    try { files = readdirSync(this.dir).filter((f) => f.endsWith('.json')); } catch { /* No presets yet. */ }
    for (const f of files) try { const p = JSON.parse(readFileSync(join(this.dir, f), 'utf8')); this.known.set(p.name.toLowerCase(), p); } catch { /* A damaged file must not hide the others. */ }
    return this.known;
  }
  list() { return [...this.all().values()].sort((a, b) => a.name.localeCompare(b.name)).map(summary); }
  get(name) { const p = this.all().get(String(name).toLowerCase()); if (!p) throw new Error('preset_gone'); return p; }
  save(preset) {
    mkdirSync(this.dir, { recursive: true });
    const f = this.file(preset.name);
    writeFileSync(`${f}.tmp`, JSON.stringify(preset), { mode: 0o600 });
    renameSync(`${f}.tmp`, f);
    this.all().set(preset.name.toLowerCase(), preset);
  }
  remove(name) { const p = this.get(name); rmSync(this.file(p.name), { force: true }); this.all().delete(p.name.toLowerCase()); }
}

/** `without`: plug-ins the user left out, as "channel id/slot". */
export async function capture(daw, { mix, master, without = new Set(), signal }) {
  const session = await daw.overview(), list = session.channels.filter((c) => (c.kind === 'master' ? master : mix));
  const index = (test) => { const i = list.findIndex((c) => c.kind !== 'master' && test(c)); return i < 0 ? undefined : i; };
  const channels = [];
  for (const c of list) {
    const inserts = [];
    for (const i of c.inserts) {
      stopped(signal);
      if (i.instrument || without.has(`${c.id}/${i.slot}`)) continue;
      inserts.push({ plugin: i.plugin, slot: i.slot, ...await daw.savePlugin(c.id, i.slot) });
    }
    let sends = (c.sends ?? []).map((s) => ({ to: index((x) => x.id === s.to_id), gain_db: s.gain_db, pre_fader: s.pre_fader, mute: s.mute })).filter((s) => s.to !== undefined);
    let output = c.output && index((x) => ['bus', 'folder'].includes(x.kind) && x.name === c.output && x.id !== c.id);
    if (c.output === 'sends only') { // REAPER: a send at full level stands in for the output.
      const main = sends.find((s) => !s.pre_fader && !s.mute && Math.abs(s.gain_db) < 0.05);
      output = main?.to;
      sends = sends.filter((s) => s !== main);
    }
    channels.push({ name: c.name, kind: c.kind, ...Object.fromEntries(LEVELS.filter((k) => c[k] !== undefined && c[k] !== null).map((k) => [k, c[k]])), inserts, sends, output: output ?? undefined });
  }
  return { channels };
}

/** For every channel of the preset the id of the one it fits best, 'new' for a bus to be made, or ''. */
export function match(from, to) {
  const free = new Set(to.filter((c) => c.kind !== 'master')), out = from.map((c) => (c.kind === 'master' ? 'master' : ''));
  const isBus = (c) => ['bus', 'folder'].includes(c.kind);
  const pass = (test) => from.forEach((c, i) => {
    if (out[i]) return;
    const hits = [...free].filter((x) => isBus(x) === isBus(c) && test(plain(c.name), plain(x.name)));
    if (hits.length !== 1) return;
    out[i] = hits[0].id;
    free.delete(hits[0]);
  });
  const words = (a, b) => a && b && (` ${a} `.includes(` ${b} `) || ` ${b} `.includes(` ${a} `));
  pass((a, b) => a === b);
  pass(words); // "Vocal" also fits "Lead Vocal", if there is only one.
  return out.map((id, i) => id || (from[i].kind === 'bus' ? 'new' : ''));
}

/** Puts one part of a preset on the open song. What did not work ends up in `problems`; the rest goes on. */
export async function apply(daw, preset, { part, map, problems, signal }) {
  const session = await daw.overview(), ids = [], label = 'Moonmix: Preset';
  const attempt = async (channel, what, fn) => { stopped(signal); try { return await fn(); } catch (e) { problems.push({ channel, what, error: e.message }); } };
  const mine = preset.channels.map((c, i) => ({ c, i })).filter(({ c }) => (c.kind === 'master') === (part === 'master'));
  for (const { c, i } of mine) {
    if (c.kind === 'master') ids[i] = session.channels.find((x) => x.kind === 'master')?.id;
    else if (map[i] === 'new') ids[i] = (await attempt(c.name, c.name, () => daw.createBus(c.name, label)))?.id;
    else if (map[i]) ids[i] = session.channels.find((x) => x.id === map[i] && x.kind !== 'master')?.id;
  }
  const used = ids.filter(Boolean);
  if (new Set(used).size !== used.length) throw new Error('preset_twice');
  const target = (i) => session.channels.find((x) => x.id === ids[i]);
  const ready = mine.filter(({ i }) => ids[i]);
  stopped(signal);
  const changes = ready.map(({ c, i }) => {
    const both = c.pan_left !== undefined, stereo = target(i) ? target(i).pan_left !== undefined : both;
    const { pan_left, pan_right, ...rest } = Object.fromEntries(LEVELS.filter((k) => c[k] !== undefined).map((k) => [k, c[k]]));
    return { id: ids[i], ...rest, ...(both ? stereo ? { pan_left, pan_right } : { pan: (pan_left + pan_right) / 2 } : {}) };
  });
  if (changes.length) await daw.setMix(changes, label);
  for (const { c, i } of ready) {
    // A plug-in that is already there gets the settings; the others are added.
    const there = [...(target(i)?.inserts ?? [])].filter((x) => !x.instrument);
    for (const saved of c.inserts) {
      const at = there.findIndex((x) => x.plugin === saved.plugin), [old] = at < 0 ? [] : there.splice(at, 1);
      await attempt(c.name, saved.plugin, () => daw.loadPlugin(ids[i], saved, old?.slot));
    }
  }
  for (const { c, i } of ready) {
    if (c.output !== undefined && ids[c.output]) await attempt(c.name, preset.channels[c.output].name, () => daw.routeOutput(ids[i], ids[c.output]));
    for (const s of c.sends) if (ids[s.to]) await attempt(c.name, preset.channels[s.to].name, () => daw.setSend(ids[i], ids[s.to], { gain_db: s.gain_db ?? undefined, pre_fader: s.pre_fader, mute: s.mute }, label));
  }
}
