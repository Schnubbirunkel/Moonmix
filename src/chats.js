// The conversation about each song, kept on disk, so that it goes on after the program was closed.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const KEEP = 200, EVENTS = 500;

export class Chats {
  constructor(dir) { this.dir = dir; }
  file(key) { return join(this.dir, `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`); }
  read(file) { try { const c = JSON.parse(readFileSync(file, 'utf8')); return c.key && Array.isArray(c.log) ? { memory: {}, ...c } : null; } catch { return null; } }
  /** Newest first. */
  files() {
    try { return readdirSync(this.dir).filter((f) => f.endsWith('.json')).map((f) => join(this.dir, f)).map((f) => [f, statSync(f).mtimeMs]).sort((a, b) => b[1] - a[1]).map(([f]) => f); } catch { return []; }
  }
  get(key) { const c = this.read(this.file(key)); return c?.key === key ? c : null; }
  /** The song worked on last in this DAW: shown until the DAW says which one is open. */
  latest(daw) { for (const f of this.files()) { const c = this.read(f); if (c?.key.startsWith(`${daw}:`)) return c; } return null; }
  save(key, { log, memory }) {
    if (!log.length) return rmSync(this.file(key), { force: true });
    mkdirSync(this.dir, { recursive: true });
    const file = this.file(key);
    // A step that was still running when the program ended never finished.
    writeFileSync(`${file}.tmp`, JSON.stringify({ key, log: log.filter((e) => e.state !== 'start').slice(-EVENTS), memory }), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
    for (const old of this.files().slice(KEEP)) rmSync(old, { force: true });
  }
}

/** What was said so far, for an AI that does not know it: the newest part of it, as far as `limit` characters go. */
export function transcript(log, limit = 24_000) {
  const lines = [];
  for (const e of log) {
    if (e.type === 'user') lines.push(`User: ${e.text}`);
    else if (e.type === 'text') lines.push(`You: ${e.text}`);
    else if (e.type === 'tool' && e.state === 'done' && e.writes) lines.push(`(You used ${e.name}${e.where ? `: ${e.where}` : ''})`);
  }
  let from = lines.length, size = 0;
  while (from > 0 && (size += lines[from - 1].length + 1) <= limit) from--;
  if (from === lines.length && lines.length) return lines.at(-1).slice(-limit);
  return lines.slice(from).join('\n');
}
