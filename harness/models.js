// Multi-provider model registry.
// Stores providers and their models locally, resolves the selected model,
// and can race several models in parallel for the "Auto" mode.

import { OpenAIProvider } from './provider.js?v=19';
import { FallbackProvider } from './fallback.js?v=1';

const KEY = 'harness-models-v1';
const LEGACY_KEY = 'agent-settings';

let cfg = null;
const listeners = new Set();

const uid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
const str = (v) => String(v == null ? '' : v).trim();
const num = (v) => (v === '' || v === null || v === undefined ? '' : Number(v));

export function normalizeBase(base) {
  const b = str(base).replace(/\/+$/, '');
  if (!b) return '';
  return /\/v\d+$/.test(b) ? b : b + '/v1';
}

function emptyCfg() {
  return { providers: [], models: [], selected: '', autoMode: false, auto: [], thinking: false, localEnabled: false };
}

function readLegacy() {
  try { return JSON.parse(localStorage.getItem(LEGACY_KEY) || '{}') || {}; } catch (e) { return {}; }
}

function migrate() {
  const c = emptyCfg();
  const legacy = readLegacy();
  if (legacy.base || legacy.key) {
    const p = {
      id: 'p_default',
      name: '默认提供商',
      type: 'openai',
      baseUrl: str(legacy.base),
      apiKey: str(legacy.key),
      headers: {},
      createdAt: Date.now()
    };
    c.providers.push(p);
    const id = str(legacy.model) || 'gpt-4o-mini';
    const m = newModel(p.id, id, {
      label: id,
      enabled: true,
      supportsReasoning: !!legacy.effort
    });
    c.models.push(m);
    c.selected = keyOf(m);
  }
  return c;
}

export function load() {
  if (cfg) return cfg;
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const j = JSON.parse(raw);
      cfg = { ...emptyCfg(), ...j };
      cfg.providers = Array.isArray(cfg.providers) ? cfg.providers : [];
      cfg.models = Array.isArray(cfg.models) ? cfg.models : [];
      cfg.auto = Array.isArray(cfg.auto) ? cfg.auto : [];
    }
  } catch (e) { cfg = null; }
  if (!cfg) cfg = migrate();
  save(false);
  return cfg;
}

export function save(notify = true) {
  try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch (e) { /* quota */ }
  if (notify) for (const fn of listeners) { try { fn(cfg); } catch (e) {} }
}

