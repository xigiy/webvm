// Fallback Provider — rotating free model gateways, no user API key required.
// Conforms to the unified Provider interface:
//   kind = 'fallback', listModels(signal), streamChat(messages, signal)
// The harness uses .next(messages, tools, signal, onDelta) for tool loops.
//
// Gateways are tried in order. When one returns HTTP 429 (rate limited) it is
// put into cooldown and the NEXT gateway is used immediately. Only when ALL
// gateways are cooling down do we raise a RateLimitError. This gives the user
// a much larger combined quota than any single free endpoint.
//
// Verified 2026-12-06 (all send Access-Control-Allow-Origin: *, browser-usable):
//   1. OVHcloud AI Endpoints  — keyless, ~2 req/min/IP/model, supports tools
//   2. Pollinations          — keyless, supports tools
//   3. aitools               — shared demo key (no login, no billing),
//                              ~1 req/60s, NO tool calling, max_tokens <= 1024

import { OpenAIProvider } from './provider.js?v=19';

const TIMEOUT_MS = 30000;
const DEFAULT_COOLDOWN_MS = 60 * 1000;

// Shared demonstration key for aitools.cfd. It is public, does not require
// login and is not billed. Provided by the user for the fallback pool.
const AITOOLS_KEY = 'sk-702e5cd905fe488e93f6bd542d4ea038';

// ---- Global sliding-window rate limiter: 150 requests / hour --------------
class SlidingWindow {
  constructor(limit, windowMs) { this.limit = limit; this.windowMs = windowMs; this.hits = []; }
  _prune(now) { this.hits = this.hits.filter(t => now - t < this.windowMs); }
  check() { this._prune(Date.now()); return this.hits.length < this.limit; }
  take() { this._prune(Date.now()); if (this.hits.length >= this.limit) return false; this.hits.push(Date.now()); return true; }
  remaining() { this._prune(Date.now()); return Math.max(0, this.limit - this.hits.length); }
  resetAfterMs() { this._prune(Date.now()); if (!this.hits.length) return 0; return Math.max(0, this.windowMs - (Date.now() - this.hits[0])); }
}
export const fallbackLimiter = new SlidingWindow(150, 60 * 60 * 1000);

export class RateLimitError extends Error {
  constructor(message, retryAfter) { super(message); this.name = 'RateLimitError'; this.retryAfter = retryAfter; }
}

function pickModel(ids, kind) {
  if (!Array.isArray(ids) || !ids.length) return null;
  const autoFree = ids.find(id => /auto[\/@-]?free/i.test(id));
  if (autoFree) return autoFree;
  const freeTail = ids.find(id => /:free$/i.test(id));
  if (freeTail) return freeTail;
  if (kind === 'aitools') {
    return ids.find(id => /glm-4-flash/i.test(id)) || ids.find(id => /gpt-oss|gemma/i.test(id)) || ids[0];
  }
  const nonChat = /diffusion|tts|whisper|embedding|bge-|guard|translate|summarise|vl-|omni|clef|stable/i;
  const chat = ids.filter(id => !nonChat.test(id));
  return chat.find(id => /deepseek/i.test(id)) || chat.find(id => /gpt-oss/i.test(id)) ||
    chat.find(id => /qwen|llama|mistral|nemotron|gemma/i.test(id)) || chat[0] || ids[0];
}

// Gateway definitions. Order matters: first available wins.
const GATEWAY_DEFS = [
  {
    id: 'ovh',
    label: 'OVHcloud',
    base: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
    key: '',
    defaultModel: 'DeepSeek-V4.1-Flash-1017',
    supportsTools: true,
    maxTokensCap: 0
  },
  {
    id: 'pollinations',
    label: 'Pollinations',
    base: 'https://text.pollinations.ai/openai',
    key: '',
    defaultModel: 'openai-fast',
    supportsTools: true,
    skipDiscovery: true, // /models returns non-JSON; model is fixed
    maxTokensCap: 0
  },
  {
    id: 'aitools',
    label: 'AI Tools',
    base: 'https://platform.aitools.cfd/api/v1',
    key: AITOOLS_KEY,
    defaultModel: 'zhipu/glm-4-flash',
    supportsTools: false, // gateway ignores tool calls -> use text-only
    skipDiscovery: true, // /models 403 from browser; use fixed model
    maxTokens: 1024,   // aitools hard limit; send this explicitly
    maxTokensCap: 1024 // and clamp anything higher
  }
];

export class FallbackProvider extends OpenAIProvider {
  constructor({ system = '', stream = true } = {}) {
    const first = GATEWAY_DEFS[0];
    super({
      baseUrl: first.base,
      apiKey: first.key,
      model: first.defaultModel,
      system,
      stream,
      kind: 'fallback',
      timeoutMs: TIMEOUT_MS
    });
    this.retryOnError = false;
    this.systemText = system || '';
    this.streamMode = stream;
    this.gateways = GATEWAY_DEFS.map(d => ({ ...d, cooldownUntil: 0, err: null, model: d.defaultModel, ready: null }));
    this.activeIndex = -1; // -1 = no gateway used yet; start from the first
    this.ready = null;
    this.modelId = null;
    this.lastGateway = null;
  }

