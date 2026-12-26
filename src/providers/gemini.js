// Gemini through Google's Antigravity CLI (agy). It replaced the Gemini CLI for Google AI plans in June 2026.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { SYSTEM } from '../prompt.js';
import { findProgram, runJsonLines, stop } from './cli.js';

const RULE = 'mcp(moonmix/*)';
export const paths = (home = homedir()) => ({ mcp: join(home, '.gemini/config/mcp_config.json'), settings: join(home, '.gemini/antigravity-cli/settings.json') });
export const find = (s) => findProgram('agy', s.agyPath);

function edit(file, change) {
  let data = {};
  if (existsSync(file)) {
    const text = readFileSync(file, 'utf8');
    if (text.trim()) try { data = JSON.parse(text); } catch { throw new Error(`Cannot read ${file}. It was left unchanged.`); }
  }
  const before = JSON.stringify(data);
  change(data);
  if (JSON.stringify(data) === before) return;
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file) && !existsSync(`${file}.before-moonmix`)) copyFileSync(file, `${file}.before-moonmix`);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}
/** Enter Moonmix in agy's own settings, or take it out again. */
export function setup(mcpUrl, on = true, p = paths()) {
  edit(p.mcp, (d) => { d.mcpServers ??= {}; if (on) d.mcpServers.moonmix = { serverUrl: mcpUrl }; else delete d.mcpServers.moonmix; });
  edit(p.settings, (d) => {
    const allow = (d.permissions?.allow ?? []).filter((r) => r !== RULE);
    if (on) allow.push(RULE);
    if (on || d.permissions?.allow) d.permissions = { ...d.permissions, allow };
  });
}
export function isSetUp(mcpUrl, p = paths()) {
  try { return JSON.parse(readFileSync(p.mcp, 'utf8')).mcpServers.moonmix.serverUrl === mcpUrl && JSON.parse(readFileSync(p.settings, 'utf8')).permissions.allow.includes(RULE); } catch { return false; }
}

export async function run({ text, retold = text, settings, dir, mcpUrl, resume, signal, onText }) {
  const program = find(settings);
  if (!program) throw new Error('agy_missing');
  if (!isSetUp(mcpUrl)) throw new Error('agy_setup');
  const env = { ...process.env };
  // With one of these agy bills the API instead of using the plan.
  for (const k of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_CLOUD_PROJECT']) delete env[k];
  const content = resume ? text : `${SYSTEM}\n\nUse only the moonmix MCP tools. Do not read or write files and do not run commands.\n\nThe user's message:\n${text}`;
  const args = ['-p=', '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands', ...(settings.agyModel ? ['--model', settings.agyModel] : []), ...(resume ? ['--conversation', resume] : [])];
  let id = resume, result, step, shown = false;
  const { code, err } = await runJsonLines({
    program, args, env, cwd: dir, input: `${JSON.stringify({ event: 'user', message: { content } })}\n`, signal,
    onLine: (m, child) => {
      id = m.conversation_id ?? m.result?.conversation_id ?? id;
      const u = m.step_update;
      if (u?.text_delta && !u.tool_name && !u.subagent_info) { onText(u.text_delta, step !== u.step_index); step = u.step_index; shown = true; }
      if (m.event === 'result') { result = m.result; setTimeout(() => stop(child), 5000).unref(); } // agy sometimes does not exit by itself.
    },
  });
  if (!result || (result.status && !/success/i.test(result.status)) || result.error) {
    const why = String(result?.error?.message ?? result?.error ?? (err || `agy ended with code ${code}`));
    if (resume && !shown && /conversation/i.test(why) && /not found|no such|unknown|does not exist/i.test(why)) return run({ text: retold, settings, dir, mcpUrl, signal, onText });
    throw new Error(/sign.?in|log.?in|unauthenticated/i.test(why) ? 'agy_login' : why);
  }
  if (!shown && result.response) onText(result.response, true);
  return { resume: id };
}
