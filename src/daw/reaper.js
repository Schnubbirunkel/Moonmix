// REAPER through moonmix_bridge.lua, which polls a folder for one request at a time.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BRIDGE = new URL('../../reaper/moonmix_bridge.lua', import.meta.url);
const PROTOCOL = 8; // As in moonmix_bridge.lua.
const START = '-- Moonmix start', END = '-- Moonmix end';

export function defaultReaperDir() {
  if (process.platform === 'darwin') return join(homedir(), 'Library/Application Support/REAPER');
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData/Roaming'), 'REAPER');
  return join(homedir(), '.config/REAPER');
}
/** Copy the bridge into REAPER's Scripts folder and start it with REAPER. */
export function installBridge(reaperDir) {
  if (!existsSync(reaperDir)) throw new Error(`REAPER folder not found: ${reaperDir}`);
  const scripts = join(reaperDir, 'Scripts'), dir = join(scripts, 'Moonmix'), startup = join(scripts, '__startup.lua');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'moonmix_bridge.lua'), readFileSync(BRIDGE));
  let text = existsSync(startup) ? readFileSync(startup, 'utf8') : '';
  if (!text.includes(START)) {
    text += `${text && !text.endsWith('\n') ? '\n' : ''}${START}\ndofile(reaper.GetResourcePath() .. '/Scripts/Moonmix/moonmix_bridge.lua')\n${END}\n`;
    writeFileSync(startup, text);
  }
  return dir;
}

export class ReaperDaw {
  id = 'reaper';
  label = 'REAPER';
  pathIsId = true; // So a project saved under a new name looks like another one at first.
  constructor({ reaperDir = defaultReaperDir() } = {}) { this.dir = join(reaperDir, 'Scripts', 'Moonmix'); this.queue = Promise.resolve(); this.n = Date.now(); }

