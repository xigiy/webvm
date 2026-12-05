// Model provider abstraction.
// The harness loop only needs provider.next(messages, tools, signal) -> { type:'tool'|'final', ... }.
// This adapter speaks OpenAI-compatible Chat Completions with function calling.
// If your provider blocks browser CORS, route it through a proxy first.

const DEFAULT_SYSTEM = [
  'You are a capable coding agent running in a browser with a Linux sandbox and a persistent workspace.',
  'Use the provided tools to inspect and modify files, run commands, search the web when needed.',
  'Prefer doing work with tools instead of guessing. Keep final replies short; use markdown when helpful.'
].join(' ');

export class OpenAIProvider {
  constructor({ baseUrl, apiKey, model, system, reasoningEffort }) {
    this.baseUrl = normalize(baseUrl);
    this.apiKey = apiKey || '';
    this.model = model || 'gpt-4o-mini';
    this.system = system || DEFAULT_SYSTEM;
    this.reasoningEffort = reasoningEffort || '';
  }

  async listModels() {
    const r = await fetch(this.baseUrl + '/models', { headers: { authorization: 'Bearer ' + this.apiKey } });
    if (!r.ok) throw new Error('模型接口 ' + r.status + ': ' + errorMessage(await r.text()));
    const j = await r.json();
    return (j.data || []).map(x => x.id);
  }

  toOpenAI(messages) {
    return messages.map(m => {
      if (m.role === 'assistant' && m.toolCall) {
        return {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: m.toolCall.id,
            type: 'function',
            function: { name: toApiName(m.toolCall.name), arguments: JSON.stringify(m.toolCall.args || {}) }
          }]
        };
      }
      if (m.role === 'tool') {
        return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content };
      }
      return { role: m.role, content: m.content };
    });
  }

  async next(messages, tools, signal) {
    const { specs, names } = toolSpecsFor(tools || {});
    const body = {
      model: this.model,
      messages: [{ role: 'system', content: this.system }, ...this.toOpenAI(messages)],
      tool_choice: 'auto'
    };
    if (specs.length) body.tools = specs;
    if (this.reasoningEffort) body.reasoning_effort = this.reasoningEffort;
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(this.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.apiKey },
        body: JSON.stringify(body),
        signal
      });
      if (r.ok) {
        const j = await r.json();
        const msg = j.choices && j.choices[0] && j.choices[0].message;
        if (!msg) throw new Error('model returned no message');
        if (msg.tool_calls && msg.tool_calls.length) {
          const tc = msg.tool_calls[0];
          let args = {};
          try { args = JSON.parse(tc.function.arguments || '{}'); } catch (e) {}
          return {
            type: 'tool',
            tool: names[tc.function.name] || tc.function.name.replace(/_/g, '.'),
            args,
            callId: tc.id,
            thinking: thinkingOf(msg),
            usage: j.usage
          };
        }
        return { type: 'final', content: msg.content || '', thinking: thinkingOf(msg), usage: j.usage };
      }
      const text = await r.text();
      if (attempt < 2 && (r.status === 429 || r.status >= 500)) {
        await new Promise(res => setTimeout(res, 1200 * (attempt + 1)));
        continue;
      }
      throw new Error('模型接口 ' + r.status + ': ' + errorMessage(text));
    }
  }
}

export function toApiName(name) {
  return String(name).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

export function toolSpecsFor(tools) {
  const names = {};
  const specs = [];
  for (const [name, def] of Object.entries(tools)) {
    const api = toApiName(name);
    if (names[api]) continue;
    names[api] = name;
    specs.push({
      type: 'function',
      function: {
        name: api,
        description: def && def.description ? String(def.description).slice(0, 1024) : name,
        parameters: (def && def.parameters) || { type: 'object', properties: {} }
      }
    });
  }
  return { specs, names };
}

function normalize(base) {
  const b = (base || '').replace(/\/+$/, '');
  if (!b) return '';
  return /\/v\d+$/.test(b) ? b : b + '/v1';
}

function thinkingOf(msg) {
  const t = msg && (msg.reasoning_content || msg.reasoning);
  if (!t) return '';
  return typeof t === 'string' ? t : JSON.stringify(t);
}

function errorMessage(t) {
  let m = t;
  try {
    const j = JSON.parse(t);
    m = (j.error && (j.error.message || j.error.code)) || j.message || t;
  } catch (e) {}
  return String(m).slice(0, 300);
}
