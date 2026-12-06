// Basic plugin runtime.
// A plugin is a single self-contained HTML file plus a plugin.json manifest.
// It always runs inside a sandboxed iframe (allow-scripts, no same-origin),
// so it cannot read localStorage, OPFS or API keys directly. All privileged
// operations go through a small postMessage RPC with declared permissions.
import { unzip } from './skills.js?v=19';
import { workspace } from './agent.js?v=19';
import { zipStore } from './zip.js?v=19';

const LS_KEY = 'agent-plugins';
const DIR = 'agent-plugins';

export const PERMISSIONS = ['storage', 'fs:read', 'fs:write', 'clipboard', 'notify', 'agent', 'tools', 'events'];

/* ---------- v2: plugin-contributed tools + event bus --------------------
 * Plugins with the `tools` permission can register tools for the agent. The
 * host calls the plugin back to execute them. Tools unregister when the plugin
 * is destroyed (reversible effects, like DeepSeek Harness/Cordis). */
const contributedTools = new Map(); // toolName -> { pluginId, def }
const toolListeners = new Map();     // pluginId -> Set<toolName>
export function listContributedTools() {
  const out = {};
  for (const [name, rec] of contributedTools) out[name] = rec.def;
  return out;
}
export function unregisterPluginTools(pluginId) {
  const names = toolListeners.get(pluginId) || [];
  for (const n of names) {
    if (contributedTools.get(n)?.pluginId === pluginId) contributedTools.delete(n);
  }
  toolListeners.delete(pluginId);
}
const eventBus = new Map(); // event -> Set<{pluginId, fn}>
function emitEvent(name, payload) {
  for (const [evt, set] of eventBus) {
    if (evt !== name) continue;
    for (const sub of [...set]) { try { sub.fn(payload); } catch (e) {} }
  }
}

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
  },
  {
    id: 'official-partner', name: '伙伴模式', version: '1.0', official: true,
    capability: 'mode.partner', enabled: true, permissions: [], deletable: false,
    description: '区别于 agent 的长期助理：单一对话持续积累，支持自定义伙伴提示词与基础工具。'
  },
  {
    id: 'official-orchestrator', name: '群聊与子代理', version: '1.0', official: true,
    capability: 'orchestrate', enabled: true, permissions: [], deletable: false,
    description: '多角色群聊与 subagent.run 子代理编排：把复杂任务拆给多个专注的子代理。'
  },
  {
    id: 'official-details', name: '调用详情', version: '1.0', official: true,
    capability: 'ui.details', enabled: true, permissions: [], deletable: false,
    description: '发送后在输入框上方显示一张小卡片：当前调用耗时、步数、tokens 与可配置余额。'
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
    } else if (d.kind === 'host-event') {
      // Tool call from host -> dispatch to plugin's onToolCall handler.
      if (d.name === 'tool-call') {
        var payload = d.payload || {};
        var respond = function(result, error) {
          parent.postMessage({ __harness: 1, kind: 'call', id: ++seq, method: 'tools.result', params: { callId: payload.callId, result: result, error: error } }, '*');
        };
        try {
          var fn = window.HarnessPlugin && window.HarnessPlugin.onToolCall;
          if (typeof fn !== 'function') throw new Error('插件未实现 onToolCall');
          var ret = fn(payload.name, payload.args || {});
          if (ret && typeof ret.then === 'function') {
            ret.then(function(r) { respond(r); }, function(e) { respond(null, String(e && e.message || e)); });
          } else respond(ret);
        } catch (err) { respond(null, String(err && err.message || err)); }
        return;
      }
      if (window.HarnessPlugin && typeof window.HarnessPlugin.onHostEvent === 'function') {
        try { window.HarnessPlugin.onHostEvent(d.name, d.payload); } catch (err) {}
      }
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
    close: function() { return call('ui.close', {}); },
    ui: {
      float: function(opts) { return call('ui.float', opts || {}); },
      dock: function() { return call('ui.dock', {}); },
      addButton: function(opts) { return call('ui.addButton', opts || {}); },
      removeButton: function(id) { return call('ui.removeButton', { id: id }); },
      toast: function(t) { return call('ui.toast', { text: t }); }
    },
    tools: {
      register: function(def) { return call('tools.register', { def: def }); },
      unregister: function(name) { return call('tools.unregister', { name: name }); }
    },
    events: {
      emit: function(name, payload) { return call('events.emit', { name: name, payload: payload }); },
      subscribe: function(name) { return call('events.subscribe', { name: name }); },
      on: function(name, handler) {
        window.addEventListener('message', function(e) {
          var d = e.data;
          if (d && d.__harness === 1 && d.kind === 'host-event' && d.name === 'event:' + name) {
            try { handler(d.payload); } catch (err) {}
          }
        });
      }
    },
    services: { list: function() { return call('services.list', {}); } }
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
// Write an installable plugin zip into the current workspace.
export async function packagePlugin({ name, description, version, permissions, html, filename, sid } = {}) {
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
  const r = await workspace.writeBlob(out, blob, sid);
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
  const subsByPlugin = []; // event subscriptions to clean up on destroy
  let toolCallSeq = 0;
  const toolPending = new Map(); // callId -> {resolve, reject, timer}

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
    'ui.float': (p) => {
      if (typeof opts.onFloat === 'function') opts.onFloat(p || {});
      return true;
    },
    'ui.dock': () => {
      if (typeof opts.onDock === 'function') opts.onDock();
      return true;
    },
    'ui.addButton': (p) => {
      if (typeof opts.onAddButton !== 'function') return null;
      return opts.onAddButton({ label: String(p.label ?? ''), title: String(p.title ?? '') });
    },
    'ui.removeButton': (p) => {
      if (typeof opts.onRemoveButton === 'function') opts.onRemoveButton(String(p.id ?? ''));
      return true;
    },
    'ui.toast': (p) => {
      if (typeof opts.onToast === 'function') opts.onToast(String(p.text ?? '').slice(0, 300));
      return true;
    },
    // v2: plugin-contributed tools (requires 'tools' permission).
    'tools.register': (p) => {
      if (!has('tools')) throw new Error('缺少 tools 权限');
      const def = p && p.def ? p.def : {};
      const name = String(def.name || p.name || '').trim();
      if (!name || !/^[a-zA-Z0-9_.-]+$/.test(name)) throw new Error('工具名无效');
      if (contributedTools.has(name) && contributedTools.get(name).pluginId !== plugin.id) {
        throw new Error('工具名已被占用: ' + name);
      }
      contributedTools.set(name, {
        pluginId: plugin.id,
        def: {
          requiresSandbox: !!def.requiresSandbox,
          description: String(def.description || name).slice(0, 1024),
          parameters: def.parameters && typeof def.parameters === 'object' ? def.parameters : { type: 'object', properties: {} }
        }
      });
      if (!toolListeners.has(plugin.id)) toolListeners.set(plugin.id, new Set());
      toolListeners.get(plugin.id).add(name);
      return { ok: true, name };
    },
    'tools.result': (p) => {
      const callId = String(p.callId || '');
      const pend = toolPending.get(callId);
      if (!pend) return { ok: false, error: '未知的调用 ID' };
      clearTimeout(pend.timer);
      toolPending.delete(callId);
      if (p.error) pend.reject(new Error(String(p.error)));
      else pend.resolve(p.result);
      return { ok: true };
    },
    'tools.unregister': (p) => {
      if (!has('tools')) throw new Error('缺少 tools 权限');
      const name = String(p.name || '');
      if (contributedTools.get(name)?.pluginId === plugin.id) contributedTools.delete(name);
      const set = toolListeners.get(plugin.id); if (set) set.delete(name);
      return { ok: true };
    },
    // v2: event bus for plugin <-> plugin / plugin <-> host collaboration.
    'events.emit': (p) => {
      if (!has('events')) throw new Error('缺少 events 权限');
      emitEvent(String(p.name || ''), p.payload);
      return { ok: true };
    },
    'events.subscribe': (p) => {
      if (!has('events')) throw new Error('缺少 events 权限');
      const name = String(p.name || '');
      if (!eventBus.has(name)) eventBus.set(name, new Set());
      const sub = { pluginId: plugin.id, fn: (payload) => {
        try { iframe.contentWindow.postMessage({ __harness: 1, kind: 'host-event', name: 'event:' + name, payload }, '*'); }
        catch (e) {}
      } };
      eventBus.get(name).add(sub);
      subsByPlugin.push({ pluginId: plugin.id, name, sub });
      return { ok: true };
    },
    'services.list': () => ({
      workspace: { list: 'fs.list', read: 'fs.read', write: 'fs.write' },
      settings: 'read-only via info',
      events: has('events') ? 'available' : 'requires events permission'
    }),
    'info': () => ({
      id: plugin.id, name: plugin.name, version: plugin.version,
      trial: trial, permissions: plugin.permissions || [],
      services: ['storage', 'fs', 'clipboard', 'notify', 'agent', 'tools', 'events']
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
    // Ask this plugin to execute one of its registered tools.
    callTool(name, args, timeoutMs = 30000) {
      return new Promise((resolve, reject) => {
        if (closed) { reject(new Error('插件已停止')); return; }
        const callId = ++toolCallSeq + ':' + plugin.id;
        const timer = setTimeout(() => {
          toolPending.delete(callId);
          reject(new Error('工具调用超时: ' + name));
        }, Math.max(1000, timeoutMs));
        toolPending.set(callId, { resolve, reject, timer });
        iframe.contentWindow.postMessage({ __harness: 1, kind: 'host-event', name: 'tool-call', payload: { callId, name, args: args || {} } }, '*');
      });
    },
    destroy() {
      closed = true;
      window.removeEventListener('message', onMessage);
      unregisterPluginTools(plugin.id);
      for (const p of toolPending.values()) { clearTimeout(p.timer); p.reject(new Error('插件已停止')); }
      toolPending.clear();
      for (const s of subsByPlugin) {
        const set = eventBus.get(s.name);
        if (set) { set.delete(s.sub); if (!set.size) eventBus.delete(s.name); }
      }
    }
  };
}

/* ---------- v2: plugin marketplace (installable templates) ---------------
 * Curated plugins that demonstrate v2 capabilities (tools / events / UI).
 * Each is a self-contained HTML doc; installing stores it like a custom plugin.
 */
const marketHtml = (title, body) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{margin:0;font:14px/1.6 -apple-system,"PingFang SC",sans-serif;background:#0f141b;color:#dbe3ee;padding:16px}
h2{font-size:15px;margin:0 0 4px}p{color:#8d99ab;font-size:12px;margin:0 0 14px}
button{background:#1a2330;color:#cfd8e6;border:1px solid #2a3344;border-radius:8px;padding:7px 12px;cursor:pointer;font:inherit}
input,select{background:#0b0f17;color:#e2e7ef;border:1px solid #2a3344;border-radius:8px;padding:7px 9px;font:inherit;width:100%;box-sizing:border-box}
pre{background:#070a10;border:1px solid #1e2633;border-radius:8px;padding:10px;white-space:pre-wrap;word-break:break-all;font-size:12px;color:#b9c5da;max-height:260px;overflow:auto}
.row{display:flex;gap:8px;align-items:center;margin:8px 0}.muted{color:#8d99ab;font-size:12px}</style></head>
<body>${body}<script>window.HarnessPlugin=window.HarnessPlugin||{};<\/script></body></html>`;

export const PLUGIN_MARKET = [
  {
    id: 'market-calculator', name: '计算器工具', version: '1.0', category: '工具',
    description: '给 Agent 注册一个 calculator 工具，可做算术表达式求值。需 tools 权限。',
    permissions: ['tools'],
    html: marketHtml('计算器工具', `<h2>计算器工具</h2><p>安装并启用后，注册 calculator 工具给 Agent。此面板显示调用日志。</p>
<pre id="log">等待调用…</pre>
<script>
(function(){
  var log=document.getElementById('log');
  window.HarnessPlugin.onToolCall=function(name,args){
    if(name!=='calculator') throw new Error('未知工具: '+name);
    var expr=String(args.expr||'');
    var result;
    try { result=Function('"use strict";return ('+expr+')')(); }
    catch(e){ throw new Error('表达式无效: '+e.message); }
    log.textContent='调用: '+expr+'\\n结果: '+result;
    return { expression: expr, result: result };
  };
  window.Harness.tools.register({name:'calculator',description:'Evaluate a math expression and return the numeric result.',parameters:{type:'object',properties:{expr:{type:'string',description:'math expression e.g. 2+3*4'}},required:['expr']}});
})();
<\/script>`)
  },
  {
    id: 'market-notes', name: '快速笔记', version: '1.0', category: '效率',
    description: '带存储的笔记面板，笔记保存在本地。需 storage 权限。',
    permissions: ['storage'],
    html: marketHtml('快速笔记', `<h2>快速笔记</h2><p>内容保存在本地存储，刷新不丢失。</p>
<textarea id="t" rows="8" style="width:100%;background:#0b0f17;color:#e2e7ef;border:1px solid #2a3344;border-radius:8px;padding:9px"></textarea>
<div class="row"><button id="save">保存</button><span class="muted" id="s"></span></div>
<script>
(function(){
  var t=document.getElementById('t'),s=document.getElementById('s');
  window.Harness.storage.get('note').then(function(v){ if(v) t.value=v; });
  document.getElementById('save').onclick=function(){ window.Harness.storage.set('note',t.value).then(function(){s.textContent='已保存';setTimeout(function(){s.textContent='';},1500);}); };
})();
<\/script>`)
  },
  {
    id: 'market-http', name: 'HTTP 请求器', version: '1.0', category: '工具',
    description: '给 Agent 注册 http_get 工具，可发起 GET 请求（CORS 允许时）。需 tools 权限。',
    permissions: ['tools'],
    html: marketHtml('HTTP 请求器', `<h2>HTTP 请求工具</h2><p>注册 http_get 工具，返回状态码与响应文本（最多 4000 字符）。</p>
<pre id="log">等待调用…</pre>
<script>
(function(){
  var log=document.getElementById('log');
  window.HarnessPlugin.onToolCall=async function(name,args){
    if(name!=='http_get') throw new Error('未知工具: '+name);
    var url=String(args.url||''); if(!url) throw new Error('缺少 url');
    var r=await fetch(url); var text=await r.text();
    log.textContent='GET '+url+'\\n状态: '+r.status;
    return { status: r.status, ok: r.ok, body: text.slice(0,4000) };
  };
  window.Harness.tools.register({name:'http_get',description:'HTTP GET a URL and return status and body (CORS permitting).',parameters:{type:'object',properties:{url:{type:'string',description:'absolute URL'}},required:['url']}});
})();
<\/script>`)
  }
];

export async function installFromMarket(id) {
  const item = PLUGIN_MARKET.find(x => x.id === id);
  if (!item) throw new Error('插件不存在');
  const meta = {
    id: 'mkt-' + id + '-' + Date.now().toString(36),
    name: item.name, version: item.version,
    description: item.description,
    permissions: item.permissions || [],
    enabled: false,
    trialSeconds: 30,
    category: item.category,
    fromMarket: id
  };
  await savePlugin(meta, item.html);
  return meta;
}