  alive() { try { return Date.now() - statSync(join(this.dir, 'alive.txt')).mtimeMs < 5000; } catch { return false; } }
  call(cmd, args = {}, timeoutMs = 60_000) {
    const run = this.queue.then(() => this.exchange(cmd, args, timeoutMs));
    this.queue = run.catch(() => {});
    return run;
  }
  async exchange(cmd, args, timeoutMs) {
    if (!this.alive()) throw new Error(existsSync(join(this.dir, 'moonmix_bridge.lua'))
      ? 'REAPER is not answering. Start REAPER (restart it once after installing the bridge).'
      : 'The REAPER bridge is not installed yet. Install it in the Moonmix settings, then restart REAPER.');
    const id = ++this.n, req = join(this.dir, 'request.json'), res = join(this.dir, 'response.json');
    rmSync(res, { force: true });
    writeFileSync(`${req}.tmp`, JSON.stringify({ id, cmd, args }));
    renameSync(`${req}.tmp`, req);
    for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(15)) {
      let answer;
      try { answer = JSON.parse(readFileSync(res, 'utf8')); } catch { continue; } // Not there yet, or half written.
      if (answer.id !== id) continue;
      rmSync(res, { force: true });
      if (answer.error !== undefined) throw new Error(answer.error);
      return answer.result;
    }
    rmSync(req, { force: true });
    throw new Error('REAPER did not answer in time. Is a dialog open there?');
  }

  close() {}
  async status() {
    const s = await this.call('status', {}, 5000);
    // The id is new with every start of REAPER, as its undo history is. The path of the project stays.
    if (s.protocol === PROTOCOL) return { ...s, song: s.id.replace(/^\d+/, '') || undefined };
    // An older bridge is still running: put the new one in place for the next start.
    writeFileSync(join(this.dir, 'moonmix_bridge.lua'), readFileSync(BRIDGE));
    throw new Error('REAPER must be restarted once: the bridge was updated.');
  }
  async overview() {
    const o = await this.call('overview'), r = (v, d = 1) => (typeof v === 'number' ? Math.round(v * 10 ** d) / 10 ** d : v);
    o.tempo = r(o.tempo); o.length_s = r(o.length_s, 2);
    for (const m of o.markers) { m.sec = r(m.sec, 2); if (m.end_sec !== undefined) m.end_sec = r(m.end_sec, 2); }
    for (const c of o.channels) { c.gain_db = r(c.gain_db); c.pan = r(c.pan, 0); c.width = r(c.width, 0); for (const s of c.sends) s.gain_db = r(s.gain_db); }
    return o;
  }
  barToSec(bar) { return this.call('barToSec', { bar }); }
  setMix(changes, label) {
    for (const c of changes) if (c.pan_left !== undefined || c.pan_right !== undefined) {
      const l = c.pan_left ?? -100, rr = c.pan_right ?? 100;
      c.pan ??= (l + rr) / 2; c.width ??= (rr - l) / 2;
    }
    return this.call('setMix', { changes, label });
  }
  createBus(name, label) { return this.call('createBus', { name, label }); }
  routeOutput(id, bus) { return this.call('routeOutput', { id, bus }); }
  setSend(id, bus, options, label) { return this.call('setSend', { id, bus, options, label }); }
  async listPlugins({ search, category, instruments } = {}) { return this.call('listPlugins', { search: [search, category].filter(Boolean).join(' '), instruments: instruments === true }); }
  insertPlugin(id, plugin, { slot, preset } = {}) { return this.call('insertPlugin', { id, plugin, preset, position: position(slot) }, 120_000); }
  removePlugin(id, slot) { return this.call('removePlugin', { id, slot }); }
  bypassPlugin(id, slot, bypassed) { return this.call('bypassPlugin', { id, slot, bypassed }); }
  movePlugin(id, slot, to) { return this.call('movePlugin', { id, slot, position: position(to) ?? 0 }); }
  params(id, slot) { return this.call('params', { id, slot }); }
  setParams(id, slot, changes) { return this.call('setParams', { id, slot, changes }); }
  savePlugin(id, slot) { return this.call('savePlugin', { id, slot }); }
  loadPlugin(id, { chunk, name }, slot) { return this.call('loadPlugin', { id, chunk, name, slot }, 120_000); }
  presets(id, slot) { return this.call('presets', { id, slot }); }
  loadPreset(id, slot, name) { return this.call('loadPreset', { id, slot, name }); }
  writeAutomation(id, target, points, label) { return this.call('writeAutomation', { id, target, points, label }); }
  clearAutomation(id, target) { return this.call('clearAutomation', { id, target, label: 'Clear automation' }); }
  async render({ ids, point = 'post_pan', startSec, stopSec, dir }) {
    if (point !== 'post_pan') throw new Error('REAPER measures after the fader only (point "post_pan")');
    const { files } = await this.call('render', { ids, startSec, stopSec, dir }, 3600_000);
    // $tracknumber may be zero-padded.
    const found = new Map(readdirSync(dir).map((f) => [/^mm-(master|\d+)/.exec(f)?.[1].replace(/^0+(?=\d)/, ''), join(dir, f)]));
    return files.map((k) => found.get(String(k)) ?? join(dir, `missing-${k}.wav`));
  }
  checkpoint() { return this.call('checkpoint'); }
  /** REAPER only tells what the next undo and redo step are, so `pos` is where we last left it. */
  async locate(tokens, pos) {
    const { top, empty, redo } = await this.call('locate');
    if (empty && !redo) return { alive: [] };
    const i = top === undefined ? -1 : tokens.indexOf(top);
    if (i >= 0) return { current: top, alive: redo ? tokens : tokens.slice(0, i + 1) };
    return redo ? { alive: tokens, between: true } : { alive: tokens.slice(0, pos + 1) };
  }
  restore(token) { return this.call('restore', { token }, 300_000); }
}
function position(slot) {
  if (slot === undefined || slot === null || slot === '') return undefined;
  const n = Number(String(slot).replace(/^effect_/, ''));
  if (!Number.isInteger(n) || n < 0) throw new Error('In REAPER, give the position as a number (0 = first)');
  return n;
}
