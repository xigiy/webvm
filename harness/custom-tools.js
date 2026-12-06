// User-defined JavaScript tool functions.
// A tool is a plain function; the agent can call it like any built-in tool.
// Code runs in the page (not the Linux VM), so it can use fetch / DOMParser.

const KEY = 'harness-custom-tools';

export const DEFAULT_SCHEMA = JSON.stringify({
  type: 'object',
  properties: { query: { type: 'string', description: 'search query' } },
  required: ['query']
}, null, 2);

export const SAMPLE_BING = `async function bingSearch(query) {
  const proxy = 'https://api.allorigins.win/raw?url=';
  const bingUrl = \`https://cn.bing.com/search?q=\${encodeURIComponent(query)}&format=rss\`;

  const res = await fetch(proxy + encodeURIComponent(bingUrl));
  const xml = await res.text();
  const doc = new DOMParser().parseFromString(xml, 'text/xml');

  return Array.from(doc.querySelectorAll('item')).slice(0, 5).map(item => ({
    title: item.querySelector('title')?.textContent,
    link: item.querySelector('link')?.textContent,
    snippet: item.querySelector('description')?.textContent,
  }));
}`;

export const SAMPLE_TOOL = {
  name: 'bing_search',
  description: '使用 Bing RSS 搜索网页（免 API Key），返回前 5 条结果。',
  schema: DEFAULT_SCHEMA,
  code: SAMPLE_BING,
  enabled: true
};

const uid = () => 'ct_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

export function listTools() {
  try {
    const arr = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}

function saveList(arr) {
  localStorage.setItem(KEY, JSON.stringify(arr));
}

export function upsertTool(tool) {
  const arr = listTools();
  const t = {
    id: tool.id || uid(),
    name: String(tool.name || '').trim(),
    description: String(tool.description || '').trim(),
    schema: String(tool.schema || DEFAULT_SCHEMA).trim(),
    code: String(tool.code || ''),
    enabled: tool.enabled !== false,
    updatedAt: Date.now()
  };
  const i = arr.findIndex(x => x.id === t.id);
  if (i >= 0) arr[i] = { ...arr[i], ...t };
  else arr.push(t);
  saveList(arr);
  return t;
}

export function removeTool(id) {
  saveList(listTools().filter(t => t.id !== id));
}

export function setToolEnabled(id, enabled) {
  const arr = listTools();
  const t = arr.find(x => x.id === id);
  if (t) { t.enabled = !!enabled; saveList(arr); }
}

function paramNames(fn) {
  const src = Function.prototype.toString.call(fn);
  const m = src.match(/^[^(]*\(([^)]*)\)/);
  if (m) return m[1].split(',').map(s => s.trim()).filter(Boolean);
  const a = src.match(/^\s*(?:async\s*)?([A-Za-z_$][\w$]*)\s*=>/);
  return a ? [a[1]] : [];
}

export function compile(tool) {
  const code = String(tool.code || '').trim();
  if (!code) throw new Error('请填写函数代码');
  let fn;
  try {
    fn = (new Function('return (' + code + '\n)'))();
  } catch (e) {
    throw new Error('代码无法解析：' + ((e && e.message) || e));
  }
  if (typeof fn !== 'function') throw new Error('代码必须是一个函数，例如 async function search(query) { ... }');
  return { fn, names: paramNames(fn) };
}

function parseSchema(tool) {
  try {
    const s = JSON.parse(tool.schema || '{}');
    if (s && typeof s === 'object') return s;
  } catch (e) { /* fall through */ }
  return JSON.parse(DEFAULT_SCHEMA);
}

function slug(s) {
  return String(s || 'tool').replace(/^custom\./, '').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'tool';
}

export function registry() {
  const out = {};
  for (const t of listTools()) {
    if (t.enabled === false) continue;
    let compiled;
    try { compiled = compile(t); } catch (e) { continue; }
    const key = 'custom.' + slug(t.name);
    out[key] = {
      requiresSandbox: false,
      description: t.description || ('自定义工具 ' + t.name),
      parameters: parseSchema(t),
      run: async (args = {}) => {
        const names = compiled.names;
        const simple = names.length > 0 && names.every(n => /^[A-Za-z_$][\w$]*$/.test(n));
        let p;
        if (simple && names.length === 1 && Object.prototype.hasOwnProperty.call(args, names[0])) {
          p = compiled.fn(args[names[0]]);
        } else if (simple) {
          p = compiled.fn(...names.map(n => args[n]));
        } else {
          p = compiled.fn(args);
        }
        let timer;
        const timeout = new Promise((_, rej) => {
          timer = setTimeout(() => rej(new Error('工具执行超时（30s）')), 30000);
        });
        try {
          return await Promise.race([Promise.resolve(p), timeout]);
        } finally {
          clearTimeout(timer);
        }
      }
    };
  }
  return out;
}
