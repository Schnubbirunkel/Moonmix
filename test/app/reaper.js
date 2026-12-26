// Tries the bridge in a real REAPER on Linux. Usage: node test/app/reaper.js <folder with the reaper program>
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, renameSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ReaperDaw, defaultReaperDir, installBridge } from '../../src/daw/reaper.js';
import { History } from '../../src/history.js';
import { apply, capture, match } from '../../src/presets.js';
import { measureFiles } from '../../src/measure.js';
import { sections } from '../../src/tools.js';
import { writeWav } from '../../src/wav.js';

const dir = resolve(process.argv[2]), work = mkdtempSync(join(tmpdir(), 'mm-reaper-')), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tone = (hz, amp) => { const x = Float32Array.from({ length: 48000 * 6 }, (_, i) => Math.sin(2 * Math.PI * hz * i / 48000) * amp); return [x, x]; };
const track = (name, file) => `  <TRACK\n    NAME ${name}\n    <ITEM\n      POSITION 0\n      LENGTH 6\n      <SOURCE WAVE\n        FILE "${file}"\n      >\n    >\n  >\n`;
for (const [n, hz, a] of [['a', 200, 0.3], ['b', 2000, 0.1]]) writeFileSync(join(work, `${n}.wav`), writeWav(tone(hz, a), 48000));
writeFileSync(join(work, 'Song.rpp'), `<REAPER_PROJECT 0.1 "7.0" 1\n  SAMPLERATE 48000 0 0\n  TEMPO 120 4 4\n  MARKER 1 0 Strophe 0\n  MARKER 2 2 Refrain 1\n  MARKER 2 4 "" 1\n  MARKER 3 5 "" 0\n${track('Bass', join(work, 'a.wav'))}${track('Vocal', join(work, 'b.wav'))}>\n`);
assert.ok(process.env.CI, 'This sets up REAPER in the home folder, so it runs only on the build servers.');
const config = defaultReaperDir();
mkdirSync(config, { recursive: true });
writeFileSync(join(config, 'reaper.ini'), '[REAPER]\nofflineinact=1\n');
installBridge(config);
appendFileSync(join(config, 'Scripts/__startup.lua'), `
local last
local function look()
  local now = tostring(reaper.Undo_CanUndo2(0)) .. ' | redo ' .. tostring(reaper.Undo_CanRedo2(0))
  if now ~= last then last = now local f = io.open('/tmp/undo.txt', 'a') f:write(now .. '\\n') f:close() end
  local hand = io.open('/tmp/hand.txt') -- What the user does with the mouse: turns down the first track.
  if hand then
    local v = tonumber(hand:read('a')) hand:close() os.remove('/tmp/hand.txt')
    reaper.Undo_BeginBlock2(0) reaper.SetMediaTrackInfo_Value(reaper.GetTrack(0, 0), 'D_VOL', v) reaper.Undo_EndBlock2(0, 'Adjust track volume', -1)
  end
  local s = io.open('/tmp/selected.part', 'w')
  local t = reaper.GetSelectedTrack2(0, 0, true)
  local _, name = '', '' if t then _, name = reaper.GetTrackName(t) end
  local source = reaper.GetMediaItemTake_Source(reaper.GetActiveTake(reaper.GetTrackMediaItem(reaper.GetTrack(0, 0), 0)))
  local o = io.open('/tmp/length.part', 'w') o:write((reaper.GetMediaSourceLength(source))) o:close() os.rename('/tmp/length.part', '/tmp/length.txt') -- Never half written for the reader.
  s:write(reaper.CountSelectedTracks2(0, true) .. ' ' .. name) s:close() os.rename('/tmp/selected.part', '/tmp/selected.txt')
  reaper.defer(look)
end
reaper.SetOnlyTrackSelected(reaper.GetTrack(0, 1))
look()`);
const byHand = (volume) => { writeFileSync('/tmp/hand.part', String(volume)); renameSync('/tmp/hand.part', '/tmp/hand.txt'); };
const reaper = spawn(join(dir, 'reaper'), ['-nosplash', '-newinst', join(work, 'Song.rpp')], { stdio: 'inherit' });
process.on('exit', () => reaper.kill('SIGKILL'));
const windows = () => { try { return execFileSync('xdotool', ['search', '--onlyvisible', '--name', '.'], { encoding: 'utf8' }).trim().split('\n').map((id) => `${id} ${execFileSync('xdotool', ['getwindowname', id], { encoding: 'utf8' }).trim()}`); } catch { return []; } };

