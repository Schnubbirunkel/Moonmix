// Claude Code on the user's own login. No API key is involved.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SYSTEM } from '../prompt.js';
import { findProgram, runJsonLines } from './cli.js';

export const find = (s) => findProgram('claude', s.claudePath);

export async function run({ text, retold = text, settings, dir, mcpUrl, resume, signal, onText }) {
  const program = find(settings);
  if (!program) throw new Error('claude_missing');
  const mcp = join(dir, 'claude-mcp.json'), system = join(dir, 'system.txt');
  writeFileSync(mcp, JSON.stringify({ mcpServers: { moonmix: { type: 'http', url: mcpUrl } } }), { mode: 0o600 });
  writeFileSync(system, SYSTEM);
  const env = { ...process.env, MCP_TOOL_TIMEOUT: '3600000', MAX_MCP_OUTPUT_TOKENS: '60000' };
  delete env.ANTHROPIC_API_KEY; // Otherwise it would bill the key instead of using the subscription.
  delete env.ANTHROPIC_AUTH_TOKEN;
  // Only our tools: no files, no shell, no other MCP servers, no hooks or CLAUDE.md of the user.
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--mcp-config', mcp, '--strict-mcp-config',
    '--allowedTools', 'mcp__moonmix', '--tools', '', '--setting-sources', 'project', '--system-prompt-file', system, ...(settings.claudeModel ? ['--model', settings.claudeModel] : []), ...(resume ? ['--resume', resume] : [])];
  let session = resume, result;
  const { code, err } = await runJsonLines({
    program, args, env, cwd: dir, input: text, signal,
    onLine: (m) => {
      if (m.session_id) session = m.session_id;
      if (m.type === 'stream_event' && !m.parent_tool_use_id) {
        if (m.event?.delta?.type === 'text_delta') onText(m.event.delta.text);
        if (m.event?.type === 'content_block_start' && m.event.content_block?.type === 'text') onText('', true);
      }
      if (m.type === 'result') result = m;
    },
  });
  if (!result || result.is_error || result.subtype !== 'success') {
    const why = result?.result || result?.errors?.join('; ') || err || `Claude Code ended with code ${code}`;
    if (resume && /no conversation found/i.test(why)) return run({ text: retold, settings, dir, mcpUrl, signal, onText });
    throw new Error(/not logged in|\/login|authentication/i.test(why) ? 'claude_login' : why);
  }
  return { resume: session };
}
