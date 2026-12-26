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
import { writeWav } from '../../src/wav.js';

const dir = resolve(process.argv[2]), work = mkdtempSync(join(tmpdir(), 'mm-reaper-')), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tone = (hz, amp) => { const x = Float32Array.from({ length: 48000 * 6 }, (_, i) => Math.sin(2 * Math.PI * hz * i / 48000) * amp); return [x, x]; };
const track = (name, file) => `  <TRACK\n    NAME ${name}\n    <ITEM\n      POSITION 0\n      LENGTH 6\n      <SOURCE WAVE\n        FILE "${file}"\n      >\n    >\n  >\n`;
for (const [n, hz, a] of [['a', 200, 0.3], ['b', 2000, 0.1]]) writeFileSync(join(work, `${n}.wav`), writeWav(tone(hz, a), 48000));
writeFileSync(join(work, 'Song.rpp'), `<REAPER_PROJECT 0.1 "7.0" 1\n  SAMPLERATE 48000 0 0\n  TEMPO 120 4 4\n${track('Bass', join(work, 'a.wav'))}${track('Vocal', join(work, 'b.wav'))}>\n`);
assert.ok(process.env.CI, 'This sets up REAPER in the home folder, so it runs only on the build servers.');
const config = defaultReaperDir();
mkdirSync(config, { recursive: true });
writeFileSync(join(config, 'reaper.ini'), '[REAPER]\nofflineinact=1\n' + (process.env.INI ?? '').replaceAll(',', '\n') + '\n');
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
const offline = async () => { for (let i = 0; i < 60; i++) { if (Number(readFileSync('/tmp/length.txt', 'utf8') || 1) === 0) return; await sleep(250); } throw new Error('the media stayed online'); };
await step('media go offline in the background', offline);
await step('status', async () => console.log(await daw.status()));
const first = await step('overview', () => daw.overview()), ids = first.channels.map((c) => c.id), [bass, vocal] = ids;
assert.deepEqual(first.channels.map((c) => c.name), ['Bass', 'Vocal', 'MASTER']);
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
const show = async (n) => { try { const e = await daw.call('envs', { id: vocal }); console.log('##', n, 'auto', e.auto, 'vol', e.vol, e.envs.map((x) => `${x.name} mode ${x.mode} ${x.pts.join(' ')} act ${/ACT.*/.exec(x.chunk)} vis ${/VIS.*/.exec(x.chunk)} type ${/VOLTYPE.*/.exec(x.chunk)}`), 'LOUD', await loud()); } catch (e) { console.log('##', n, e.message); } };
const pts = [{ sec: 0.95, value: 0 }, { sec: 1, value: 2 }, { sec: 3, value: 2 }, { sec: 3.05, value: 0 }];
const write = () => daw.writeAutomation(vocal, { what: 'gain' }, pts, 'Fader');
for (const auto of [0, 1, 2, 3, 4, 5]) {
  await daw.call('lua', { code: `reaper.SetTrackAutomationMode(reaper.GetTrack(0,1), ${auto})` });
  await daw.setMix([{ id: vocal, gain_db: -6 }], 'x');
  await write(); await show(`automation mode ${auto}`);
  await daw.setMix([{ id: vocal, gain_db: -6 }], 'x'); await show('fader after');
  await daw.call('lua', { code: `for _ = 1, 40 do local u = reaper.Undo_CanUndo2(0) if not u then break end reaper.Undo_DoUndo2(0) end` });
  await show('undone');
}
for (const [name, act, vis] of [['hidden', 1, 0], ['inactive', 0, 1], ['inactive and hidden', 0, 0]]) {
  await daw.call('lua', { code: `local t = reaper.GetTrack(0,1) reaper.SetOnlyTrackSelected(t) reaper.Main_OnCommand(40406,0) local e = reaper.GetTrackEnvelopeByName(t,'Volume') local _, c = reaper.GetEnvelopeStateChunk(e,'',false) c = c:gsub('ACT %d','ACT ${act}'):gsub('VIS %d','VIS ${vis}') reaper.SetEnvelopeStateChunk(e,c,false)` });
  await show(`made ${name}`); await write(); await show(`written ${name}`);
  await daw.call('lua', { code: `for _ = 1, 40 do local u = reaper.Undo_CanUndo2(0) if not u then break end reaper.Undo_DoUndo2(0) end` });
}
const h = { points: [] };
rmSync(work, { recursive: true, force: true });
console.log(readFileSync('/tmp/undo.txt', 'utf8'), h.points);
console.log(process.exitCode ? 'REAPER has problems' : 'REAPER OK');
process.exit();
