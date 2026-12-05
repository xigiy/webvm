// Minimal Agent Harness draft.
// Two-tier execution: cache/workspace tools run directly; sandbox tools lazily boot the VM.
import { vm } from './vm-main.js?v=19';
import { zipStore } from './zip.js?v=19';

// --- Tier 0: browser workspace (OPFS) ---------------------------------------
// Every conversation owns an isolated directory: agent-workspace/<sessionId>/
// Tools always operate on the current scope; the UI may browse another scope
// only after the user grants cross-conversation access.
const WS_ROOT = 'agent-workspace';
const cleanScope = (id) => String(id || 'default').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'default';

let scopeId = 'default';
let migrated = false;

// Previous text content per file, captured on overwrite, for diff viewing.
const lastVersions = new Map(); // `${sid}:${path}` -> text

const rootOf = async (create = true) => {
  if (!navigator.storage || !navigator.storage.getDirectory) {
    throw new Error('当前环境不支持 OPFS 工作区（需要 HTTPS 安全上下文）');
  }
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(WS_ROOT, { create });
};
const dirFor = async (sid, create = true) => {
  const root = await rootOf(create);
  return root.getDirectoryHandle(cleanScope(sid || scopeId), { create });
};

const partsOf = (p) => String(p || '').replace(/\\/g, '/').split('/').filter(x => x && x !== '.' && x !== '..');
const joinPath = (a, b) => [...partsOf(a), ...partsOf(b)].join('/');
const baseName = (p) => partsOf(p).pop() || '';
const dirForPath = async (parts, sid, create = true) => {
  let d = await dirFor(sid, create);
  for (const part of parts) d = await d.getDirectoryHandle(part, { create });
  return d;
};
async function writeBlobAt(parts, sid, blob) {
  const base = parts.pop();
  if (!base) throw new Error('缺少文件名');
  const d = await dirForPath(parts, sid, true);
  const f = await d.getFileHandle(base, { create: true });
  const w = await f.createWritable();
  await w.write(blob);
  await w.close();
}
async function copyDirHandle(srcHandle, dstParts, sid) {
  await dirForPath(dstParts, sid, true);
  for await (const [n, h] of srcHandle.entries()) {
    if (h.kind === 'file') {
      await writeBlobAt([...dstParts, n], sid, await h.getFile());
    } else {
      await copyDirHandle(h, [...dstParts, n], sid);
    }
  }
}

