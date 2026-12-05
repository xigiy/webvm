// Basic plugin runtime.
// A plugin is a single self-contained HTML file plus a plugin.json manifest.
// It always runs inside a sandboxed iframe (allow-scripts, no same-origin),
// so it cannot read localStorage, OPFS or API keys directly. All privileged
// operations go through a small postMessage RPC with declared permissions.
import { unzip } from './skills.js?v=19';
import { workspace } from './agent.js?v=19';

const LS_KEY = 'agent-plugins';
const DIR = 'agent-plugins';

export const PERMISSIONS = ['storage', 'fs:read', 'fs:write', 'clipboard', 'notify', 'agent'];

/* ---------- official plugins ----------
 * These wrap the capabilities that used to be hard-wired (and CDN loaded).
 * They are always present, marked 官方, enabled by default, and switching one
 * off really removes its tools / entrypoint instead of only hiding a badge. */
export const OFFICIAL_PLUGINS = [
  {
    id: 'official-editor', name: '代码编辑器', version: '6.0', official: true,
    capability: 'editor', enabled: true, permissions: [], deletable: false,
    description: 'CodeMirror 6 本地编辑器，支持语法高亮、搜索、括号匹配与手机输入。'
  },
  {
    id: 'official-sqlite', name: 'SQLite 运行器', version: '1.10.3', official: true,
    capability: 'wasm.sqlite', enabled: true, permissions: [], deletable: false,
    description: 'sql.js（WebAssembly）在浏览器内执行 SQL，无需 Linux 沙箱。'
  },
  {
    id: 'official-lua', name: 'Lua 运行器', version: '0.1.4', official: true,
    capability: 'wasm.lua', enabled: true, permissions: [], deletable: false,
    description: 'Fengari（WebAssembly）在浏览器内执行 Lua 5.3。'
  },
  {
    id: 'official-python', name: 'Python 运行器', version: '0.26.2', official: true,
    capability: 'wasm.python', enabled: true, permissions: [], deletable: false,
    description: 'Pyodide（本地约 14MB）在浏览器内执行 Python。'
  },
  {
    id: 'official-linux', name: 'Linux 沙箱', version: '1.5.1', official: true,
    capability: 'sandbox', enabled: true, permissions: [], deletable: false,
    description: 'CheerpX Linux 虚拟机：终端与 sandbox.* 工具。关闭后将完全不可用。'
  }
];
const OFF_KEY = 'agent-official-off';
const readOff = () => {
  try {
    const a = JSON.parse(localStorage.getItem(OFF_KEY) || '[]');
    return new Set(Array.isArray(a) ? a : []);
  } catch (e) { return new Set(); }
};
const writeOff = (set) => localStorage.setItem(OFF_KEY, JSON.stringify([...set]));

export function listOfficial() {
  const off = readOff();
  return OFFICIAL_PLUGINS.map(p => ({ ...p, enabled: !off.has(p.capability) }));
}
export function setOfficialEnabled(id, enabled) {
  const p = OFFICIAL_PLUGINS.find(x => x.id === id);
  if (!p) return null;
  const off = readOff();
  if (enabled) off.delete(p.capability); else off.add(p.capability);
  writeOff(off);
  return { ...p, enabled: !!enabled };
}
export function isCapabilityEnabled(cap) {
  return !readOff().has(cap);
}

