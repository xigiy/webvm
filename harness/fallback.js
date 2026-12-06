// Fallback Provider — free model gateway (Kilo), no API key required.
// Conforms to the unified Provider interface:
//   kind = 'fallback', listModels(signal), streamChat(messages, signal)
// The harness uses .next() (inherited from OpenAIProvider) for tool loops.

import { OpenAIProvider } from './provider.js?v=19';

export const KILO_BASE = 'https://api.kilo.ai/api/gateway';
const DEFAULT_FALLBACK_ID = 'openai/gpt-4o-mini'; // documented default when list is empty
const TIMEOUT_MS = 30000;

// ---- Local sliding-window rate limiter: 150 requests / hour ----------------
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

export class FallbackProvider extends OpenAIProvider {
  constructor({ system = '', stream = true } = {}) {
    super({
      baseUrl: KILO_BASE,
      apiKey: '', // no key; gateway provides free tier
      model: DEFAULT_FALLBACK_ID,
      system,
      stream,
      kind: 'fallback',
      timeoutMs: TIMEOUT_MS
    });
    // Hard constraints of fallback mode differ from BYOK.
    this.retryOnError = false;      // no automatic retry on any error
    this.ready = null;              // Promise resolving once model is chosen
    this.modelId = null;
  }

  // Startup: GET {BASE}/models and choose a free model. Never blocks the app —
  // failures leave the built-in default in place and are reported to callers.
  async init() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      let ids = [];
      try {
        ids = await this.listModels();
      } catch (e) {
        this.initError = e;
        console.warn('[Ha fallback] /models 获取失败，使用内置默认模型：', e && e.message);
        return this.model;
      }
      if (!Array.isArray(ids) || !ids.length) {
        this.initError = new Error('模型列表为空');
        console.warn('[Ha fallback] 模型列表为空，使用内置默认模型', DEFAULT_FALLBACK_ID);
        return this.model;
      }
      const autoFree = ids.find(id => /auto[\/@-]?free/i.test(id));
      const freeTail = ids.find(id => /:free$/i.test(id));
      const chosen = autoFree || freeTail || ids[0];
      if (!autoFree && !freeTail) {
        console.warn('[Ha fallback] 未找到 auto/free 或 :free 模型，使用第一个：', chosen);
      }
      this.model = chosen;
      this.modelId = chosen;
      return chosen;
    })();
    return this.ready;
  }

  async listModels(signal) {
    // Use parent with timeout; Kilo exposes OpenAI-compatible /models.
    return super.listModels(signal);
  }

  // Rate limit check before issuing any request. Does not consume a slot.
  canRequest() { return fallbackLimiter.check(); }
  limitState() { return { remaining: fallbackLimiter.remaining(), resetAfterMs: fallbackLimiter.resetAfterMs() }; }

  async next(messages, tools, signal, onDelta) {
    if (!this.ready) await this.init();
    if (!this.canRequest()) {
      throw new RateLimitError('本地限流已达上限（150 次/小时），请稍后再试或配置自己的 API key。', Math.ceil(this.limitState().resetAfterMs / 1000));
    }
    fallbackLimiter.take();
    try {
      return await super.next(messages, tools, signal, onDelta);
    } catch (e) {
      // Normalize 429 / CORS for the UI.
      if (e && e.status === 429) {
        throw new RateLimitError('免费模型触发限流（HTTP 429）。' + (e.retryAfter ? ' 建议 ' + e.retryAfter + ' 秒后重试。' : ''), e.retryAfter);
      }
      if (e && e.isCors) {
        const ce = new Error('当前环境无法直连免费模型（CORS），请配置 API key。');
        ce.isCors = true;
        throw ce;
      }
      throw e;
    }
  }
}