export const workspace = {
  get scope() { return scopeId; },
  async setScope(id) {
    const next = cleanScope(id);
    if (!migrated) {
      migrated = true;
      try {
        const root = await rootOf(true);
        const legacy = [];
        for await (const [n, h] of root.entries()) if (h.kind === 'file') legacy.push(n);
        if (legacy.length) {
          const d = await root.getDirectoryHandle(next, { create: true });
          for (const n of legacy) {
            const f = await root.getFileHandle(n);
            const file = await f.getFile();
            const w = await d.getFileHandle(n, { create: true });
            const ws = await w.createWritable();
            await ws.write(file);
            await ws.close();
            try { await root.removeEntry(n); } catch (e) {}
          }
        }
        // Older builds wrote everything into a shared "default" folder.
        if (next !== 'default') {
          let def = null;
          try { def = await root.getDirectoryHandle('default', { create: false }); } catch (e) {}
          if (def) {
            const target = await root.getDirectoryHandle(next, { create: true });
            let empty = true;
            for await (const _ of target.entries()) { empty = false; break; }
            if (empty) await copyDirHandle(def, [], next);
          }
        }
      } catch (e) {}
    }
    scopeId = next;
    return scopeId;
  },
  async _dir(create = true, sid = scopeId) { return dirFor(sid, create); },
  async scopes() {
    const root = await rootOf(true);
    const out = [];
    for await (const [n, h] of root.entries()) if (h.kind === 'directory') out.push(n);
    return out;
  },
  async write(name, text, sid) {
    const parts = partsOf(name);
    if (!parts.length) throw new Error('缺少文件名');
    const base = parts.pop();
    const d = await dirForPath(parts, sid, true);
    const norm = partsOf(name).join('/');
    try {
      const old = await d.getFileHandle(base);
      lastVersions.set(cleanScope(sid || scopeId) + ':' + norm, await (await old.getFile()).text());
    } catch (e) { /* new file, nothing to diff */ }
    const f = await d.getFileHandle(base, { create: true });
    const w = await f.createWritable();
    await w.write(text);
    await w.close();
    return { name: norm, bytes: text.length };
  },
  lastVersion(name, sid) {
    const key = cleanScope(sid || scopeId) + ':' + partsOf(name).join('/');
    return lastVersions.has(key) ? lastVersions.get(key) : null;
  },
  async writeBlob(name, blob, sid) {
    const parts = partsOf(name);
    if (!parts.length) throw new Error('缺少文件名');
    const base = parts.pop();
    await writeBlobAt([...parts, base], sid, blob);
    return { name: partsOf(name).join('/'), bytes: blob.size };
  },
  async read(name, sid) {
    const parts = partsOf(name);
    const base = parts.pop();
    if (!base) throw new Error('缺少文件名');
    const d = await dirForPath(parts, sid, false);
    const f = await d.getFileHandle(base);
    return { name: partsOf(name).join('/'), text: await (await f.getFile()).text() };
  },
  async file(name, sid) {
    const parts = partsOf(name);
    const base = parts.pop();
    if (!base) throw new Error('缺少文件名');
    const d = await dirForPath(parts, sid, false);
    const f = await d.getFileHandle(base);
    return f.getFile();
  },
  async list(dir = '', sid) {
    let d;
    try { d = await dirForPath(partsOf(dir), sid, false); }
    catch (e) { return []; }
    const out = [];
    for await (const [n, h] of d.entries()) {
      const path = joinPath(dir, n);
      if (h.kind === 'directory') {
        out.push({ name: n, path, kind: 'dir', size: 0 });
      } else {
        let size = 0;
        try { size = (await h.getFile()).size; } catch (e) {}
        out.push({ name: n, path, kind: 'file', size });
      }
    }
    out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1));
    return out;
  },
  async listAll(dir = '', sid) {
    const out = [];
    const walk = async (handle, prefix) => {
      for await (const [n, h] of handle.entries()) {
        const path = prefix ? prefix + '/' + n : n;
        if (h.kind === 'directory') {
          out.push({ name: n, path, kind: 'dir', size: 0 });
          await walk(h, path);
        } else {
          let size = 0;
          try { size = (await h.getFile()).size; } catch (e) {}
          out.push({ name: n, path, kind: 'file', size });
        }
      }
    };
    try { await walk(await dirForPath(partsOf(dir), sid, false), partsOf(dir).join('/')); }
    catch (e) { return []; }
    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  },
  async mkdir(dir, sid) {
    const parts = partsOf(dir);
    if (!parts.length) throw new Error('缺少文件夹名');
    await dirForPath(parts, sid, true);
    return { ok: true, path: parts.join('/'), kind: 'dir' };
  },
  async remove(name, sid) {
    const parts = partsOf(name);
    const base = parts.pop();
    if (!base) throw new Error('缺少文件名');
    const d = await dirForPath(parts, sid, false);
    try { await d.removeEntry(base); }
    catch (e) { await d.removeEntry(base, { recursive: true }); }
    return { ok: true, name: partsOf(name).join('/') };
  },
  async rename(oldName, newName, sid) {
    const src = partsOf(oldName);
    const dst = partsOf(newName);
    if (!src.length || !dst.length) throw new Error('缺少文件名');
    const sBase = src.pop();
    const sDir = await dirForPath(src, sid, false);
    let srcHandle = null;
    try { srcHandle = await sDir.getFileHandle(sBase); } catch (e) {}
    if (srcHandle) {
      await writeBlobAt(dst, sid, await srcHandle.getFile());
    } else {
      const dh = await sDir.getDirectoryHandle(sBase);
      await copyDirHandle(dh, dst, sid);
    }
    try { await sDir.removeEntry(sBase, { recursive: true }); } catch (e) {}
    return { ok: true, name: dst.join('/'), from: src.join('/') };
  },
  // Full snapshot of the workspace (binary safe). Used for step-level undo.
  async snapshot(sid) {
    const d = await this._dir(true, sid);
    const out = [];
    const walk = async (handle, prefix) => {
      for await (const [n, h] of handle.entries()) {
        const path = prefix ? prefix + '/' + n : n;
        if (h.kind === 'file') {
          out.push({ path, kind: 'file', data: await (await h.getFile()).arrayBuffer() });
        } else {
          out.push({ path, kind: 'dir' });
          await walk(h, path);
        }
      }
    };
    await walk(d, '');
    return out;
  },
  async restore(files, sid) {
    const d = await this._dir(true, sid);
    const drop = [];
    for await (const [n] of d.entries()) drop.push(n);
    for (const n of drop) {
      try { await d.removeEntry(n, { recursive: true }); } catch (e) {}
    }
    const norm = (files || []).map(f => ({ path: f.path || f.name, kind: f.kind || 'file', data: f.data }));
    for (const f of norm.filter(x => x.kind === 'dir').sort((a, b) => a.path.length - b.path.length)) {
      await dirForPath(partsOf(f.path), sid, true);
    }
    for (const f of norm.filter(x => x.kind === 'file')) {
      await writeBlobAt(partsOf(f.path), sid, new Blob([f.data]));
    }
    return { restored: norm.length };
  },
  // Zip a folder (recursively) and return a downloadable blob.
  async zipDir(dir = '', sid) {
    const items = await this.listAll(dir, sid);
    const prefix = partsOf(dir).join('/');
    const entries = {};
    for (const it of items) {
      if (it.kind !== 'file') continue;
      const blob = await this.file(it.path, sid);
      const rel = prefix && it.path.startsWith(prefix + '/') ? it.path.slice(prefix.length + 1) : it.path;
      entries[rel] = new Uint8Array(await blob.arrayBuffer());
    }
    const base = partsOf(dir).pop() || cleanScope(sid || scopeId);
    return { name: base + '.zip', blob: zipStore(entries), files: Object.keys(entries).length };
  }
};

