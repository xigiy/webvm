// Model provider abstraction.
// The harness loop only needs provider.next(messages, tools, signal) -> { type:'tool'|'final', ... }.
// This adapter speaks OpenAI-compatible Chat Completions with function calling.
// If your provider blocks browser CORS, route it through a proxy first.
//
// ---- Provider interface (unified) -------------------------------------------
// Every provider conforms to:
//   {
//     kind: 'byok' | 'fallback' | 'local',   // where the model comes from
//     listModels(signal) -> Promise<string[]>,
//     streamChat(messages, signal) -> action  // alias of next(); streaming aware
//   }
// `next(messages, tools, signal, onDelta)` remains the harness-facing method:
//   -> { type:'tool', tool, args, callId, thinking, usage }
//   -> { type:'final', content, thinking, usage }
// BYOK = bring-your-own-key (OpenAIProvider). Fallback = free Kilo gateway.
// Local = future on-device provider (kind reserved).

export const DEFAULT_SYSTEM = [
  'You are a capable coding agent running in a browser with a Linux sandbox and a persistent workspace.',
  'Use the provided tools to inspect and modify files, run commands, search the web when needed.',
  'Prefer doing work with tools instead of guessing. Keep final replies short; use markdown when helpful.'
].join(' ');

export class OpenAIProvider {
  constructor({ baseUrl, apiKey, model, system, reasoningEffort, stream = true, headers = {}, temperature, topP, maxTokens, maxTokensCap = 0, extraBody = null, kind = 'byok', timeoutMs = 0, retryOnError = true }) {
    this.kind = kind;
    this.timeoutMs = timeoutMs || 0;
    this.retryOnError = retryOnError !== false; // BYOK keeps retries; fallback disables
    this.baseUrl = normalize(baseUrl);
    this.apiKey = apiKey || '';
    this.model = model || 'gpt-4o-mini';
    this.system = system || DEFAULT_SYSTEM;
    this.reasoningEffort = reasoningEffort || '';
    this.stream = stream;
    this.headers = headers && typeof headers === 'object' ? headers : {};
    this.temperature = temperature;
    this.topP = topP;
    this.maxTokens = maxTokens;
    this.maxTokensCap = maxTokensCap || 0;
    this.extraBody = extraBody && typeof extraBody === 'object' ? extraBody : null;
  }

  _headers(extra = {}) {
    const h = { ...this.headers, ...extra };
    if (this.apiKey && !h.authorization && !h.Authorization) h.authorization = 'Bearer ' + this.apiKey;
    return h;
  }

