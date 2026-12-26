// A pretend LUNA session with sound, to try Moonmix without a DAW. Also used by the tests.
import { writeFileSync } from 'node:fs';
import { Luna } from '../vendor/luna-sdk/index.js';
import { LunaDaw } from './daw/luna.js';
import { writeWav } from './wav.js';

const RATE = 48000, SECONDS = 32, B = Luna.TICKS_PER_BEAT;
// name, type, format, fader, pan, plug-ins, sound(t, noise) -> sample
const TRACKS = [
  ['Kick', 'audio', 'mono', 0, 0, [], (t, n, b = t % 0.5) => Math.sin(2 * Math.PI * (48 + 90 * Math.exp(-b * 40)) * b) * Math.exp(-b * 9) * 0.8],
  ['Snare', 'audio', 'mono', -2, 0, [], (t, n, b = (t + 0.5) % 1) => (n * 0.5 + Math.sin(2 * Math.PI * 190 * b) * 0.4) * Math.exp(-b * 16) * 0.7],
  ['Bass', 'instrument', 'mono', 2, 0, ['demo.bass'], (t) => Math.tanh(Math.sin(2 * Math.PI * [55, 55, 65.4, 49][Math.floor(t / 2) % 4] * t) * 1.8) * 0.45],
  ['Guitar L', 'audio', 'mono', -3, -60, ['demo.amp'], (t, n) => Math.tanh([110, 165, 220, 330].reduce((s, f) => s + Math.sin(2 * Math.PI * f * t), 0) * 1.5) * 0.3 + n * 0.02],
  ['Guitar R', 'audio', 'mono', -3, 60, ['demo.amp'], (t, n) => Math.tanh([110.4, 164.6, 220.7, 329].reduce((s, f) => s + Math.sin(2 * Math.PI * f * t), 0) * 1.5) * 0.3 + n * 0.02],
  ['Vocal', 'audio', 'mono', -8, 0, [], (t, n) => (t < 4 ? 0 : [1, 2, 3, 5, 8, 13].reduce((s, h) => s + Math.sin(2 * Math.PI * 220 * h * t + Math.sin(2 * Math.PI * 5 * t) * 0.3) / h, 0) * 0.22 * (0.6 + 0.4 * Math.sin(2 * Math.PI * 0.7 * t)) + n * 0.01)],
];
const PLUGINS = [
  ['uaudio_channel_eq', 'LUNA EQ', ['EQ']], ['uaudio_channel_comp', 'LUNA Compressor', ['Dynamics', 'Compressor']], ['uaudio_limiter', 'LUNA Limiter', ['Dynamics', 'Limiter']],
  ['uaudio_reverb', 'LUNA Reverb', ['Reverb']], ['demo.amp', 'Demo Guitar Amp', ['Amp']],
];
const PARAMS = {
  uaudio_channel_eq: [['low_cut', 'Low Cut', (n) => `${Math.round(20 * 20 ** n)} Hz`], ['mid_freq', 'Mid Freq', (n) => { const f = 100 * 100 ** n; return f >= 1000 ? `${(f / 1000).toFixed(2)} kHz` : `${Math.round(f)} Hz`; }], ['mid_gain', 'Mid Gain', (n) => `${(n * 30 - 15).toFixed(1)} dB`]],
  uaudio_channel_comp: [['threshold', 'Threshold', (n) => `${(n * 60 - 60).toFixed(1)} dB`], ['ratio', 'Ratio', (n) => `${(1 + n * 19).toFixed(1)}:1`], ['attack', 'Attack', (n) => `${(0.1 * 1000 ** n).toFixed(1)} ms`], ['mode', 'Mode', (n) => ['VCA', 'FET', 'Opto'][Math.min(2, Math.floor(n * 3))]]],
  uaudio_limiter: [['ceiling', 'Ceiling', (n) => `${(n * 20 - 20).toFixed(1)} dB`], ['gain', 'Gain', (n) => `${(n * 24).toFixed(1)} dB`]],
};

