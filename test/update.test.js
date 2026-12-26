import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Updater, newer } from '../src/update.js';

const content = Buffer.alloc(300_000, 'moon'), digest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
async function setup(release = {}, options = {}) {
  let downloads = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/file') { downloads++; return res.end(content); }
    res.end(JSON.stringify({ tag_name: 'v0.10.0', body: 'Neu', assets: [{ name: 'Moonmix-0.10.0-Mac.dmg', size: content.length, digest, browser_download_url: `http://127.0.0.1:${server.address().port}/file` }], ...release }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const seen = [], installed = [], dir = join(mkdtempSync(join(tmpdir(), 'mm-up-')), 'update');
  let quits = 0;
  const u = new Updater({ version: '0.9.0', dir, platform: 'darwin', feed: `http://127.0.0.1:${server.address().port}/`, install: async (f, v) => installed.push([readFileSync(f).equals(content), v]), quit: () => quits++, send: (e) => seen.push(e.update), ...options });
  return { u, seen, installed, dir, server, quits: () => quits, downloads: () => downloads };
}

test('compares versions as numbers', () => {
  assert.ok(newer('v0.10.0', '0.9.9')); assert.ok(newer('1.0.0', '0.99.0'));
  for (const v of ['0.9.9', '0.9.8', 'v1.0.0-beta', '', undefined]) assert.equal(newer(v, '0.9.9'), false);
});

test('finds, downloads and installs a new version', async () => {
  const s = await setup();
  await s.u.check();
  assert.equal(s.u.view().latest, '0.10.0');
  await s.u.update();
  assert.deepEqual(s.installed, [[true, '0.10.0']]);
  assert.equal(s.quits(), 1);
  assert.ok(s.seen.some((x) => x.status === 'downloading' && x.progress === 100));
  assert.equal(s.seen.at(-1).status, 'installing');
  s.server.close();
});

test('rejects a damaged download, an old version and foreign addresses', async () => {
  const bad = await setup({ assets: [{ name: 'Moonmix-0.10.0-Mac.dmg', size: 3, digest: `sha256:${'0'.repeat(64)}`, browser_download_url: '' }] });
  bad.u.from = '';
  await bad.u.check();
  bad.u.file.url = `http://127.0.0.1:${bad.server.address().port}/file`;
  await bad.u.update();
  assert.equal(bad.u.view().error, 'update_download'); assert.equal(bad.installed.length, 0); assert.equal(bad.quits(), 0); assert.deepEqual(readdirSync(bad.dir), []);
  bad.server.close();
  const old = await setup({ tag_name: 'v0.9.0' });
  await old.u.check(); assert.equal(old.u.view().status, 'current');
  old.server.close();
  const foreign = await setup();
  foreign.u.from = 'https://github.com/';
  await foreign.u.check(); assert.equal(foreign.u.view().latest, undefined);
  foreign.server.close();
  await assert.rejects(foreign.u.check(), /update_offline/);
});

test('never interrupts the AI, and does not download twice', async () => {
  let busy = false;
  const s = await setup({}, { busy: () => busy, send: (e) => { if (e.update.progress === 100) busy = true; } });
  await s.u.check();
  await s.u.update();
  assert.equal(s.u.view().error, 'busy'); assert.equal(s.quits(), 0);
  busy = false;
  await s.u.update();
  assert.equal(s.quits(), 1); assert.equal(s.downloads(), 1);
  s.server.close();
});