  // Fetch with an optional per-request timeout. Returns the Response; callers
  // must still check .ok. CORS/network failures are tagged for UI messaging.
  async _fetch(url, init, signal) {
    let timer = null;
    let ctrl = signal;
    if (this.timeoutMs > 0 && typeof AbortController !== 'undefined') {
      ctrl = new AbortController();
      timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      if (signal) {
        if (signal.aborted) ctrl.abort();
        else signal.addEventListener('abort', () => ctrl.abort(), { once: true });
      }
    }
    try {
      return await fetch(url, { ...init, signal: ctrl ? ctrl.signal : undefined });
    } catch (e) {
      const netErr = new Error('无法连接模型服务：' + ((e && e.message) || String(e)));
      netErr.isNetwork = true;
      netErr.isCors = /Failed to fetch|NetworkError|load failed|cors/i.test(String(e && e.message));
      throw netErr;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // Unified streamChat alias required by the Provider interface.
  streamChat(messages, signal) {
    return this.next(messages, {}, signal);
  }

  async listModels(signal) {
    const r = await this._fetch(this.baseUrl + '/models', { headers: this._headers() }, signal);
    if (!r.ok) throw httpError(r.status, await r.text());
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

  async next(messages, tools, signal, onDelta = () => {}) {
    const { specs, names } = toolSpecsFor(tools || {});
    const body = {
      model: this.model,
      messages: [{ role: 'system', content: this.system }, ...this.toOpenAI(messages)],
      tool_choice: 'auto'
    };
    if (specs.length) body.tools = specs;
    if (this.reasoningEffort) body.reasoning_effort = this.reasoningEffort;
    if (this.temperature !== undefined && this.temperature !== null && this.temperature !== '') body.temperature = Number(this.temperature);
    if (this.topP !== undefined && this.topP !== null && this.topP !== '') body.top_p = Number(this.topP);
    if (this.maxTokens !== undefined && this.maxTokens !== null && this.maxTokens !== '') body.max_tokens = Number(this.maxTokens);
    // Some gateways cap output tokens (e.g. aitools 1024). Clamp after extraBody
    // so a preset can't exceed the hard limit.
    if (this.extraBody) Object.assign(body, this.extraBody);
    if (this.maxTokensCap > 0 && body.max_tokens !== undefined) {
      body.max_tokens = Math.min(Number(body.max_tokens) || this.maxTokensCap, this.maxTokensCap);
    }

    if (this.stream) {
      try {
        return await this._stream(body, names, signal, onDelta);
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        if (e && e.streamStarted) throw e;
        // Server may not support streaming (or stream_options). Fall back silently.
      }
    }
    return this._plain(body, names, signal);
  }

  async _plain(body, names, signal) {
    for (let attempt = 0; ; attempt++) {
      const r = await this._fetch(this.baseUrl + '/chat/completions', {
        method: 'POST',
        headers: this._headers({ 'content-type': 'application/json' }),
        body: JSON.stringify(body)
      }, signal);
      if (r.ok) return parseMessage(await r.json(), names);
      const text = await r.text();
      const err = httpError(r.status, text, r);
      if (this.retryOnError && attempt < 2 && (r.status === 429 || r.status >= 500)) {
        await new Promise(res => setTimeout(res, 1200 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }

  async _stream(body, names, signal, onDelta) {
    const r = await this._fetch(this.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: this._headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } })
    }, signal);
    if (!r.ok) throw httpError(r.status, await r.text(), r);
    if (!r.body) throw new Error('当前环境不支持流式响应');
    const ctype = r.headers.get('content-type') || '';
    if (!ctype.includes('text/event-stream')) {
      // Some gateways ignore stream:true and answer with plain JSON.
      return parseMessage(await r.json(), names);
    }

    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let content = '';
    let thinking = '';
    let usage = null;
    let started = false;
    const tcMap = new Map();

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          let line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          line = line.replace(/\r$/, '');
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          let j;
          try { j = JSON.parse(data); } catch (e) { continue; }
          if (j.usage) usage = j.usage;
          const d = j.choices && j.choices[0] && j.choices[0].delta;
          if (!d) continue;
          const reason = d.reasoning_content || (typeof d.reasoning === 'string' ? d.reasoning : '');
          if (reason) {
            thinking += reason;
            onDelta('thinking', reason);
          }
          if (d.content) {
            content += d.content;
            started = true;
            onDelta('text', d.content);
          }
          if (d.tool_calls) {
            for (const tc of d.tool_calls) {
              const idx = tc.index || 0;
              if (!tcMap.has(idx)) tcMap.set(idx, { id: '', name: '', args: '' });
              const t = tcMap.get(idx);
              if (tc.id) t.id = tc.id;
              if (tc.function) {
                if (tc.function.name) t.name += tc.function.name;
                if (tc.function.arguments) t.args += tc.function.arguments;
              }
            }
          }
        }
      }
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      const err = new Error((e && e.message) || String(e));
      err.streamStarted = started;
      throw err;
    }

    const calls = [...tcMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(x => x[1])
      .filter(t => t.name);
    if (calls.length) {
      const tc = calls[0];
      let args = {};
      try { args = JSON.parse(tc.args || '{}'); } catch (e) {}
      return {
        type: 'tool',
        tool: names[tc.name] || tc.name.replace(/_/g, '.'),
        args,
        callId: tc.id || ('call_' + Date.now()),
        thinking,
        usage
      };
    }
    return { type: 'final', content, thinking, usage };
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

function parseMessage(j, names) {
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

// Build an error carrying status / Retry-After so the UI can react (e.g. 429).
function httpError(status, text, response) {
  const err = new Error('模型接口 ' + status + ': ' + errorMessage(text));
  err.status = status;
  if (response && typeof response.headers !== 'undefined') {
    const ra = response.headers.get && response.headers.get('retry-after');
    if (ra) err.retryAfter = ra;
  }
  return err;
}
