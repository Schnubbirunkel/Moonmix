// Voice input: turns speech into text on this computer. Nothing that is said leaves it.
// The model is large, so it is fetched only when somebody wants to dictate.
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';

const FROM = 'https://github.com/Schnubbirunkel/Moonmix/releases/download/speech-parakeet-v3/';
/** name, bytes on disk, bytes to fetch, checksum of the unpacked file */
export const FILES = [
  ['tokens.txt', 93939, 45524, 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d'],
  ['joiner.int8.onnx', 6355277, 3899792, 'cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98'],
  ['decoder.int8.onnx', 11845274, 9028082, '0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5'],
  ['encoder.int8.onnx', 42455691, 37377943, 'd3b34b1c10a55f1346d8d7d9ab20e162ecda65dc128c3eb46cc80580d5e126ec'],
  ['encoder.int8.weights', 610897920, 428352399, '20ae5418d9d0a91e0ebe711d1c308dc01b63995aa7e46da42ab2b4e53106e98f'],
];
const IDLE = 180_000;

export class Speech {
  constructor({ dir, send = () => {}, from = FROM, files = FILES, worker = fileURLToPath(new URL('./speech-worker.js', import.meta.url)) }) {
    Object.assign(this, { dir, send, from, files, worker, jobs: new Map(), next: 0, state: {} });
  }
  has([name, size]) { const f = join(this.dir, name); return existsSync(f) && statSync(f).size === size; }
  get ready() { return this.files.every((f) => this.has(f)); }
  view() { return { ready: !this.loading && this.ready, loading: Boolean(this.loading), megabytes: Math.round(this.files.reduce((n, f) => n + f[2], 0) / 1e6), ...this.state }; }
  set(state) { this.state = state; this.send({ type: 'speech', speech: this.view() }); }

  /** Fetches what is missing in the background; the window follows it through `send`. */
  async load() {
    if (this.loading || this.ready) return;
    const { signal } = (this.loading = new AbortController());
    const total = this.files.reduce((n, f) => n + f[2], 0);
    let done = 0, shown = 0, error;
    this.set({ progress: 0 });
    try {
      mkdirSync(this.dir, { recursive: true });
      for (const file of this.files) {
        if (this.has(file)) { done += file[2]; continue; }
        await this.fetch(file, signal, (bytes) => {
          done += bytes;
          const progress = Math.min(99, Math.floor((done / total) * 100));
          if (progress > shown) this.set({ progress: shown = progress });
        });
      }
    } catch (e) { if (!signal.aborted) error = e.code === 'ENOSPC' ? 'speech_space' : 'speech_download'; }
    this.loading = undefined;
    this.set(error ? { error } : {});
  }
  async fetch([name, , , hash], signal, count) {
    const part = join(this.dir, `${name}.part`), sum = createHash('sha256');
    try {
      const r = await fetch(`${this.from}${name}.gz`, { headers: { 'user-agent': 'Moonmix' }, signal });
      if (!r.ok) throw new Error(String(r.status));
      const fetched = new Transform({ transform: (chunk, _, next) => { count(chunk.length); next(null, chunk); } });
      const unpacked = new Transform({ transform: (chunk, _, next) => { sum.update(chunk); next(null, chunk); } });
      await pipeline(Readable.fromWeb(r.body), fetched, createGunzip(), unpacked, createWriteStream(part), { signal });
      if (sum.digest('hex') !== hash) throw new Error('The file is damaged');
      renameSync(part, join(this.dir, name));
    } finally { rmSync(part, { force: true }); }
  }
  cancel() { this.loading?.abort(); }
  remove() { this.cancel(); this.close(); rmSync(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); this.set({}); }

  /** `samples`: mono, 16 kHz, -1 to 1. */
  transcribe(samples) {
    if (!this.ready) throw new Error('speech_missing');
    // A process of its own: the model takes over a gigabyte of memory, and all of it comes back when it ends.
    if (!this.child) {
      const child = (this.child = fork(this.worker, [this.dir], { serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
      const end = (reason) => {
        if (this.child === child) this.child = undefined;
        for (const [id, job] of this.jobs) if (job.child === child) { this.jobs.delete(id); job.reject(new Error('speech_failed', { cause: reason })); }
      };
      child.on('message', ({ id, text, error }) => {
        const job = this.jobs.get(id);
        this.jobs.delete(id);
        if (error) { console.error(error); job?.reject(new Error('speech_failed')); } else job?.resolve(text);
        clearTimeout(this.idle);
        if (!this.jobs.size) { this.idle = setTimeout(() => this.close(), IDLE); this.idle.unref(); }
      });
      child.on('error', end).on('exit', end);
    }
    clearTimeout(this.idle);
    const id = this.next++, child = this.child;
    return new Promise((resolve, reject) => { this.jobs.set(id, { resolve, reject, child }); child.send({ id, samples }, (e) => { if (e) { this.jobs.delete(id); reject(new Error('speech_failed')); } }); });
  }
  /** Loads the model while the user is still speaking. */
  warm() { void this.transcribe(new Float32Array(0)).catch(() => {}); }
  close() { clearTimeout(this.idle); this.child?.kill(); this.child = undefined; }
}

/** Long recordings are cut in the quietest moment, because memory grows with the length of a piece. */
export function pieces(samples, rate = 16000, shortest = 15, longest = 25) {
  const out = [], frame = rate / 10;
  let from = 0;
  while (samples.length - from > longest * rate) {
    let best = 0, quiet = Infinity;
    for (let at = from + shortest * rate; at + frame <= from + longest * rate; at += frame / 2) {
      let sum = 0;
      for (let i = at; i < at + frame; i++) sum += samples[i] ** 2;
      if (sum < quiet) { quiet = sum; best = at + frame / 2; }
    }
    out.push(samples.subarray(from, best));
    from = best;
  }
  out.push(samples.subarray(from));
  return out;
}