export async function demoEngine() {
  const engine = new Luna.MockEngine({ clock: false });
  for (const [id, name, categories] of PLUGINS) engine.addPlugin(id, { name, manufacturer: id.startsWith('uaudio') ? 'Universal Audio' : 'Demo', categories, effectType: 'effect' });
  engine.addPlugin('demo.bass', { name: 'Demo Bass', manufacturer: 'Demo', categories: ['Instrument'], effectType: 'instrument' });
  engine.addSession('demo', { name: 'Demo Song', tracks: [] });
  TRACKS.forEach(([name, trackType, stemFormat], i) => engine.addTrack('demo', `t${i}`, { name, trackType, stemFormat }));

  // The mock knows two parameters for every plug-in; give ours real ones.
  const set = engine.setValue.bind(engine), scales = new Map();
  engine.setValue = (path, prop, value) => {
    set(path, prop, value);
    const slot = /^(\/sessions\/demo\/(?:tracks|buses)\/[^/]+\/effects\/[^/]+)$/.exec(path);
    if (slot && prop === 'external_sdk_instance_id' && value != null) {
      for (const [id, name, show] of PARAMS[engine.value(path, 'plugin_id')] ?? []) {
        const p = `${path}/controls/${id}`;
        if (!engine.has(p)) engine.addControl(p, 'parameter', { discrete: false, value: 0.5, real: 0.5, str: show(0.5), automatable: true, normalized: 0.5 });
        set(p, 'name', name); set(p, 'initialized', null); scales.set(p, show);
        engine.afterReply(() => set(p, 'initialized', true));
      }
    }
  };
  // The first wait lets the engine deliver what it queued while it was filled.
  await engine.settled();
  const noise = Float32Array.from({ length: RATE }, () => Math.random() * 2 - 1);
  const dry = TRACKS.map(([, , , , , , sound]) => Float32Array.from({ length: RATE * SECONDS }, (_, i) => sound(i / RATE, noise[i % RATE])));
  const strip = (path) => {
    const c = `${path}/outputs/main/controls`, has = (n) => engine.has(`${c}/${n}`);
    const pan = has('pan') ? engine.value(`${c}/pan`, 'normalized_value') : 0.5;
    const on = engine.value(`${c}/mute`, 'real_value') ? 0 : 10 ** (engine.value(`${c}/gain`, 'real_value') / 20);
    return [on * Math.cos(pan * Math.PI / 2) * Math.SQRT2, on * Math.sin(pan * Math.PI / 2) * Math.SQRT2];
  };
  engine.overrideCommand('/renders/start', (data) => {
    const path = `/renders/${data.uid}`, job = jobs.get(data.uid);
    const sec = (p) => (engine.value('/sessions/demo/contexts/main', p) ?? 0) / B * 60 / (engine.value('/sessions/demo/transport', 'tempo') ?? 120);
    const from = Math.round(sec('selection_start') * RATE), n = Math.max(1, Math.round(sec('selection_stop') * RATE) - from);
    const mixTrack = (i, out) => {
      const [l, r] = strip(`/sessions/demo/tracks/t${i}`);
      for (let k = 0; k < n; k++) { const v = dry[i][from + k] ?? 0; out[0][k] += v * l; out[1][k] += v * r; }
    };
    for (const [uid, fileUid] of Object.entries({ ...job.tracks, ...job.buses })) {
      const out = [new Float32Array(n), new Float32Array(n)], track = /^t(\d)$/.exec(uid);
      if (track) mixTrack(Number(track[1]), out);
      else if (engine.value(`/sessions/demo/buses/${uid}`, 'bus_type') === 'master') {
        TRACKS.forEach((_, i) => mixTrack(i, out));
        const [l, r] = strip(`/sessions/demo/buses/${uid}`);
        for (let k = 0; k < n; k++) { out[0][k] *= l * 0.6; out[1][k] *= r * 0.6; }
      }
      writeFileSync(job.output_paths[fileUid], writeWav(out, RATE));
    }
    set(path, 'state', 'running');
    setTimeout(() => engine.finishRender(data.uid, { state: 'completed' }), 20);
    return null;
  });
  const jobs = new Map(), handle = engine.handle.bind(engine);
  engine.handle = (from, verb, path, data) => { if (path.startsWith('/renders/new')) jobs.set(data.uid, data);
    const p = path.split('?')[0], owner = p.replace(/\/normalized_value$/, '');
    if (verb !== 'set' || owner === p || !scales.has(owner)) return handle(from, verb, path, data);
    return handle(from, verb, path, data).then((r) => { set(owner, 'string_value', scales.get(owner)(engine.value(owner, 'normalized_value'))); return r; });
  };
  return engine;
}

export async function demoDaw() {
  const engine = await demoEngine();
  const daw = new LunaDaw({ connect: () => Luna.connect({ port_: engine.port(), log: () => {} }) });
  daw.label = 'LUNA (Demo)';
  const s = await daw.session();
  for (const [i, [, type, , gain_db, pan, plugins]] of TRACKS.entries()) {
    engine.addMidiClip('demo', `t${i}`, { startTick: 0, stopTick: SECONDS * 2 * B });
    await daw.setMix([{ id: `t${i}`, gain_db, pan }], 'Demo');
    for (const p of plugins) await daw.insertPlugin(`t${i}`, p, type === 'instrument' ? { slot: 'instrument' } : {});
  }
  for (const [bar, name] of [[1, 'Intro'], [3, 'Verse'], [9, 'Chorus']]) await s.addMarker(s.musical.timeline.tickAt({ bar }), name);
  await daw.setMix([{ id: s.master.id, pan_left: -100, pan_right: 100 }], 'Demo');
  // The pretend engine keeps no undo history for grouped edits, so the demo brings its own.
  const saved = [], walk = (path, out = new Map()) => { out.set(path, engine.properties(path)); for (const c of engine.children(path)) walk(`${path}/${c}`, out); return out; };
  daw.checkpoint = async () => { await engine.settled(); return (at = saved.push([...walk('/sessions/demo/tracks'), ...walk('/sessions/demo/buses')]) - 1); };
  let at;
  daw.locate = async (tokens) => ({ alive: tokens, current: tokens.includes(at) ? at : undefined });
  daw.restore = async (token) => {
    for (const [path, props] of saved[token]) if (engine.has(path)) for (const [k, v] of Object.entries(props)) if (engine.value(path, k) !== v && !Array.isArray(v)) engine.setValue(path, k, v);
    await engine.settled();
    at = token;
  };
  daw.engine = engine;
  return daw;
}
