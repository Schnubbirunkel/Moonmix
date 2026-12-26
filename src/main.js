#!/usr/bin/env node
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';

if (Number(process.versions.node.split('.')[0]) < 22) { console.error('Moonmix needs Node.js 22 or newer: https://nodejs.org'); process.exit(1); }
const { App } = await import('./app.js');
const { Store } = await import('./config.js');
const demo = process.argv.includes('--demo'), quiet = process.argv.includes('--no-browser');

const show = (url) => {
  console.log(`\n  Moonmix: ${url}\n\n  Keep this window open. Close it, or press Ctrl+C, to quit.\n`);
  if (quiet) return;
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  execFile(cmd, args, () => {});
};
const daws = {};
if (demo) { const { demoDaw } = await import('./demo.js'); daws.luna = await demoDaw(); }
const app = new App({ store: new Store(demo ? mkdtempSync(join(tmpdir(), 'moonmix-demo-')) : undefined), daws, demo, port: demo ? 4761 : 4760 });
try { await app.listen(); } catch (e) {
  if (e.code !== 'EADDRINUSE') throw e;
  show(`http://127.0.0.1:${app.port}/`); // Already running: just open it.
  process.exit(0);
}
show(`http://127.0.0.1:${app.port}/`);
const quit = () => { void app.close(); setTimeout(() => process.exit(0), 300); };
process.on('SIGINT', quit).on('SIGTERM', quit).on('SIGHUP', quit);
process.on('unhandledRejection', (e) => console.error(e?.message ?? e)); // A lost DAW connection must not end the program.
