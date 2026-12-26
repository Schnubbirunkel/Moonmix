// Any server with the OpenAI chat interface: Ollama, LM Studio, vLLM, llama.cpp, LiteLLM, OpenRouter, OpenAI ...
import http from 'node:http';
import https from 'node:https';
import { SYSTEM } from '../prompt.js';

const MAX_ROUNDS = 60;
export function request(url, { key, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url), data = body && JSON.stringify(body);
    // No time limit: a large local model can think for minutes before the first byte.
    const req = (u.protocol === 'https:' ? https : http).request(u, {
      method: data ? 'POST' : 'GET', signal,
      headers: { accept: 'application/json', ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}) },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c)).on('error', reject).on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch { /* reported below */ }
        if (res.statusCode >= 400 || !json || json.error) {
          const e = json?.error;
          return reject(new Error(`${u.host}: ${(typeof e === 'string' ? e : e?.message) ?? `HTTP ${res.statusCode} ${text.slice(0, 200)}`}`));
        }
        resolve(json);
      });
    });
    req.on('error', (e) => reject(signal?.aborted ? new Error('stopped') : new Error(`${u.host}: ${e.message}`)));
    req.end(data);
  });
}
export const base = (s) => {
  const u = String(s.openaiUrl ?? '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  if (!/^https?:\/\//.test(u)) throw new Error('openai_url');
  return /\/v\d+\w*(\/|$)/.test(u) ? u : `${u}/v1`;
};
export async function models(s) { return ((await request(`${base(s)}/models`, { key: s.openaiKey, signal: AbortSignal.timeout(10_000) })).data ?? []).map((m) => m.id).sort(); }

/** Some servers hand a tool call back as text when their chat template does not know tools. */
export function textCalls(text) {
  const found = [], add = (raw) => {
    try { for (const c of [JSON.parse(raw)].flat()) if (c?.name) found.push({ name: c.name, arguments: c.arguments ?? c.parameters ?? {} }); } catch { /* not a call */ }
  };
  for (const m of text.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g)) add(m[1]);
  const mistral = /\[TOOL_CALLS\]\s*(\[[\s\S]*\])/.exec(text);
  if (mistral) add(mistral[1]);
  const rest = text.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '').replace(/\[TOOL_CALLS\][\s\S]*/, '').trim();
  return { calls: found, rest };
}
const visible = (t) => String(t ?? '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '').trim();

/** Shorten old tool answers so long sessions fit a local model's context. */
export function trim(messages, limit) {
  const size = () => messages.reduce((n, m) => n + JSON.stringify(m).length, 0);
  for (let i = 0; i < messages.length - 6 && size() > limit; i++) {
    if (messages[i].role === 'tool' && messages[i].content.length > 300) messages[i] = { ...messages[i], content: `${messages[i].content.slice(0, 200)} … [shortened, call the tool again if needed]` };
  }
  // Still too long: drop the oldest whole exchanges, never half of a tool call.
  while (size() > limit) {
    const next = messages.findIndex((m, i) => i > 1 && m.role === 'user');
    if (next < 0) break;
    messages.splice(1, next - 1);
  }
}

/** After an answer broke off: what was said and done until then, in a form every server accepts. */
export function complete(messages) {
  const out = [...messages], blank = (m) => m.role === 'assistant' && !m.content && !m.tool_calls;
  while (out.length > 1 && (out.at(-1).role === 'user' || blank(out.at(-1)))) out.pop();
  // Every tool call needs an answer.
  const last = out.findLastIndex((m) => m.tool_calls), answered = out.slice(last + 1).map((m) => m.tool_call_id);
  if (last >= 0) out.push(...out[last].tool_calls.filter((c) => !answered.includes(c.id)).map((c) => ({ role: 'tool', tool_call_id: c.id, content: 'Error: stopped before it was done' })));
  return out;
}
/** Talks with the model until it has nothing more to do. If that fails, the error carries the `history` up to there. */
export async function run({ text, history = [], ...rest }) {
  const messages = [{ role: 'system', content: SYSTEM }, ...history.filter((m) => m.role !== 'system'), { role: 'user', content: text }];
  try { await talk(messages, rest); } catch (e) { throw Object.assign(e, { history: complete(messages) }); }
  return { history: messages };
}
async function talk(messages, { settings, toolbox, signal, onText }) {
  if (!settings.openaiModel) throw new Error('openai_model');
  const url = `${base(settings)}/chat/completions`;
  const tools = toolbox.list().map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
  const limit = Math.max(16, Number(settings.openaiContext) || 64) * 1000 * 3 - JSON.stringify(tools).length;
  let last, repeats = 0;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    trim(messages, limit);
    const reply = (await request(url, { key: settings.openaiKey, signal, body: { model: settings.openaiModel, messages, tools, tool_choice: 'auto', stream: false } })).choices?.[0]?.message;
    if (!reply) throw new Error('The server sent an empty answer');
    let calls = (reply.tool_calls ?? []).map((c, i) => ({ id: c.id || `call_${round}_${i}`, type: 'function', function: { name: c.function?.name, arguments: typeof c.function?.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function?.arguments ?? {}) } }));
    let said = visible(reply.content);
    if (!calls.length) {
      const t = textCalls(said);
      calls = t.calls.map((c, i) => ({ id: `text_${round}_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } }));
      said = t.rest;
    }
    // DeepSeek wants its reasoning back while it is calling tools.
    messages.push({ role: 'assistant', content: said, ...(calls.length ? { tool_calls: calls } : {}), ...(calls.length && reply.reasoning_content ? { reasoning_content: reply.reasoning_content } : {}) });
    if (said) onText(said, true);
    if (!calls.length) {
      if (!said) throw new Error('openai_empty');
      return;
    }
    for (const c of calls) {
      let content;
      const same = `${c.function.name} ${c.function.arguments}`;
      repeats = same === last ? repeats + 1 : 0;
      last = same;
      if (repeats >= 4) throw new Error('openai_loop');
      try {
        let args;
        try { args = JSON.parse(c.function.arguments || '{}'); } catch { throw new Error('The arguments are not valid JSON. Send them again.'); }
        content = JSON.stringify(await toolbox.call(c.function.name, args, { signal }));
      } catch (e) {
        if (signal?.aborted) throw new Error('stopped');
        content = `Error: ${e.message}`;
      }
      messages.push({ role: 'tool', tool_call_id: c.id, content });
    }
  }
  throw new Error('openai_rounds');
}
