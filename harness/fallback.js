// Fallback Provider — free, keyless model gateway, no API key required.
// Conforms to the unified Provider interface:
//   kind = 'fallback', listModels(signal), streamChat(messages, signal)
// The harness uses .next() (inherited from OpenAIProvider) for tool loops.
//
// Gateway choice: OVHcloud's free OpenAI-compatible endpoints are used because
// they send permissive CORS headers (Access-Control-Allow-Origin: *), which is
// required for a pure front-end app. The originally specified Kilo endpoint
// (api.kilo.ai/api/gateway) does NOT send CORS headers, so a browser cannot call
// it directly — requests fail with "Failed to fetch". OVH is keyless and free
// at a low rate limit, matching the fallback mode's purpose.

import { OpenAIProvider } from './provider.js?v=19';

export const FALLBACK_BASE = 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1';
// Built-in default when /models is unavailable. DeepSeek Flash is a general,
// capable model on the free tier and does not require special parameters.
const DEFAULT_FALLBACK_ID = 'DeepSeek-V4.1-Flash-1017';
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

function pickFreeModel(ids) {
  if (!Array.isArray(ids) || !ids.length) return null;
  // Prefer models explicitly marked free (Kilo-style ids) when present.
  const autoFree = ids.find(id => /auto[\/@-]?free/i.test(id));
  if (autoFree) return autoFree;
  const freeTail = ids.find(id => /:free$/i.test(id));
  if (freeTail) return freeTail;
  // On gateways like OVH, ids aren't marked "free". Exclude non-chat models
  // (image / speech / embedding / moderation / translation) first.
  const nonChat = /diffusion|tts|whisper|embedding|bge-|guard|translate|summarise|vl-|omni|clef|stable/i;
  const chat = ids.filter(id => !nonChat.test(id));
  // Prefer a strong general coding model, then any chat model.
  const preferred = chat.find(id => /deepseek/i.test(id)) ||
    chat.find(id => /gpt-oss/i.test(id)) ||
    chat.find(id => /qwen|llama|mistral|nemotron|gemma/i.test(id));
  return preferred || chat[0] || ids[0];
}

export class FallbackProvider extends OpenAIProvider {
  constructor({ system = '', stream = true } = {}) {
    super({
      baseUrl: FALLBACK_BASE,
      apiKey: '', // keyless free tier
      model: DEFAULT_FALLBACK_ID,
      system,
      stream,
      kind: 'fallback',
      timeoutMs: TIMEOUT_MS
    });
    this.retryOnError = false;      // no automatic retry on any error
    this.ready = null;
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
      const chosen = pickFreeModel(ids);
      if (!chosen) {
        this.initError = new Error('模型列表为空');
        console.warn('[Ha fallback] 模型列表为空，使用内置默认模型', DEFAULT_FALLBACK_ID);
        return this.model;
      }
      this.model = chosen;
      this.modelId = chosen;
      return chosen;
    })();
    return this.ready;
  }

  async listModels(signal) {
    return super.listModels(signal);
  }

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
