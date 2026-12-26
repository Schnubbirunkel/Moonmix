import { Worker } from 'node:worker_threads';
import { availableParallelism } from 'node:os';

function run(file, options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./analysis-worker.js', import.meta.url), { workerData: { file, options } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => code && reject(new Error(`Analysis stopped (${code})`)));
  });
}
/** Analyse WAV files in parallel; one bad file does not lose the others. */
export async function measureFiles(files, options = {}) {
  const results = new Array(files.length);
  let next = 0;
  const lane = async () => {
    for (let i = next++; i < files.length; i = next++) results[i] = await run(files[i], options).catch((e) => ({ error: e.message }));
  };
  await Promise.all(Array.from({ length: Math.min(files.length, 4, Math.max(1, availableParallelism() - 1)) }, lane));
  return results;
}
