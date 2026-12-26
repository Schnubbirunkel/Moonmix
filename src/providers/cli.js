import { spawn, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

const WIN = process.platform === 'win32', H = homedir();
const EXTRA = WIN
  ? [join(H, '.local/bin'), join(process.env.LOCALAPPDATA ?? '', 'agy/bin'), join(process.env.APPDATA ?? '', 'npm')]
  : [join(H, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', join(H, '.npm-global/bin')];

export function findProgram(name, custom) {
  if (custom) return existsSync(custom) ? custom : undefined;
  const dirs = [...(process.env.PATH ?? '').split(delimiter), ...EXTRA].filter(Boolean);
  for (const ext of WIN ? ['.exe', '.cmd'] : ['']) for (const d of dirs) if (existsSync(join(d, name + ext))) return join(d, name + ext);
  return undefined;
}
// Every argument is ours, never the user's text: that goes through stdin.
const quote = (a) => `"${a.replace(/"/g, '""')}"`;
export function start(program, args, options) {
  if (WIN && /\.cmd$/i.test(program)) return spawn(`${quote(program)} ${args.map(quote).join(' ')}`, { ...options, shell: true, windowsHide: true });
  return spawn(program, args, { ...options, windowsHide: true });
}
export function stop(child) {
  if (child.exitCode !== null) return;
  if (WIN) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
  else { child.kill('SIGTERM'); setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 3000).unref(); }
}
/** Open a terminal window with the program in it, for signing in. */
export function openInTerminal(program) {
  const [cmd, args, options] = process.platform === 'darwin' ? ['open', ['-a', 'Terminal', program]]
    : WIN ? ['cmd.exe', ['/d', '/s', '/c', `"start "Moonmix" cmd.exe /k "${quote(program)}""`], { windowsVerbatimArguments: true }]
    : ['x-terminal-emulator', ['-e', program]];
  return new Promise((resolve, reject) => execFile(cmd, args, { cwd: H, ...options }, (e) => (e ? reject(new Error('terminal')) : resolve())));
}
/** Run a program that prints one JSON object per line. */
export function runJsonLines({ program, args, env, cwd, input, signal, onLine }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('stopped'));
    const child = start(program, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let rest = '', err = '';
    const abort = () => stop(child);
    signal?.addEventListener('abort', abort, { once: true });
    const line = (l) => { let m; try { m = JSON.parse(l); } catch { return; } onLine(m, child); };
    child.stdout.setEncoding('utf8').on('data', (d) => { const parts = (rest + d).split('\n'); rest = parts.pop(); parts.forEach(line); });
    child.stderr.setEncoding('utf8').on('data', (d) => { err = (err + d).slice(-4000); });
    child.on('error', reject);
    child.on('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (rest.trim()) line(rest);
      if (signal?.aborted) reject(new Error('stopped')); else resolve({ code, err: err.trim() });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
