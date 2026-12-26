import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULTS = {
  language: '', daw: 'luna', provider: 'claude', mode: 'edit', allowInstruments: true, reaperDir: '',
  claudeModel: '', claudePath: '', agyModel: '', agyPath: '', openaiUrl: '', openaiKey: '', openaiModel: '', openaiContext: 64,
};
const dataDir = () => process.env.MOONMIX_DATA ?? (process.platform === 'darwin' ? join(homedir(), 'Library/Application Support/Moonmix')
  : process.platform === 'win32' ? join(process.env.APPDATA ?? homedir(), 'Moonmix') : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'moonmix'));

export class Store {
  constructor(dir = dataDir()) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.settings = { ...DEFAULTS, ...this.read('settings.json', {}) };
    this.references = this.read('references.json', []);
    // The address stays the same between starts, because agy keeps it in its settings.
    if (!this.settings.token) this.save({ token: randomBytes(24).toString('hex') });
  }
  read(name, fallback) { try { const f = join(this.dir, name); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : fallback; } catch { return fallback; } }
  write(name, data) { const f = join(this.dir, name); writeFileSync(`${f}.tmp`, JSON.stringify(data, null, 2), { mode: 0o600 }); renameSync(`${f}.tmp`, f); }
  save(changes) { Object.assign(this.settings, changes); this.write('settings.json', this.settings); }
  setReferences(list) { this.references = list; this.write('references.json', list); }
}
