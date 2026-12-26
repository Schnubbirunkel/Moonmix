import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Speech, pieces } from '../src/speech.js';

const work = () => mkdtempSync(join(tmpdir(), 'mm-speech-'));
const contents = { a: Buffer.alloc(400_000, 'moon'), b: Buffer.from('mix') };
const files = Object.entries(contents).map(([n, c]) => [n, c.length, gzipSync(c).length, createHash('sha256').update(c).digest('hex')]);
async function serve(answer = (name, res) => res.end(gzipSync(contents[name]))) {
  const asked = [], server = http.createServer((req, res) => { const name = req.url.slice(1).replace('.gz', ''); asked.push(name); answer(name, res); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { from: `http://127.0.0.1:${server.address().port}/`, asked, close: () => { server.closeAllConnections(); server.close(); } };
}

test('the speech model is downloaded, unpacked and checked, and only what is missing', async () => {
  const s = await serve(), seen = [], dir = join(work(), 'speech'), speech = new Speech({ dir, files, from: s.from, send: (e) => seen.push(e.speech) });
  assert.equal(speech.view().ready, false);
  assert.throws(() => speech.transcribe(new Float32Array(1)), /speech_missing/);
  await speech.load();
  assert.equal(speech.view().ready, true);
  assert.deepEqual(readFileSync(join(dir, 'a')), contents.a);
  assert.ok(seen.some((v) => v.loading) && seen.at(-1).ready);
  writeFileSync(join(dir, 'b'), '');
  await speech.load();
  assert.deepEqual(s.asked, ['a', 'b', 'b']);
  speech.remove();
  assert.equal(existsSync(dir), false);
  s.close();
});
test('a damaged or broken off download leaves nothing behind', async () => {
  for (const answer of [(_, res) => res.end(gzipSync('other')), (_, res) => { res.statusCode = 404; res.end(); }]) {
    const s = await serve(answer), dir = work(), speech = new Speech({ dir, files, from: s.from });
    await speech.load();
    assert.equal(speech.view().error, 'speech_download');
    assert.deepEqual(readdirSync(dir), []);
    s.close();
  }
  const s = await serve((_, res) => res.write(gzipSync(contents.a).subarray(0, 50))), dir = work(), speech = new Speech({ dir, files, from: s.from });
  const loading = speech.load();
  setTimeout(() => speech.cancel(), 200);
  await loading;
  assert.deepEqual([speech.view().error, speech.view().loading, readdirSync(dir)], [undefined, false, []]);
  s.close();
});
test('the recogniser runs beside the app, and a crash does not take it along', async () => {
  const s = await serve(), dir = work(), worker = join(work(), 'worker.mjs');
  writeFileSync(worker, "process.on('message', ({ id, samples }) => { if (samples.length === 3) process.exit(1); process.send(samples.length === 2 ? { id, error: 'no' } : { id, text: `${samples.constructor.name} ${samples.length}` }); });");
  const speech = new Speech({ dir, files, from: s.from, worker });
  await speech.load();
  assert.equal(await speech.transcribe(new Float32Array(5)), 'Float32Array 5');
  await assert.rejects(speech.transcribe(new Float32Array(3)), /speech_failed/);
  await assert.rejects(speech.transcribe(new Float32Array(2)), /speech_failed/);
  assert.equal(await speech.transcribe(new Float32Array(4)), 'Float32Array 4');
  speech.close(); s.close();
});
test('long recordings are cut in a pause', () => {
  const x = new Float32Array(16000 * 60).fill(0.5);
  x.fill(0, 16000 * 20, 16000 * 21);
  const parts = pieces(x);
  assert.equal(parts.reduce((n, p) => n + p.length, 0), x.length);
  assert.ok(parts.every((p) => p.length <= 16000 * 25));
  assert.ok(parts[0].length > 16000 * 20 && parts[0].length < 16000 * 21);
  assert.equal(pieces(new Float32Array(0)).length, 1);
});
