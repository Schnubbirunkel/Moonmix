import test from 'node:test';
import assert from 'node:assert/strict';
import { analyze, compare } from '../src/analysis.js';
import { parseWav, writeWav } from '../src/wav.js';
import { parseDisplay, seekDisplay } from '../src/params.js';

const RATE = 48000, sine = (f, db, s = 20, phase = 0) => Float32Array.from({ length: RATE * s }, (_, i) => 10 ** (db / 20) * Math.sin(2 * Math.PI * f * i / RATE + phase));
const near = (a, b, tol = 0.1) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b} ± ${tol}`);

test('EBU Tech 3341: a stereo 1 kHz sine at -23 dBFS is -23 LUFS', () => {
  for (const db of [-23, -33]) { const x = sine(1000, db); near(analyze({ channels: [x, x], sampleRate: RATE }).lufs_integrated, db); }
});
test('the relative gate ignores quiet passages (Tech 3341 case 3)', () => {
  const x = new Float32Array(RATE * 80);
  x.set(sine(1000, -36, 10)); x.set(sine(1000, -23, 60), RATE * 10); x.set(sine(1000, -36, 10), RATE * 70);
  near(analyze({ channels: [x, x], sampleRate: RATE }).lufs_integrated, -23);
});
test('loudness range (Tech 3342 case 1): 10 LU', () => {
  const x = new Float32Array(RATE * 40);
  x.set(sine(1000, -20, 20)); x.set(sine(1000, -30, 20), RATE * 20);
  near(analyze({ channels: [x, x], sampleRate: RATE }).loudness_range_lu, 10, 1);
});
test('true peak finds what lies between samples', () => {
  const x = sine(RATE / 4, -6, 5, Math.PI / 4); // Samples sit 3 dB below the crest.
  near(analyze({ channels: [x, x], sampleRate: RATE }).true_peak_dbtp, -6, 0.4);
});
test('bands, width and silence', () => {
  const low = analyze({ channels: [sine(80, -10), sine(80, -10)], sampleRate: RATE });
  near(low.band_balance_db.bass, 0); assert.equal(low.side_percent, 0); assert.equal(low.correlation, 1);
  const wide = analyze({ channels: [sine(3000, -10), sine(3000, -10).map((v) => -v)], sampleRate: RATE });
  assert.equal(wide.side_percent, 100); near(wide.band_balance_db.presence, 0);
  const left = analyze({ channels: [sine(500, -10), new Float32Array(RATE * 20)], sampleRate: RATE });
  assert.deepEqual([left.left_minus_right_db, left.correlation], [99, 0]);
  assert.equal(analyze({ channels: [new Float32Array(RATE)], sampleRate: RATE }).silent, true);
  assert.ok(compare(low, wide).band_balance_db.presence > 20);
});
test('WAV round trip in 16, 24 and 32 bit', () => {
  const x = sine(440, -6, 1);
  for (const bits of [16, 24, 32]) { const w = parseWav(writeWav([x, x], 44100, bits)); assert.equal(w.sampleRate, 44100); assert.equal(w.frames, x.length); near(w.channels[1][777], x[777], 0.0001); }
  assert.throws(() => parseWav(Buffer.from('nonsense nonsense')));
});
test('display values', () => {
  for (const [s, v] of [['-18.5 dB', -18.5], ['2.5 kHz', 2500], ['2,5 kHz', 2500], ['300 Hz', 300], ['1.2 s', 1200], ['30 ms', 30], ['4.0:1', 4], ['−6 dB', -6], ['-inf dB', -1e6], ['L30', -30], ['Opto', null], ['50 %', 50], ['-18dB', -18], ['-0.5db', -0.5], ['+12st', 12], ['1/8', null], ['1/4 T', null]]) assert.equal(parseDisplay(s), v, s);
});
test('finds the setting behind a display value, also when it runs backwards or not in order', async () => {
  const log = (n) => { const f = 20 * 1000 ** n; return f >= 1000 ? `${(f / 1000).toFixed(2)} kHz` : `${f.toFixed(0)} Hz`; };
  assert.match((await seekDisplay('3 kHz', log)).display, /^(2\.9[7-9]|3\.0[0-3]) kHz$/);
  near(parseDisplay((await seekDisplay('-20 dB', (n) => `${(-60 * n).toFixed(1)} dB`)).display), -20, 0.2);
  near(parseDisplay((await seekDisplay('8', (n) => `${(10 * Math.sin(Math.PI * n)).toFixed(2)}`)).display), 8, 0.1);
  assert.equal((await seekDisplay('+30 dB', (n) => `${(n * 24 - 12).toFixed(1)} dB`)).exact, false);
  assert.equal((await seekDisplay('fet', (n) => ['VCA', 'FET', 'Opto'][Math.min(2, Math.floor(n * 3))])).display, 'FET');
  assert.equal((await seekDisplay('1/8', (n) => ['1/4', '1/8', '1/16'][Math.min(2, Math.floor(n * 3))])).display, '1/8');
  near(parseDisplay((await seekDisplay('0.3 ms', (n) => `${(n * n * 10).toFixed(2)} ms`)).display), 0.3, 0.011);
  assert.equal((await seekDisplay('Tube', () => 'VCA')).normalized, null);
});
