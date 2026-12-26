// Finds new versions on GitHub, downloads them and hands them to the system.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

const RELEASES = 'https://github.com/Schnubbirunkel/Moonmix/releases/';
const FEED = 'https://api.github.com/repos/Schnubbirunkel/Moonmix/releases/latest';
const FILES = { darwin: /-Mac\.dmg$/, win32: /-Windows\.exe$/ };
const run = promisify(execFile);

/** Is version a newer than version b? Only plain x.y.z counts. */
export function newer(a, b) {
  const [x, y] = [a, b].map((v) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number));
  if (!x || !y) return false;
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}
async function sha256(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

/**
 * `install(file, version)` replaces the program and `quit()` ends it; both come from the desktop app.
 * `feed` is only for tests, which bring their own server.
 */
export class Updater {
  constructor({ version, dir, install, quit, busy = () => false, send = () => {}, platform = process.platform, feed }) {
    Object.assign(this, { version, dir, install, quit, busy, send, platform, feed: feed || FEED, from: feed ? '' : `${RELEASES}download/` });
    this.state = { status: 'idle' };
  }
  view() { return { version: this.version, page: `${RELEASES}latest`, ...this.state }; }
  set(changes) { Object.assign(this.state, changes); this.send({ type: 'update', update: this.view() }); }
  start() {
    try { rmSync(this.dir, { recursive: true, force: true }); } catch { /* The installer may still be using its file. */ }
    const look = () => this.check().catch(() => {}); // Being offline is not worth a message.
    void look();
    this.timer = setInterval(look, 6 * 3600_000);
    this.timer.unref();
  }

  async check() {
    if (this.working) return;
    let r;
    try {
      const answer = await fetch(this.feed, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'Moonmix' }, signal: AbortSignal.timeout(20_000) });
      if (!answer.ok) throw new Error(String(answer.status));
      r = await answer.json();
    } catch { throw new Error('update_offline'); }
    if (this.working) return;
    const file = r.assets?.find((a) => FILES[this.platform]?.test(a.name));
    // Without a checksum from GitHub there is no way to tell whether the file arrived intact.
    const good = file && /^sha256:[0-9a-f]{64}$/.test(file.digest) && file.browser_download_url.startsWith(this.from);
    if (!good || !newer(r.tag_name, this.version)) { this.file = undefined; return this.set({ status: 'current', latest: undefined, notes: undefined }); }
    this.file = { url: file.browser_download_url, size: file.size, hash: file.digest.slice(7), version: r.tag_name.replace(/^v/, '') };
    this.set({ status: 'available', latest: this.file.version, notes: String(r.body ?? ''), error: undefined });
  }

  /** Runs in the background; the window follows it through `send`. */
  async update() {
    if (this.working) return;
    if (!this.file) throw new Error('update_offline');
    if (this.busy()) throw new Error('busy');
    this.working = true;
    try {
      const file = await this.download(this.file);
      if (this.busy()) throw new Error('busy');
      this.set({ status: 'installing' });
      await this.install(file, this.file.version);
      this.quit();
    } catch (e) {
      this.working = false;
      this.set({ status: 'available', error: e.message });
    }
  }
  async download({ url, size, hash, version }) {
    const target = join(this.dir, `Moonmix-${version}${this.platform === 'win32' ? '.exe' : '.dmg'}`), part = `${target}.part`;
    if (existsSync(target) && await sha256(target) === hash) return target;
    mkdirSync(this.dir, { recursive: true });
    this.set({ status: 'downloading', progress: 0, error: undefined });
    let done = 0, shown = 0;
    const count = new Transform({ transform: (chunk, _, next) => {
      done += chunk.length;
      const progress = Math.min(100, Math.floor((done / size) * 100));
      if (progress > shown) this.set({ progress: shown = progress });
      next(null, chunk);
    } });
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'Moonmix' } });
      if (!r.ok) throw new Error(String(r.status));
      await pipeline(Readable.fromWeb(r.body), count, createWriteStream(part));
    } catch (e) { rmSync(part, { force: true }); throw new Error(e.code === 'ENOSPC' ? 'update_space' : 'update_download'); }
    if (await sha256(part) !== hash) { rmSync(part, { force: true }); throw new Error('update_download'); }
    renameSync(part, target);
    return target;
  }
}

/** Windows: our own installer replaces the program silently and starts it again. */
export async function installWindows(file) {
  const child = spawn(file, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore' });
  await new Promise((ok, no) => child.once('spawn', ok).once('error', () => no(new Error('update_install'))));
  child.unref();
}

/**
 * macOS: put the new Moonmix.app where the old one is. The system's own updater refuses apps
 * that are not registered with Apple, so the exchange happens here.
 */
export async function installMac(file, version, program = process.execPath, pid = process.pid) {
  const old = resolve(dirname(program), '../..');
  if (!old.endsWith('.app') || old.startsWith('/Volumes/') || old.includes('/AppTranslocation/')) throw new Error('update_place');
  let work, mount;
  try {
    // Beside the old app, so that the exchange is a mere rename.
    work = mkdtempSync(join(dirname(old), '.moonmix-update-'));
    mount = join(work, 'image');
    const fresh = join(work, 'Moonmix.app'), before = join(work, 'old.app');
    mkdirSync(mount);
    await run('/usr/bin/hdiutil', ['attach', file, '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount]);
    try { await run('/usr/bin/ditto', [join(mount, 'Moonmix.app'), fresh]); } finally { await run('/usr/bin/hdiutil', ['detach', mount, '-force']); }
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', fresh]);
    const { stdout } = await run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', join(fresh, 'Contents/Info.plist')]);
    if (stdout.trim() !== version) throw new Error('wrong version');
    renameSync(old, before);
    try { renameSync(fresh, old); } catch (e) { renameSync(before, old); throw e; }
  } catch (e) {
    console.error(e.message);
    if (work) rmSync(work, { recursive: true, force: true });
    throw new Error('update_manual');
  }
  // Waits until this process has ended, then clears the old version away and starts the new one.
  spawn('/bin/sh', ['-c', 'while kill -0 "$0" 2>/dev/null; do sleep 0.2; done; rm -rf "$2"; exec /usr/bin/open "$1"', String(pid), old, work], { detached: true, stdio: 'ignore' }).unref();
}