export function listPlugins() {
  try {
    const arr = JSON.parse(localStorage.getItem(LS_KEY) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}
function savePlugins(arr) {
  localStorage.setItem(LS_KEY, JSON.stringify(arr));
}
const safeId = (s) => String(s).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'plugin';

async function pluginDir(id, create = true) {
  const root = await navigator.storage.getDirectory();
  const base = await root.getDirectoryHandle(DIR, { create });
  return base.getDirectoryHandle(id, { create });
}

async function writeFile(id, name, data) {
  const dir = await pluginDir(id);
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(data);
  await w.close();
}
async function readFile(id, name) {
  const dir = await pluginDir(id, false);
  const fh = await dir.getFileHandle(name);
  return (await fh.getFile()).text();
}

async function savePlugin(meta, html) {
  await writeFile(meta.id, 'plugin.json', JSON.stringify(meta, null, 2));
  await writeFile(meta.id, 'index.html', html);
  const all = listPlugins().filter(p => p.id !== meta.id);
  all.push(meta);
  savePlugins(all);
  return meta;
}

export async function importPluginZip(file) {
  const files = await unzip(await file.arrayBuffer());
  const names = Object.keys(files);
  const dec = new TextDecoder('utf-8');
  const manifestPath = names
    .filter(n => /(^|\/)plugin\.json$/i.test(n))
    .sort((a, b) => a.length - b.length)[0];
  let manifest = {};
  let root = '';
  if (manifestPath) {
    root = manifestPath.replace(/plugin\.json$/i, '');
    try { manifest = JSON.parse(dec.decode(files[manifestPath])); }
    catch (e) { throw new Error('plugin.json 不是合法 JSON'); }
  }
  const entryWanted = root + (manifest.entry || 'index.html');
  const htmlPath = names.find(n => n === entryWanted)
    || names.filter(n => /\.html?$/i.test(n)).sort((a, b) => a.length - b.length)[0];
  if (!htmlPath) throw new Error('压缩包里没有找到入口 HTML（index.html 或 manifest.entry）');
  const html = dec.decode(files[htmlPath]);
  if (html.length > 2 * 1024 * 1024) throw new Error('入口 HTML 超过 2MB，请精简后再导入');

  const baseName = manifest.name || file.name.replace(/\.zip$/i, '');
  const id = safeId(manifest.id || baseName) + '-' + Date.now().toString(36);
  const perms = Array.isArray(manifest.permissions)
    ? manifest.permissions.filter(p => PERMISSIONS.includes(p))
    : [];
  const meta = {
    id,
    name: String(manifest.name || baseName || '未命名插件').slice(0, 40),
    version: String(manifest.version || '0.1.0').slice(0, 20),
    description: String(manifest.description || '').slice(0, 200),
    permissions: perms,
    enabled: false,
    trialSeconds: Math.min(120, Math.max(10, Number(manifest.trialSeconds) || 30))
  };
  await savePlugin(meta, html);
  return meta;
}

export async function installSample() {
  const id = 'sample-panel-' + Date.now().toString(36);
  const meta = {
    id,
    name: '示例面板',
    version: '0.1.0',
    description: '演示沙箱、存储、当前工作区读写和通知的最小插件。',
    permissions: ['storage', 'fs:read', 'fs:write', 'clipboard', 'notify'],
    enabled: false,
    trialSeconds: 30
  };
  await savePlugin(meta, SAMPLE_HTML);
  return meta;
}

export async function deletePlugin(id) {
  savePlugins(listPlugins().filter(p => p.id !== id));
  localStorage.removeItem('agent-plugin-data:' + id);
  try {
    const root = await navigator.storage.getDirectory();
    const base = await root.getDirectoryHandle(DIR, { create: false });
    await base.removeEntry(id, { recursive: true });
  } catch (e) { /* already gone */ }
}

export async function setEnabled(id, enabled) {
  const all = listPlugins();
  const p = all.find(x => x.id === id);
  if (!p) return null;
  p.enabled = !!enabled;
  savePlugins(all);
  return p;
}

export async function loadPluginHtml(id) {
  return readFile(id, 'index.html');
}

function bridge(cfg) {
  return `<script>
(function(){
  var pending = new Map(), seq = 0;
  function call(method, params) {
    return new Promise(function(resolve, reject) {
      var id = ++seq;
      pending.set(id, { resolve: resolve, reject: reject });
      parent.postMessage({ __harness: 1, kind: 'call', id: id, method: method, params: params || {} }, '*');
      setTimeout(function() {
        if (pending.has(id)) { pending.delete(id); reject(new Error('调用超时: ' + method)); }
      }, 15000);
    });
  }
  window.addEventListener('message', function(e) {
    var d = e.data;
    if (!d || d.__harness !== 1) return;
    if (d.kind === 'result') {
      var p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      if (d.error) p.reject(new Error(d.error)); else p.resolve(d.result);
    } else if (d.kind === 'host-event' && window.HarnessPlugin && typeof window.HarnessPlugin.onHostEvent === 'function') {
      try { window.HarnessPlugin.onHostEvent(d.name, d.payload); } catch (err) {}
    }
  });
  window.Harness = {
    info: ${JSON.stringify(cfg)},
    storage: {
      get: function(k) { return call('storage.get', { key: k }); },
      set: function(k, v) { return call('storage.set', { key: k, value: v }); },
      remove: function(k) { return call('storage.remove', { key: k }); }
    },
    fs: {
      list: function() { return call('fs.list', {}); },
      read: function(name) { return call('fs.read', { name: name }); },
      write: function(name, text) { return call('fs.write', { name: name, text: text }); }
    },
    clipboard: { write: function(t) { return call('clipboard.write', { text: t }); } },
    notify: function(t) { return call('notify', { text: t }); },
    prompt: function(t) { return call('agent.prompt', { text: t }); },
    close: function() { return call('ui.close', {}); }
  };
  window.HarnessPlugin = window.HarnessPlugin || {};
  parent.postMessage({ __harness: 1, kind: 'ready' }, '*');
})();
<\/script>`;
}

export function buildPluginDocument(html, plugin, opts = {}) {
  const cfg = {
    id: plugin.id,
    name: plugin.name,
    version: plugin.version,
    permissions: plugin.permissions || [],
    trial: !!opts.trial,
    trialSeconds: opts.trial ? (plugin.trialSeconds || 30) : 0
  };
  const inject = bridge(cfg);
  if (/<\/body\s*>/i.test(html)) return html.replace(/<\/body\s*>/i, inject + '</body>');
  return html + inject;
}

const SAMPLE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>示例面板</title>
<style>
  body { margin: 0; font: 14px/1.6 -apple-system, "PingFang SC", sans-serif; background: #0f141b; color: #dbe3ee; padding: 16px; }
  h2 { font-size: 15px; margin: 0 0 4px; }
  p { color: #8d99ab; margin: 0 0 14px; font-size: 12px; }
  button { background: #1a2430; color: #cfe0ff; border: 1px solid #2b3a4d; border-radius: 8px; padding: 6px 10px; font: inherit; cursor: pointer; margin: 0 6px 6px 0; }
  input, textarea { width: 100%; box-sizing: border-box; background: #0a0f16; color: #dbe3ee; border: 1px solid #2b3a4d; border-radius: 8px; padding: 7px 9px; font: inherit; margin-bottom: 8px; }
  textarea { min-height: 70px; resize: vertical; }
  pre { background: #0a0f16; border: 1px solid #2b3a4d; border-radius: 8px; padding: 8px; min-height: 80px; white-space: pre-wrap; font: 12px/1.5 ui-monospace, monospace; }
</style>
</head>
<body>
  <h2>示例插件</h2>
  <p>运行在沙箱 iframe 中，只能通过 Harness API 访问宿主能力。</p>
  <input id="k" placeholder="存储键，例如 greeting">
  <input id="v" placeholder="存储值">
  <div>
    <button onclick="save()">保存到插件存储</button>
    <button onclick="load()">读取存储</button>
  </div>
  <div>
    <textarea id="w" placeholder="写入当前对话工作区的文件名和内容"></textarea>
    <input id="wn" placeholder="文件名，例如 from-plugin.txt">
    <button onclick="writeFs()">写入工作区</button>
    <button onclick="listFs()">列出工作区</button>
  </div>
  <div>
    <button onclick="notifyHost()">发送通知</button>
    <button onclick="copy()">复制文本</button>
    <button onclick="Harness.close()">关闭面板</button>
  </div>
  <pre id="out">就绪。</pre>
<script>
  const out = (s) => { document.getElementById('out').textContent = typeof s === 'string' ? s : JSON.stringify(s, null, 2); };
  async function save() { try { await Harness.storage.set(document.getElementById('k').value, document.getElementById('v').value); out('已保存'); } catch (e) { out('失败: ' + e.message); } }
  async function load() { try { out(await Harness.storage.get(document.getElementById('k').value)); } catch (e) { out('失败: ' + e.message); } }
  async function writeFs() { try { await Harness.fs.write(document.getElementById('wn').value || 'from-plugin.txt', document.getElementById('w').value); out('已写入工作区'); } catch (e) { out('失败: ' + e.message); } }
  async function listFs() { try { out(await Harness.fs.list()); } catch (e) { out('失败: ' + e.message); } }
  async function notifyHost() { try { await Harness.notify('来自示例插件'); } catch (e) { out('失败: ' + e.message); } }
  async function copy() { try { await Harness.clipboard.write('来自示例插件的文本'); out('已复制'); } catch (e) { out('失败: ' + e.message); } }
</script>
</body>
</html>`;

/* ---------- plugin packaging (creation mode) ---------- */
function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    let c = (crc ^ bytes[i]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Minimal ZIP writer (stored entries). Enough for plugin.json + index.html.
function zipStore(files) {
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
  const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = enc.encode(name);
    const data = typeof content === 'string' ? enc.encode(content) : content;
    const crc = crc32(data);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    locals.push(local, data);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    centrals.push(cd);
    offset += local.length + data.length;
  }
  const cdSize = centrals.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  return new Blob([...locals, ...centrals, eocd], { type: 'application/zip' });
}

// Write an installable plugin zip into the current workspace.
export async function packagePlugin({ name, description, version, permissions, html, filename } = {}) {
  const title = String(name || '未命名插件').slice(0, 40);
  let id = safeId(name || 'plugin');
  if (id === 'plugin' && !/[a-z0-9]/i.test(String(name || ''))) {
    // Non-ASCII name: derive a stable, readable-ish id from the code points.
    let h = 0;
    for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
    id = 'plugin-' + h.toString(36);
  }
  const manifest = {
    id,
    name: title,
    version: String(version || '0.1.0').slice(0, 20),
    description: String(description || '').slice(0, 200),
    entry: 'index.html',
    permissions: Array.isArray(permissions) ? permissions.filter(p => PERMISSIONS.includes(p)) : [],
    trialSeconds: 30
  };
  const blob = zipStore({
    'plugin.json': JSON.stringify(manifest, null, 2),
    'index.html': String(html || '')
  });
  const out = String(filename || (id + '.zip')).replace(/^\/+/, '');
  const r = await workspace.writeBlob(out, blob);
  return { file: r.name, bytes: blob.size, manifest };
}

export async function createRuntime(plugin, iframe, opts) {
  const trial = !!opts.trial;
  const mem = new Map();
  const dataKey = 'agent-plugin-data:' + plugin.id;
  const readStore = () => {
    if (trial) return {};
    try { return JSON.parse(localStorage.getItem(dataKey) || '{}'); } catch (e) { return {}; }
  };
  const writeStore = (obj) => {
    if (trial) return;
    localStorage.setItem(dataKey, JSON.stringify(obj));
  };
  const has = (perm) => (plugin.permissions || []).includes(perm);
  let closed = false;

  const handlers = {
    'storage.get': (p) => {
      if (!has('storage')) throw new Error('缺少 storage 权限');
      if (trial) return mem.has(p.key) ? mem.get(p.key) : null;
      return readStore()[p.key] ?? null;
    },
    'storage.set': (p) => {
      if (!has('storage')) throw new Error('缺少 storage 权限');
      if (trial) { mem.set(p.key, p.value); return true; }
      const o = readStore(); o[p.key] = p.value; writeStore(o); return true;
    },
    'storage.remove': (p) => {
      if (!has('storage')) throw new Error('缺少 storage 权限');
      if (trial) { mem.delete(p.key); return true; }
      const o = readStore(); delete o[p.key]; writeStore(o); return true;
    },
    'fs.list': async () => {
      if (!has('fs:read')) throw new Error('缺少 fs:read 权限');
      return workspace.list();
    },
    'fs.read': async (p) => {
      if (!has('fs:read')) throw new Error('缺少 fs:read 权限');
      if (!p.name) throw new Error('缺少文件名');
      return (await workspace.read(String(p.name))).text;
    },
    'fs.write': async (p) => {
      if (!has('fs:write')) throw new Error('缺少 fs:write 权限');
      if (trial) throw new Error('试用期间不允许写入工作区');
      if (!p.name) throw new Error('缺少文件名');
      const text = String(p.text ?? '');
      if (text.length > 512 * 1024) throw new Error('内容超过 512KB');
      return workspace.write(String(p.name), text);
    },
    'clipboard.write': async (p) => {
      if (!has('clipboard')) throw new Error('缺少 clipboard 权限');
      await navigator.clipboard.writeText(String(p.text ?? ''));
      return true;
    },
    'notify': (p) => {
      if (!has('notify')) throw new Error('缺少 notify 权限');
      if (typeof opts.onNotify === 'function') opts.onNotify(String(p.text ?? '').slice(0, 300));
      return true;
    },
    'agent.prompt': (p) => {
      if (!has('agent')) throw new Error('缺少 agent 权限');
      if (typeof opts.onPrompt === 'function') opts.onPrompt(String(p.text ?? ''));
      return true;
    },
    'ui.close': () => {
      if (typeof opts.onClose === 'function') opts.onClose();
      return true;
    },
    'info': () => ({
      id: plugin.id, name: plugin.name, version: plugin.version,
      trial: trial, permissions: plugin.permissions || []
    })
  };

  const onMessage = async (e) => {
    if (closed || e.source !== iframe.contentWindow) return;
    const d = e.data;
    if (!d || d.__harness !== 1 || d.kind !== 'call') return;
    const fn = handlers[d.method];
    try {
      if (!fn) throw new Error('未知方法: ' + d.method);
      const result = await fn(d.params || {});
      iframe.contentWindow.postMessage({ __harness: 1, kind: 'result', id: d.id, result }, '*');
    } catch (err) {
      iframe.contentWindow.postMessage({ __harness: 1, kind: 'result', id: d.id, error: (err && err.message) || String(err) }, '*');
    }
  };
  window.addEventListener('message', onMessage);

  return {
    send(name, payload) {
      try { iframe.contentWindow.postMessage({ __harness: 1, kind: 'host-event', name, payload }, '*'); } catch (e) {}
    },
    destroy() {
      closed = true;
      window.removeEventListener('message', onMessage);
    }
  };
}