// --- Tier 1: sandbox (lazy) -------------------------------------------------
export const sandbox = {
  state: 'CACHE',
  async ensure() {
    await vm.boot();
    this.state = 'READY';
    return vm;
  },
  async exec(cmd) {
    await this.ensure();
    const r = await vm.execCapture(cmd);
    return { cmd, exit: r.status, output: (r.output || '').slice(-4000) };
  },
  async list() {
    await this.ensure();
    const r = await vm.execCapture('ls -la /data 2>&1');
    return { exit: r.status, output: r.output || '' };
  },
  async hydrate(name, sid) {
    const { text } = await workspace.read(name, sid);
    await this.ensure();
    const base = name.split('/').pop();
    await vm.hydrate(base, text);
    return { name: base, bytes: text.length };
  },
  async pull(name, sid) {
    await this.ensure();
    const safe = String(name).replace(/[^A-Za-z0-9._\/-]/g, '');
    const r = await vm.execCapture('base64 /data/' + "'" + safe + "'" + ' 2>/dev/null | tr -d "\\n"');
    const b64 = (r.output || '').trim();
    if (!b64) return { error: '无法读取 /data/' + safe + '（文件不存在或为空）' };
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes]);
    await workspace.writeBlob(safe.split('/').pop(), blob, sid);
    return { name: safe.split('/').pop(), bytes: blob.size };
  }
};

const obj = (props, required) => ({ type: 'object', properties: props, required: required || [] });
const S = (description) => ({ type: 'string', description });

// --- Tool registry ----------------------------------------------------------
export const tools = {
  'fs.write': {
    requiresSandbox: false,
    description: 'Write a text file into the browser workspace. Paths may contain folders, e.g. src/app.js.',
    parameters: obj({ name: S('file path'), text: S('file content') }, ['name', 'text']),
    run: a => workspace.write(a.name, a.text, a.__scope)
  },
  'fs.read': {
    requiresSandbox: false,
    description: 'Read a text file from the browser workspace.',
    parameters: obj({ name: S('file path') }, ['name']),
    run: a => workspace.read(a.name, a.__scope)
  },
  'fs.list': {
    requiresSandbox: false,
    description: 'List files and folders in the browser workspace. Pass an optional folder path.',
    parameters: obj({ dir: S('folder path (optional)') }),
    run: a => workspace.list(a.dir || '', a.__scope)
  },
  'fs.mkdir': {
    requiresSandbox: false,
    description: 'Create a folder (including parents) in the browser workspace.',
    parameters: obj({ dir: S('folder path') }, ['dir']),
    run: a => workspace.mkdir(a.dir, a.__scope)
  },
  'fs.delete': {
    requiresSandbox: false,
    description: 'Delete a file or folder (recursively) from the browser workspace.',
    parameters: obj({ name: S('file or folder path') }, ['name']),
    run: a => workspace.remove(a.name, a.__scope)
  },
  'sandbox.hydrate': {
    requiresSandbox: true,
    description: 'Copy a workspace file into the Linux sandbox under /data (boots the sandbox if needed).',
    parameters: obj({ name: S('file name') }, ['name']),
    run: a => sandbox.hydrate(a.name, a.__scope)
  },
  'sandbox.exec': {
    requiresSandbox: true,
    description: 'Run a shell command inside the Linux sandbox and return its output and exit code.',
    parameters: obj({ cmd: S('shell command') }, ['cmd']),
    run: a => sandbox.exec(a.cmd)
  },
  'sandbox.list': {
    requiresSandbox: true,
    description: 'List files in /data inside the Linux sandbox.',
    parameters: obj({}),
    run: () => sandbox.list()
  }
};

