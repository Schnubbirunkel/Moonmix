// Tries the bridge in a real REAPER on Linux. Usage: node test/app/reaper.js <folder with the reaper program>
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync, renameSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ReaperDaw, defaultReaperDir, installBridge } from '../../src/daw/reaper.js';
import { History } from '../../src/history.js';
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
  local s = io.open('/tmp/selected.txt', 'w')
  local t = reaper.GetSelectedTrack2(0, 0, true)
  local _, name = '', '' if t then _, name = reaper.GetTrackName(t) end
  s:write(reaper.CountSelectedTracks2(0, true) .. ' ' .. name) s:close()
  reaper.defer(look)
end
reaper.SetOnlyTrackSelected(reaper.GetTrack(0, 1))
look()
dofile('${resolve('test/app/probe.lua')}')`);
const byHand = (volume) => { writeFileSync('/tmp/hand.part', String(volume)); renameSync('/tmp/hand.part', '/tmp/hand.txt'); };
const reaper = spawn(join(dir, 'reaper'), ['-nosplash', '-newinst', join(work, 'Song.rpp')], { stdio: 'inherit' });
process.on('exit', () => reaper.kill('SIGKILL'));
const windows = () => { try { return execFileSync('xdotool', ['search', '--onlyvisible', '--name', '.'], { encoding: 'utf8' }).trim().split('\n').map((id) => `${id} ${execFileSync('xdotool', ['getwindowname', id], { encoding: 'utf8' }).trim()}`); } catch { return []; } };

const daw = new ReaperDaw({ reaperDir: config });
for (let i = 0; i < 60 && !daw.alive(); i++) {
  await sleep(1000);
  if (i % 5 === 4) { console.log(windows().join(' | ')); for (const w of windows()) if (!/Song/.test(w)) try { execFileSync('xdotool', ['windowfocus', '--sync', w.split(' ')[0], 'key', i % 10 === 4 ? 'Escape' : 'Return']); } catch { /* gone */ } }
}
assert.ok(daw.alive(), `REAPER did not start the bridge. Windows: ${windows()}`);
const step = async (name, fn) => { try { const v = await fn(); console.log(`ok ${name}`); return v; } catch (e) { console.log(`NOT OK ${name}: ${e.message}`); process.exitCode = 1; } };

await sleep(3000);
for (const w of windows()) if (!/Song/.test(w)) try { execFileSync('xdotool', ['windowclose', w.split(' ')[0]]); } catch { /* gone */ }
await sleep(1000);
console.log(windows());
const x = spawn('xterm', [], { stdio: 'ignore' });
await sleep(2000);
try { console.log('active', execFileSync('xdotool', ['getactivewindow', 'getwindowname'], { encoding: 'utf8' })); } catch (e) { console.log(e.message); }
for (let i = 0; i < 50 && !existsSync('/tmp/probe-done.txt'); i++) await sleep(500);
console.log(readFileSync(existsSync('/tmp/probe-done.txt') ? '/tmp/probe-done.txt' : '/tmp/probe.txt', 'utf8'));
process.exit();
