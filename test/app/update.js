// Installs the packaged app on this computer and lets it update itself. Only for the build servers.
// Usage: node test/app/update.js <program> <installer of this version> <installer of version 99.0.0>
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

assert.ok(process.env.CI, 'This replaces an installed Moonmix, so it runs only on the build servers.');
const [program, installer, next] = process.argv.slice(2).map((p) => resolve(p)), MAC = process.platform === 'darwin';
const content = readFileSync(next), digest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
const server = http.createServer((req, res) => {
  if (req.url === '/file') return createReadStream(next).pipe(res);
  res.end(JSON.stringify({ tag_name: 'v99.0.0', body: '', assets: [{ name: basename(next), size: statSync(next).size, digest, browser_download_url: `http://127.0.0.1:${server.address().port}/file` }] }));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

let installed, data;
if (MAC) {
  execFileSync('/usr/bin/ditto', [resolve(dirname(program), '../..'), '/Applications/Moonmix.app']);
  installed = '/Applications/Moonmix.app/Contents/MacOS/Moonmix';
  data = join(homedir(), 'Library/Application Support/Moonmix');
} else {
  execFileSync(installer, ['/S']);
  installed = join(process.env.LOCALAPPDATA, 'Programs/moonmix/Moonmix.exe');
  data = join(process.env.APPDATA, 'Moonmix');
}
assert.ok(existsSync(installed), installed);
const state = async (method = 'GET', name = 'state') => {
  const { token } = JSON.parse(readFileSync(join(data, 'settings.json'), 'utf8'));
  const r = await fetch(`http://127.0.0.1:4760/api/${name}`, { method, headers: { 'x-moonmix': token }, body: method === 'GET' ? undefined : '{}' });
  assert.equal(r.status, 200);
  return r.json();
};
async function until(what, seconds, check) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) { try { if (await check()) return; } catch { /* not there yet */ } }
  throw new Error(`Timed out: ${what}. ${JSON.stringify((await state().catch((e) => ({ update: e.message }))).update)}`);
}
spawn(installed, [], { env: { ...process.env, MOONMIX_UPDATE_FEED: `http://127.0.0.1:${server.address().port}/` }, stdio: 'inherit', detached: true }).unref();
await until('the app finds the new version', 90, async () => (await state()).update.latest === '99.0.0');
assert.notEqual((await state()).update.version, '99.0.0');
await state('POST', 'update');
await until('the new version runs', 240, async () => (await state()).update.version === '99.0.0');
if (MAC) {
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '/Applications/Moonmix.app']);
  assert.deepEqual(readdirSync('/Applications').filter((f) => f.startsWith('.moonmix-update')), []);
}
console.log('Update OK');
process.exit(0);
