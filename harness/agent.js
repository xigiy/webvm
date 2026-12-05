// Minimal Agent Harness draft.
// Two-tier execution: cache/workspace tools run directly; sandbox tools lazily boot the VM.
import { vm } from './vm-main.js?v=17';

// --- Tier 0: browser workspace (OPFS) ---------------------------------------
// Every conversation owns an isolated directory: agent-workspace/<sessionId>/
// Tools always operate on the current scope; the UI may browse another scope
// only after the user grants cross-conversation access.
const WS_ROOT = 'agent-workspace';
const cleanScope = (id) => String(id || 'default').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'default';

let scopeId = 'default';
let migrated = false;

const rootOf = async (create = true) => {
  if (!navigator.storage || !navigator.storage.getDirectory) {
    throw new Error('当前环境不支持 OPFS 工作区（需要 HTTPS 安全上下文）');
  }
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(WS_ROOT, { create });
};
const dirFor = async (sid, create = true) => {
  const root = await rootOf(create);
  return root.getDirectoryHandle(cleanScope(sid), { create });
};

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
    const d = await this._dir(true, sid);
    const f = await d.getFileHandle(name, { create: true });
    const w = await f.createWritable();
    await w.write(text);
    await w.close();
    return { name, bytes: text.length };
  },
  async writeBlob(name, blob, sid) {
    const d = await this._dir(true, sid);
    const f = await d.getFileHandle(name, { create: true });
    const w = await f.createWritable();
    await w.write(blob);
    await w.close();
    return { name, bytes: blob.size };
  },
  async read(name, sid) {
    const d = await this._dir(true, sid);
    const f = await d.getFileHandle(name);
    return { name, text: await (await f.getFile()).text() };
  },
  async file(name, sid) {
    const d = await this._dir(true, sid);
    const f = await d.getFileHandle(name);
    return f.getFile();
  },
  async list(sid) {
    const d = await this._dir(true, sid);
    const out = [];
    for await (const [n, h] of d.entries()) {
      if (h.kind !== 'file') continue;
      let size = 0;
      try { size = (await h.getFile()).size; } catch (e) {}
      out.push({ name: n, size });
    }
    out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  },
  async remove(name, sid) {
    const d = await this._dir(true, sid);
    await d.removeEntry(name);
    return { ok: true, name };
  },
  async rename(oldName, newName, sid) {
    const d = await this._dir(true, sid);
    const f = await d.getFileHandle(oldName);
    const blob = await f.getFile();
    const nf = await d.getFileHandle(newName, { create: true });
    const w = await nf.createWritable();
    await w.write(blob);
    await w.close();
    await d.removeEntry(oldName);
    return { ok: true, name: newName, from: oldName };
  },
  // Full snapshot of the workspace (binary safe). Used for step-level undo.
  async snapshot() {
    const d = await this._dir();
    const out = [];
    for await (const [n, h] of d.entries()) {
      if (h.kind !== 'file') continue;
      const f = await h.getFile();
      out.push({ name: n, data: await f.arrayBuffer() });
    }
    return out;
  },
  async restore(files) {
    const d = await this._dir();
    const keep = new Set((files || []).map(f => f.name));
    const drop = [];
    for await (const [n, h] of d.entries()) {
      if (h.kind === 'file' && !keep.has(n)) drop.push(n);
    }
    for (const n of drop) {
      try { await d.removeEntry(n); } catch (e) {}
    }
    for (const f of files || []) {
      const fh = await d.getFileHandle(f.name, { create: true });
      const w = await fh.createWritable();
      await w.write(new Blob([f.data]));
      await w.close();
    }
    return { restored: (files || []).length };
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
  async hydrate(name) {
    const { text } = await workspace.read(name);
    await this.ensure();
    await vm.hydrate(name, text);
    return { name, bytes: text.length };
  },
  async pull(name) {
    await this.ensure();
    const safe = String(name).replace(/[^A-Za-z0-9._\/-]/g, '');
    const r = await vm.execCapture('base64 /data/' + "'" + safe + "'" + ' 2>/dev/null | tr -d "\\n"');
    const b64 = (r.output || '').trim();
    if (!b64) return { error: '无法读取 /data/' + safe + '（文件不存在或为空）' };
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes]);
    await workspace.writeBlob(safe.split('/').pop(), blob);
    return { name: safe.split('/').pop(), bytes: blob.size };
  }
};

const obj = (props, required) => ({ type: 'object', properties: props, required: required || [] });
const S = (description) => ({ type: 'string', description });

// --- Tool registry ----------------------------------------------------------
export const tools = {
  'fs.write': {
    requiresSandbox: false,
    description: 'Write a text file into the browser workspace (OPFS).',
    parameters: obj({ name: S('file name'), text: S('file content') }, ['name', 'text']),
    run: a => workspace.write(a.name, a.text)
  },
  'fs.read': {
    requiresSandbox: false,
    description: 'Read a text file from the browser workspace.',
    parameters: obj({ name: S('file name') }, ['name']),
    run: a => workspace.read(a.name)
  },
  'fs.list': {
    requiresSandbox: false,
    description: 'List files in the browser workspace.',
    parameters: obj({}),
    run: () => workspace.list()
  },
  'fs.delete': {
    requiresSandbox: false,
    description: 'Delete a file from the browser workspace.',
    parameters: obj({ name: S('file name') }, ['name']),
    run: a => workspace.remove(a.name)
  },
  'sandbox.hydrate': {
    requiresSandbox: true,
    description: 'Copy a workspace file into the Linux sandbox under /data (boots the sandbox if needed).',
    parameters: obj({ name: S('file name') }, ['name']),
    run: a => sandbox.hydrate(a.name)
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
  constructor({ model, maxSteps = 8, onEvent = () => {}, history = [], approve = null, signal = null, onStep = null }) {
    this.model = model;
    this.maxSteps = maxSteps;
    this.onEvent = onEvent;
    this.history = history;
    this.approve = approve;
    this.signal = signal;
    this.onStep = onStep;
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
      const action = await this.model.next(messages, tools, this.signal, (kind, text) => {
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
      const tool = tools[action.tool];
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
        try { result = await tool.run(action.args || {}, this.signal); }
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