// --- Loop -------------------------------------------------------------------
export class Harness {
  constructor({ model, maxSteps = 8, onEvent = () => {}, history = [], approve = null, signal = null, onStep = null, scope = null, registry = tools }) {
    this.model = model;
    this.scope = scope;
    this.maxSteps = maxSteps;
    this.onEvent = onEvent;
    this.history = history;
    this.approve = approve;
    this.signal = signal;
    this.onStep = onStep;
    this.registry = registry;
  }

  _aborted() {
    if (this.signal && this.signal.aborted) throw new DOMException('已停止', 'AbortError');
  }

  async run(task) {
    const messages = [...this.history, { role: 'user', content: task }];
    const stats = { tokens: 0, prompt: 0, completion: 0, steps: 0, ms: 0, toolCalls: 0, runs: 1 };
    const t0 = performance.now();
    for (let i = 0; i < this.maxSteps; i++) {
      this._aborted();
      this.onEvent({ type: 'step', n: i + 1 });
      if (this.onStep) await this.onStep(i + 1, messages);
      this._aborted();
      const action = await this.model.next(messages, this.registry, this.signal, (kind, text) => {
        this.onEvent({ type: kind === 'thinking' ? 'thinking-delta' : 'assistant-delta', content: text });
      });
      stats.steps++;
      if (!action) { stats.ms = Math.round(performance.now() - t0); return { done: true, result: '(no action)', messages, stats }; }
      if (action.usage) {
        stats.prompt += action.usage.prompt_tokens || 0;
        stats.completion += action.usage.completion_tokens || 0;
        if (action.usage.total_tokens) stats.tokens += action.usage.total_tokens;
        else stats.tokens += (action.usage.prompt_tokens || 0) + (action.usage.completion_tokens || 0);
      }
      if (action.thinking) this.onEvent({ type: 'thinking', content: action.thinking });
      if (action.type === 'final') {
        stats.ms = Math.round(performance.now() - t0);
        return { done: true, result: action.content, messages, stats };
      }
      const tool = this.registry[action.tool];
      if (!tool) {
        messages.push({ role: 'tool', name: action.tool, content: 'unknown tool' });
        continue;
      }
      const callId = action.callId || ('call_' + i);
      this.onEvent({ type: 'tool-start', tool: action.tool, args: action.args, requiresSandbox: tool.requiresSandbox });
      messages.push({ role: 'assistant', toolCall: { id: callId, name: action.tool, args: action.args || {} } });
      let result;
      let approved = true;
      if (this.approve) {
        try { approved = await this.approve(action.tool, action.args || {}); } catch (e) { approved = false; }
      }
      if (!approved) {
        result = { denied: true, message: '用户拒绝了本次工具调用' };
        this.onEvent({ type: 'tool-denied', tool: action.tool });
      } else {
        try {
          const runArgs = { ...(action.args || {}) };
          if (this.scope) runArgs.__scope = this.scope;
          result = await tool.run(runArgs, this.signal);
        }
        catch (e) { result = { error: (e && e.message) || String(e) }; }
        stats.toolCalls++;
        this.onEvent({ type: 'tool-end', tool: action.tool, result });
      }
      messages.push({ role: 'tool', tool_call_id: callId, name: action.tool, content: JSON.stringify(result) });
    }
    stats.ms = Math.round(performance.now() - t0);
    return { done: false, result: '(max steps)', messages, stats };
  }
}

// --- Scripted model (runs without any API key) ------------------------------
export function scriptedPlan() {
  return [
    { type: 'tool', tool: 'fs.write', args: { name: 'hello.txt', text: 'hello from agent @ ' + new Date().toISOString() } },
    { type: 'tool', tool: 'sandbox.hydrate', args: { name: 'hello.txt' } },
    { type: 'tool', tool: 'sandbox.exec', args: { cmd: 'cat /data/hello.txt && echo sandbox-ok > /tmp/agent-out.txt' } },
    { type: 'final', content: '完成：缓存写入 → 沙箱执行。' }
  ];
}

export class ScriptedModel {
  constructor(plan) { this.plan = plan; this.i = 0; }
  async next() { return this.plan[this.i++]; }
}