  async init() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      // Discover models only where the endpoint is reliable (OVH). Pollinations
      // and aitools have fixed/default models and their /models is flaky, so we
      // skip discovery for them to keep startup clean and fast.
      await Promise.all(this.gateways.map(async g => {
        if (g.skipDiscovery) { g.err = null; return; }
        try {
          const p = this._providerFor(g);
          const ids = await p.listModels();
          const chosen = pickModel(ids, g.id);
          if (chosen) { g.model = chosen; g.err = null; }
          else g.err = new Error('模型列表为空');
        } catch (e) {
          g.err = e;
          console.warn('[Ha fallback] ' + g.label + ' 模型发现失败，使用默认模型：', e && e.message);
        }
      }));
      this.model = this.gateways[0].model;
      this.modelId = this.model;
      return this.model;
    })();
    return this.ready;
  }

  _providerFor(g) {
    return new OpenAIProvider({
      baseUrl: g.base,
      apiKey: g.key,
      model: g.model,
      system: this.systemText,
      stream: this.streamMode,
      kind: 'fallback',
      timeoutMs: TIMEOUT_MS,
      maxTokens: g.maxTokens,
      maxTokensCap: g.maxTokensCap,
      retryOnError: false
    });
  }

  _cooldown(g, ms) {
    g.cooldownUntil = Date.now() + Math.max(1000, ms || DEFAULT_COOLDOWN_MS);
  }

  _available() {
    const now = Date.now();
    return this.gateways.map((g, i) => ({ g, i })).filter(x => x.g.cooldownUntil <= now);
  }

  canRequest() { return fallbackLimiter.check(); }
  limitState() { return { remaining: fallbackLimiter.remaining(), resetAfterMs: fallbackLimiter.resetAfterMs() }; }

  // Public info for UI/debugging.
  status() {
    const now = Date.now();
    return this.gateways.map(g => ({
      id: g.id, label: g.label, model: g.model,
      cooling: Math.max(0, g.cooldownUntil - now),
      err: g.err ? String(g.err.message || g.err) : null
    }));
  }

  async next(messages, tools, signal, onDelta) {
    if (!this.ready) await this.init();
    if (!this.canRequest()) {
      const wait = Math.ceil(this.limitState().resetAfterMs / 1000);
      throw new RateLimitError('本地限流已达上限（150 次/小时），请稍后再试或配置自己的 API key。', wait);
    }
    fallbackLimiter.take();

    const availableAll = this._available();
    // Rotate starting after the last used gateway so load is spread. On the
    // very first call (activeIndex=-1) start at the first gateway.
    let start = 0;
    if (this.activeIndex >= 0 && availableAll.length) {
      const after = availableAll.findIndex(x => x.i > this.activeIndex);
      start = after >= 0 ? after : 0;
    }
    const available = availableAll.slice(start).concat(availableAll.slice(0, start));
    if (!available.length) {
      const soonest = Math.min(...this.gateways.map(g => g.cooldownUntil)) - Date.now();
      const wait = Math.max(1, Math.ceil(soonest / 1000));
      throw new RateLimitError('所有免费网关均已触发限流，请稍后再试（约 ' + wait + ' 秒）或配置自己的 API key。', wait);
    }

    // Try each non-cooling gateway in order; on 429, cooldown that gateway and
    // immediately move to the next. Never retry the same gateway in one call.
    let lastError = null;
    for (const { g, i } of available) {
      this.activeIndex = i;
      this.lastGateway = g.id;
      this.model = g.model;
      this.modelId = g.model;
      const useTools = g.supportsTools ? tools : {};
      const p = this._providerFor(g);
      try {
        const action = await p.next(messages, useTools, signal, onDelta);
        g.err = null;
        return action;
      } catch (e) {
        lastError = e;
        if (e && e.status === 429) {
          const ra = Number(e.retryAfter);
          this._cooldown(g, Number.isFinite(ra) ? ra * 1000 : DEFAULT_COOLDOWN_MS);
          console.warn('[Ha fallback] ' + g.label + ' 限流，冷却后切换下一网关：', e.message);
          continue;
        }
        if (e && e.isCors) {
          this._cooldown(g, DEFAULT_COOLDOWN_MS);
          console.warn('[Ha fallback] ' + g.label + ' CORS/网络失败，切换下一网关：', e.message);
          continue;
        }
        if (e && e.name === 'AbortError') throw e;
        // Other errors (network, 5xx, bad response) also try the next gateway.
        this._cooldown(g, DEFAULT_COOLDOWN_MS);
        console.warn('[Ha fallback] ' + g.label + ' 出错，切换下一网关：', e && e.message);
      }
    }

    const wait = Math.max(1, Math.ceil(Math.min(...this.gateways.map(g => g.cooldownUntil)) / 1000 - Date.now() / 1000));
    throw new RateLimitError('所有免费网关均不可用（' + (lastError ? String(lastError.message).slice(0, 100) : '未知错误') + '）。请稍后再试或配置 API key。', wait);
  }
}
