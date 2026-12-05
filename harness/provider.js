// Model provider abstraction.
// The harness loop only needs provider.next(messages) -> { type:'tool'|'final', ... }.
// This adapter speaks OpenAI-compatible Chat Completions with function calling.
// If your provider blocks browser CORS, route it through a proxy first.

const TOOL_SPECS = [
  {
    type: 'function',
    function: {
      name: 'fs_write',
      description: 'Write a text file into the browser workspace (OPFS).',
      parameters: { type: 'object', properties: { name: { type: 'string' }, text: { type: 'string' } }, required: ['name', 'text'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'fs_read',
      description: 'Read a text file from the browser workspace.',
      parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'fs_list',
      description: 'List files in the browser workspace.',
      parameters: { type: 'object', properties: {} }
    }
  },
  {
    type: 'function',
    function: {
      name: 'sandbox_hydrate',
      description: 'Copy a workspace file into the Linux sandbox under /data (boots the sandbox if needed).',
      parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'sandbox_exec',
      description: 'Run a shell command inside the Linux sandbox and return its exit code.',
      parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] }
    }
  }
];

export class OpenAIProvider {
  constructor({ baseUrl, apiKey, model, system, reasoningEffort }) {
    this.baseUrl = normalize(baseUrl);
    this.apiKey = apiKey || '';
    this.model = model || 'gpt-4o-mini';
    this.system = system || 'You are a coding agent. Inspect and modify the workspace with the provided tools. Keep replies short and use markdown when helpful.';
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
            function: { name: m.toolCall.name.replace('.', '_'), arguments: JSON.stringify(m.toolCall.args || {}) }
          }]
        };
      }
      if (m.role === 'tool') {
        return { role: 'tool', tool_call_id: m.tool_call_id, content: m.content };
      }
      return { role: m.role, content: m.content };
    });
  }

  async next(messages) {
    const body = {
      model: this.model,
      messages: [{ role: 'system', content: this.system }, ...this.toOpenAI(messages)],
      tools: TOOL_SPECS,
      tool_choice: 'auto'
    };
    if (this.reasoningEffort) body.reasoning_effort = this.reasoningEffort;
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(this.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.apiKey },
        body: JSON.stringify(body)
      });
      if (r.ok) {
        const j = await r.json();
        const msg = j.choices && j.choices[0] && j.choices[0].message;
        if (!msg) throw new Error('model returned no message');
        if (msg.tool_calls && msg.tool_calls.length) {
          const tc = msg.tool_calls[0];
          let args = {};
          try { args = JSON.parse(tc.function.arguments || '{}'); } catch (e) {}
          return { type: 'tool', tool: tc.function.name.replace('_', '.'), args, callId: tc.id, thinking: thinkingOf(msg) };
        }
        return { type: 'final', content: msg.content || '', thinking: thinkingOf(msg) };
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