export function onChange(fn) {
  load();
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function config() { return load(); }
export function providers() { return load().providers; }
export function models() { return load().models; }

export function providerById(id) {
  return load().providers.find(p => p.id === id) || null;
}

export function keyOf(m) {
  return m ? m.providerId + '/' + m.id : '';
}

export function modelByKey(key) {
  return load().models.find(m => keyOf(m) === key) || null;
}

export function enabledModels() {
  return load().models.filter(m => m.enabled && providerById(m.providerId));
}

export function modelsOf(providerId) {
  return load().models.filter(m => m.providerId === providerId);
}

export function currentModel() {
  const c = load();
  const m = c.selected ? modelByKey(c.selected) : null;
  if (m && m.enabled && providerById(m.providerId)) return m;
  return enabledModels()[0] || null;
}

export function selectedKey() {
  const m = currentModel();
  return m ? keyOf(m) : '';
}

export function selectModel(key) {
  const c = load();
  const m = modelByKey(key);
  if (!m) return null;
  c.selected = key;
  if (!c.auto.includes(key)) c.auto = [key, ...c.auto].slice(0, 8);
  save();
  return m;
}

export function autoMode() { return !!load().autoMode; }
export function autoKeys() { return load().auto.filter(k => { const m = modelByKey(k); return m && m.enabled; }); }

export function setAutoMode(on) {
  load().autoMode = !!on;
  if (on) {
    const c = load();
    if (!c.auto.length) {
      const m = currentModel();
      if (m) c.auto = [keyOf(m)];
    }
  }
  save();
}

export function toggleAutoKey(key) {
  const c = load();
  const m = modelByKey(key);
  if (!m || !m.enabled) return;
  const i = c.auto.indexOf(key);
  if (i >= 0) c.auto.splice(i, 1);
  else c.auto.push(key);
  save();
}

export function thinking() { return !!load().thinking; }

export function setThinking(on) { load().thinking = !!on; save(); }

export function supportsThinking(model) {
  return !!(model && model.supportsReasoning);
}

export function hasUsableModel() {
  const m = currentModel();
  if (!m) return false;
  const p = providerById(m.providerId);
  return !!(p && p.baseUrl);
}

// ---- Fallback mode ---------------------------------------------------------
// Fallback is active when there is NO usable BYOK provider and no local model.
// As soon as the user adds a valid key or enables a local model, it turns off.
export function hasByokKey() {
  const c = load();
  return (c.providers || []).some(p => p && p.baseUrl && p.apiKey);
}
export function hasLocalModel() { return !!load().localEnabled; }
export function isFallbackActive() { return !hasByokKey() && !hasLocalModel(); }
export function enableLocal(on) { load().localEnabled = !!on; save(); }
export function ensureFallbackProvider(system) {
  if (!fallbackInstance) fallbackInstance = new FallbackProvider({ system: system || DEFAULT_SYSTEM_FALLBACK });
  else if (system && system !== fallbackInstance.system) fallbackInstance.system = system;
  return fallbackInstance;
}
let fallbackInstance = null;
const DEFAULT_SYSTEM_FALLBACK = ''; // supplied by caller in buildSystemPrompt

export function newModel(providerId, id, patch = {}) {
  return {
    providerId,
    id: str(id),
    label: str(patch.label) || str(id),
    icon: str(patch.icon),
    enabled: patch.enabled !== false,
    context: patch.context || '',
    maxOutput: patch.maxOutput || '',
    supportsReasoning: !!patch.supportsReasoning,
    supportsVision: !!patch.supportsVision,
    params: {
      temperature: patch.params && patch.params.temperature !== undefined ? patch.params.temperature : '',
      topP: patch.params && patch.params.topP !== undefined ? patch.params.topP : '',
      maxTokens: patch.params && patch.params.maxTokens !== undefined ? patch.params.maxTokens : '',
      reasoningEffort: patch.params && patch.params.reasoningEffort ? patch.params.reasoningEffort : '',
      extra: patch.params && patch.params.extra ? patch.params.extra : ''
    }
  };
}

export function addProvider(data = {}) {
  const p = {
    id: str(data.id) || uid('p_'),
    name: str(data.name) || '未命名提供商',
    type: str(data.type) || 'openai',
    baseUrl: str(data.baseUrl),
    apiKey: str(data.apiKey),
    headers: data.headers && typeof data.headers === 'object' ? data.headers : {},
    createdAt: Date.now()
  };
  const c = load();
  const old = c.providers.findIndex(x => x.id === p.id);
  if (old >= 0) c.providers[old] = { ...c.providers[old], ...p };
  else c.providers.push(p);
  save();
  return p;
}

export function removeProvider(id) {
  const c = load();
  c.providers = c.providers.filter(p => p.id !== id);
  c.models = c.models.filter(m => m.providerId !== id);
  c.auto = c.auto.filter(k => modelByKey(k));
  if (c.selected && !modelByKey(c.selected)) c.selected = c.models.length ? keyOf(c.models.find(m => m.enabled) || c.models[0]) : '';
  save();
}

export function updateProvider(id, patch = {}) {
  const c = load();
  const p = c.providers.find(x => x.id === id);
  if (!p) return null;
  if (patch.name !== undefined) p.name = str(patch.name);
  if (patch.baseUrl !== undefined) p.baseUrl = str(patch.baseUrl);
  if (patch.apiKey !== undefined) p.apiKey = str(patch.apiKey);
  if (patch.type !== undefined) p.type = str(patch.type);
  if (patch.headers !== undefined) p.headers = patch.headers || {};
  save();
  return p;
}

export function addModel(providerId, modelId, patch = {}) {
  const c = load();
  const id = str(modelId);
  if (!id) return null;
  const existing = c.models.find(m => m.providerId === providerId && m.id === id);
  if (existing) {
    Object.assign(existing, patch, { providerId, id });
    save();
    return existing;
  }
  const m = newModel(providerId, id, patch);
  c.models.push(m);
  if (!c.selected) c.selected = keyOf(m);
  save();
  return m;
}

export function updateModel(key, patch = {}) {
  const m = modelByKey(key);
  if (!m) return null;
  if (patch.label !== undefined) m.label = str(patch.label) || m.id;
  if (patch.icon !== undefined) m.icon = str(patch.icon);
  if (patch.enabled !== undefined) m.enabled = !!patch.enabled;
  if (patch.context !== undefined) m.context = patch.context;
  if (patch.maxOutput !== undefined) m.maxOutput = patch.maxOutput;
  if (patch.supportsReasoning !== undefined) m.supportsReasoning = !!patch.supportsReasoning;
  if (patch.supportsVision !== undefined) m.supportsVision = !!patch.supportsVision;
  if (patch.params) {
    m.params = { ...m.params, ...patch.params };
    m.params.temperature = num(m.params.temperature);
    m.params.topP = num(m.params.topP);
    m.params.maxTokens = num(m.params.maxTokens);
  }
  save();
  return m;
}

export function removeModel(key) {
  const c = load();
  const m = modelByKey(key);
  if (!m) return;
  c.models = c.models.filter(x => keyOf(x) !== key);
  c.auto = c.auto.filter(k => k !== key);
  if (c.selected === key) c.selected = c.models.length ? keyOf(c.models.find(x => x.enabled) || c.models[0]) : '';
  save();
}

function headersFor(p) {
  const h = { ...(p.headers || {}) };
  if (p.apiKey && !h.authorization && !h.Authorization) h.authorization = 'Bearer ' + p.apiKey;
  return h;
}

export async function fetchModels(provider, signal) {
  const base = normalizeBase(provider.baseUrl);
  if (!base) throw new Error('缺少 Base URL');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const r = await fetch(base + '/models', { headers: headersFor(provider), signal: ctrl.signal });
    const text = await r.text();
    if (!r.ok) throw new Error('模型接口 ' + r.status + ': ' + text.slice(0, 240));
    let j = {};
    try { j = JSON.parse(text); } catch (e) {}
    const list = Array.isArray(j) ? j
      : Array.isArray(j.data) ? j.data
      : Array.isArray(j.models) ? j.models
      : Array.isArray(j.result) ? j.result
      : (j.data && Array.isArray(j.data.models)) ? j.data.models
      : [];
    return list.map(x => typeof x === 'string' ? str(x) : str(x.id || x.model || x.name || x.model_name || x.modelId)).filter(Boolean);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

export async function testProvider(provider, signal) {
  const ids = await fetchModels(provider, signal);
  return { ok: true, count: ids.length, models: ids };
}

function modelProvider(model) {
  const p = providerById(model.providerId);
  if (!p) throw new Error('提供商不存在：' + model.providerId);
  if (!p.baseUrl) throw new Error('提供商未填写 Base URL');
  return p;
}

function paramsOf(model) {
  const p = model.params || {};
  let extraBody = null;
  if (str(p.extra)) {
    try { extraBody = JSON.parse(p.extra); }
    catch (e) { throw new Error('模型「' + (model.label || model.id) + '」的额外参数不是合法 JSON'); }
  }
  return {
    temperature: p.temperature === '' || p.temperature === undefined || p.temperature === null ? undefined : Number(p.temperature),
    topP: p.topP === '' || p.topP === undefined || p.topP === null ? undefined : Number(p.topP),
    maxTokens: p.maxTokens === '' || p.maxTokens === undefined || p.maxTokens === null ? undefined : Number(p.maxTokens),
    extraBody
  };
}

export function createProvider({ system = '', stream = true, modelKey = '' } = {}) {
  const m = modelKey ? modelByKey(modelKey) : currentModel();
  if (!m) throw new Error('还没有配置模型');
  const p = modelProvider(m);
  const params = paramsOf(m);
  const useThinking = supportsThinking(m) && thinking();
  return new OpenAIProvider({
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    model: m.id,
    system,
    stream,
    headers: p.headers,
    temperature: params.temperature,
    topP: params.topP,
    maxTokens: params.maxTokens,
    extraBody: params.extraBody,
    reasoningEffort: useThinking ? (m.params.reasoningEffort || 'medium') : ''
  });
}

// Race several models: the first one that produces visible content or a tool
// call wins; the others are aborted and discarded. The winner then continues
// the normal tool loop, so side effects are never duplicated.
export class RaceModel {
  constructor({ system = '', keys = [] } = {}) {
    const seen = new Set();
    this.candidates = [];
    for (const key of keys) {
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        this.candidates.push({ key, provider: createProvider({ system, stream: true, modelKey: key }) });
      } catch (e) { /* skip invalid candidate */ }
    }
    this.winner = null;
    this.attempts = [];
  }

  async next(messages, tools, signal, onDelta = () => {}) {
    if (this.winner) return this.winner.provider.next(messages, tools, signal, onDelta);
    if (!this.candidates.length) throw new Error('Auto 模式没有可用模型');
    if (this.candidates.length === 1) {
      this.winner = this.candidates[0];
      return this.winner.provider.next(messages, tools, signal, onDelta);
    }

    let winner = null;
    let resolveWin, rejectWin;
    const race = new Promise((res, rej) => { resolveWin = res; rejectWin = rej; });
    let failed = 0;
    const win = (st) => {
      if (winner) return;
      winner = st;
      st.won = true;
      resolveWin(st);
    };
    const fail = (st, err) => {
      failed++;
      if (!winner && failed === this.candidates.length) {
        rejectWin(err || new Error('所有模型都调用失败'));
      }
    };

    const states = this.candidates.map((c) => {
      const ctrl = new AbortController();
      const st = {
        key: c.key, c, ctrl, won: false, live: false,
        text: '', think: '', action: null, error: null, startedAt: performance.now()
      };
      const onAbort = () => ctrl.abort();
      if (signal) {
        if (signal.aborted) ctrl.abort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      st.cleanup = () => { if (signal) signal.removeEventListener('abort', onAbort); };
      st.promise = c.provider.next(messages, tools, ctrl.signal, (kind, text) => {
        if (!text) return;
        if (kind === 'thinking') {
          st.think += text;
          if (st.live) onDelta('thinking', text);
          return;
        }
        st.text += text;
        if (!st.won && text.trim()) win(st);
        else if (st.live) onDelta('text', text);
      }).then((action) => {
        st.action = action;
        if (!st.won) win(st);
        return action;
      }).catch((err) => {
        st.error = err;
        if (!st.won) fail(st, err);
        return null;
      });
      return st;
    });

    let chosen;
    try {
      chosen = await race;
    } catch (e) {
      for (const st of states) st.cleanup();
      throw e;
    }

    for (const st of states) {
      if (st !== chosen) st.ctrl.abort();
    }
    chosen.live = true;
    if (chosen.think) onDelta('thinking', chosen.think);
    if (chosen.text) onDelta('text', chosen.text);

    const action = await chosen.promise;
    for (const st of states) st.cleanup();
    if (!action) throw chosen.error || new Error('模型调用失败');

    this.winner = chosen.c;
    this.attempts = states.map(st => ({
      key: st.key,
      won: st === chosen,
      ms: Math.round(performance.now() - st.startedAt),
      error: st.error ? String(st.error.message || st.error) : ''
    }));
    return action;
  }
}

export function createModelForSend({ system = '' } = {}) {
  // Fallback takes over only when no BYOK key and no local model exist.
  if (isFallbackActive()) {
    const p = ensureFallbackProvider(system);
    // Kick off model discovery early but don't block; init() is idempotent.
    p.init().catch(() => {});
    return p;
  }
  const c = load();
  if (c.autoMode) {
    const keys = autoKeys();
    if (keys.length > 1) return new RaceModel({ system, keys });
    if (keys.length === 1) return createProvider({ system, modelKey: keys[0] });
  }
  return createProvider({ system });
}

export function legacySnapshot() {
  const m = currentModel();
  const p = m ? providerById(m.providerId) : null;
  return { base: p ? p.baseUrl : '', key: p ? p.apiKey : '', model: m ? m.id : '', reasoning: !!(m && supportsThinking(m) && thinking()) };
}