const daw = new ReaperDaw({ reaperDir: config });
for (let i = 0; i < 60 && !daw.alive(); i++) {
  await sleep(1000);
  if (i >= 20 && i % 5 === 4) { // Not earlier: a key would also break off the search for plug-ins.
    console.log(windows().join(' | ')); for (const w of windows()) if (!/Song/.test(w)) try { execFileSync('xdotool', ['windowfocus', '--sync', w.split(' ')[0], 'key', i % 10 === 4 ? 'Escape' : 'Return']); } catch { /* gone */ } }
}
assert.ok(daw.alive(), `REAPER did not start the bridge. Windows: ${windows()}`);
const step = async (name, fn) => { try { const v = await fn(); console.log(`ok ${name}`); return v; } catch (e) { console.log(`NOT OK ${name}: ${e.message}`); process.exitCode = 1; } };

// Work in another window, as the user does in Moonmix: REAPER then sets its media offline.
const other = spawn('xterm', [], { stdio: 'ignore' });
process.on('exit', () => other.kill());
const offline = async () => { for (let i = 0; i < 60; i++) { if (Number(readFileSync('/tmp/length.txt', 'utf8') || 1) === 0) return; if (i % 12 === 11) execFileSync('sh', ['-c', 'xdotool search --onlyvisible --class xterm windowfocus || true']); await sleep(250); } throw new Error('the media stayed online'); };
await step('media go offline in the background', offline);
await step('status', async () => console.log(await daw.status()));
const first = await step('overview', () => daw.overview()), ids = first.channels.map((c) => c.id), [bass, vocal] = ids;
assert.deepEqual(first.channels.map((c) => c.name), ['Bass', 'Vocal', 'MASTER']);
await step('markers and regions', async () => assert.deepEqual(sections(first).map((m) => [m.name, m.sec, m.end_sec, m.bar, m.region]), [['Strophe', 0, 5, 1, undefined], ['Refrain', 2, 4, 2, true], ['#3', 5, 6, 3, undefined]]));
await step('the project keeps its key', async () => assert.equal((await daw.status()).song, join(work, 'Song.rpp')));
let n = 0;
const loud = async (which = ids) => {
  const to = join(work, `r${n++}`);
  mkdirSync(to);
  const files = await daw.render({ ids: which, startSec: 0, stopSec: 6, dir: to });
  if (!files.every((f) => existsSync(f))) console.log(readdirSync(to), windows());
  return (await measureFiles(files, { timeline: false })).map((m) => { if (m.error) throw new Error(m.error); return m.lufs_integrated; });
};
const near = (a, b) => assert.ok(Math.abs(a - b) < 0.3, `${a} is not ${b}`);
const before = await step('measure all tracks', loud);
await step('measure again', async () => (await loud()).forEach((v, i) => near(v, before[i])));
await step('automation changes only its span', async () => {
  const at = async (startSec, stopSec, id) => { const to = join(work, `r${n++}`); mkdirSync(to); return (await measureFiles(await daw.render({ ids: [id], startSec, stopSec, dir: to }), { timeline: false }))[0].lufs_integrated; };
  const id = bass;
  await daw.setMix([{ id, gain_db: -6 }], 'Levels');
  const level = await at(0, 6, id);
  // Twice: REAPER makes the envelope the first time.
  for (const up of [3, 2]) {
    await daw.writeAutomation(id, { what: 'gain' }, [{ sec: 2, value: -6 + up }, { sec: 4, value: -6 + up }], 'Chorus');
    near(await at(2, 4, id), level + up); near(await at(0, 1.9, id), level); near(await at(4.1, 6, id), level);
  }
  const gain = async () => (await daw.overview()).channels.find((c) => c.id === id).gain_db;
  assert.equal(await gain(), -6);
  await daw.clearAutomation(id, { what: 'gain' });
  near(await at(0, 6, id), level);
  assert.equal(await gain(), -6);
  await daw.setMix([{ id, gain_db: 0, pan: 40 }], 'Levels');
  const sides = async (a, b) => { const to = join(work, `r${n++}`); mkdirSync(to); return (await measureFiles(await daw.render({ ids: [id], startSec: a, stopSec: b, dir: to }), { timeline: false }))[0].left_minus_right_db ?? 0; };
  const pan = await sides(0, 6);
  await daw.writeAutomation(id, { what: 'pan' }, [{ sec: 2, value: 0 }, { sec: 4, value: 0 }], 'Pan');
  console.log('left minus right', pan, await sides(0, 1.9), await sides(2, 4), await sides(4.1, 6));
  assert.ok(pan < -1); near(await sides(2, 4), 0); near(await sides(0, 1.9), pan);
  await daw.clearAutomation(id, { what: 'pan' });
  near(await sides(0, 6), pan);
  await daw.setMix([{ id, pan: 0 }], 'Levels');
});
const h = new History();
await step('history begins', () => h.begin(daw));
await sleep(300);
await step('levels', async () => { await daw.setMix([{ id: bass, gain_db: -6 }, { id: vocal, pan: -20 }], 'Levels'); await h.add(daw, { tool: 'x' }); near((await loud([bass]))[0], before[0] - 6); });
const bus = await step('bus, output, send', async () => { const { id } = await daw.createBus('Bus', 'Bus'); await daw.routeOutput(bass, id); await daw.setSend(vocal, id, { gain_db: -10 }, 'Send'); await daw.overview(); return id; });
await step('render through a bus', async () => near((await loud([bus]))[0] > -60 ? 0 : 1, 0));
await step('list plug-ins', async () => { const found = (await daw.listPlugins({ search: 'reaeq' })); assert.ok(found.length); console.log((await daw.listPlugins({ search: 'cockos' })).map((p) => p.name).join(', ')); });
const slot = await step('load a plug-in', async () => (await daw.insertPlugin(vocal, 'ReaComp')).slot);
await step('its controls', async () => { const p = (await daw.params(vocal, slot)).find((x) => /thresh/i.test(x.name)); console.log(await daw.setParams(vocal, slot, [{ id: p.id, to: '-20 dB' }]), p); });
await step('bypass, move, presets', async () => { await daw.bypassPlugin(vocal, slot, true); await daw.insertPlugin(vocal, 'ReaEQ'); await daw.movePlugin(vocal, slot, 1); console.log(await daw.presets(vocal, slot)); });
await step('automation of fader', () => daw.writeAutomation(vocal, { what: 'gain' }, [{ sec: 0, value: 0 }, { sec: 3, value: -12 }], 'Fader'));
await step('automation of pan', () => daw.writeAutomation(vocal, { what: 'pan' }, [{ sec: 0, value: 0 }, { sec: 3, value: 50 }], 'Pan'));
await step('an output is moved, not doubled', async () => {
  const before = (await loud([bass]))[0], { id } = await daw.createBus('Second', 'Bus'), sends = async () => (await daw.overview()).channels.find((c) => c.id === bass);
  await daw.routeOutput(bass, id);
  assert.deepEqual((await sends()).sends.map((s) => s.to), ['Second']);
  assert.equal((await sends()).output, 'sends only');
  await daw.routeOutput(bass, 'master');
  assert.deepEqual([(await sends()).sends.length, (await sends()).output], [0, 'MASTER']);
  await daw.routeOutput(bass, bus);
  near((await loud([bass]))[0], before);
  assert.deepEqual((await sends()).sends.map((s) => s.to), ['Bus']);
  await daw.setMix([{ id, mute: true }], 'Levels');
});
await step('automation of a plug-in, and back', async () => {
  const js = (await daw.insertPlugin(vocal, 'JS: volume')).slot, target = { what: 'param', slot: js, param: '0' };
  await daw.setParams(vocal, js, [{ id: '0', to: '-6' }]);
  const at = async (startSec, stopSec) => { const to = join(work, `r${n++}`); mkdirSync(to); return (await measureFiles(await daw.render({ ids: [vocal], startSec, stopSec, dir: to }), { timeline: false }))[0].lufs_integrated; };
  // The fader is automated already, so every part has a level of its own.
  const parts = async () => [await at(0, 1.9), await at(2.1, 3.9), await at(4.1, 6)], was = await parts(), p = (await daw.params(vocal, js))[0];
  await daw.writeAutomation(vocal, target, [{ sec: 2, value: p.normalized * 0.9 }, { sec: 4, value: p.normalized * 0.9 }], 'Param');
  const now = await parts();
  near(now[0], was[0]); near(now[1], was[1] - 14.4); near(now[2], was[2]);
  await daw.clearAutomation(vocal, target);
  (await parts()).forEach((v, i) => near(v, was[i]));
  await daw.removePlugin(vocal, js);
});
await step('automation of master', () => daw.writeAutomation('master', { what: 'gain' }, [{ sec: 0, value: 0 }, { sec: 3, value: -3 }], 'Master'));
await step('clear automation', () => daw.clearAutomation(vocal, { what: 'gain' }));
await step('save a state', async () => { await h.add(daw, { tool: 'y' }); byHand(0.25); await sleep(1500); await h.name(daw, 'Mine'); assert.deepEqual(h.points.map((p) => p.saved ?? p.kind), ['raw', 'step', 'step', 'Mine']); });
const mine = await step('measure it', () => loud([bass]));
await step('back to raw', async () => { await h.go(daw, 0); (await loud()).forEach((v, i) => near(v, before[i])); assert.equal((await daw.overview()).channels.length, 3); });
await step('forward to the saved state', async () => { await h.go(daw, h.points.length - 1); assert.equal(h.points[h.pos].saved, 'Mine'); assert.equal((await daw.overview()).channels.length, 5); near((await loud([bass]))[0], mine[0]); near(mine[0], before[0] - 12); });
await step('selection stays as it was', () => assert.equal(readFileSync('/tmp/selected.txt', 'utf8'), '1 Vocal'));
const eq = (await daw.insertPlugin('master', 'ReaEQ')).slot;
await daw.insertPlugin('master', 'JS: volume');
await daw.setParams('master', eq, [{ id: '0', normalized: 0.8 }, { id: '1', normalized: 0.7 }]);
await daw.bypassPlugin('master', eq, true);
await daw.setMix([{ id: vocal, gain_db: -4, pan: 30, width: 50 }], 'Levels');
const all = async (c) => Promise.all(c.inserts.map(async (i) => [i.plugin, i.bypassed, ...(await daw.params(c.id, i.slot)).map((p) => `${p.name}=${p.value}`)]));
const picture = async () => Object.fromEntries(await Promise.all((await daw.overview()).channels.map(async (c) => [c.name, { gain: c.gain_db, pan: c.pan, width: c.width, output: c.output, sends: c.sends.map((s) => [s.to, s.gain_db, s.pre_fader]), inserts: await all(c) }])));
await step('a preset on the raw song', async () => {
  const { Second, ...want } = await picture(), preset = JSON.parse(JSON.stringify(await capture(daw, { mix: true, master: true }))); // Nothing plays through the second bus, so it stays out.
  await daw.checkpoint();
  await h.go(daw, 0);
  assert.equal((await daw.overview()).channels.length, 3);
  // One plug-in is there already, one is not installed here.
  const old = await daw.insertPlugin('master', 'ReaEQ');
  await daw.insertPlugin('master', 'ReaLimit');
  preset.channels[0].inserts.push({ plugin: 'VST: Gone (Nobody)', name: 'VST: Gone (Nobody)', chunk: preset.channels.at(-1).inserts[0].chunk });
  const map = match(preset.channels, (await daw.overview()).channels), problems = [];
  assert.deepEqual(map, [bass, vocal, 'new', '', 'master']);
  for (const part of ['mix', 'master']) await apply(daw, preset, { part, map, problems });
  assert.deepEqual(problems, [{ channel: 'Bass', what: 'VST: Gone (Nobody)', error: 'not_installed' }]);
  const got = await picture();
  assert.deepEqual(got.MASTER.inserts.map((i) => i[0]), ['VST: ReaEQ (Cockos)', 'VST: ReaLimit (Cockos)', 'JS: Volume Adjustment']);
  got.MASTER.inserts.splice(1, 1);
  assert.deepEqual(got, want);
  await loud();
});
rmSync(work, { recursive: true, force: true });
console.log(readFileSync('/tmp/undo.txt', 'utf8'), h.points);
console.log(process.exitCode ? 'REAPER has problems' : 'REAPER OK');
process.exit();
