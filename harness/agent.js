// Minimal Agent Harness draft.
// Two-tier execution: cache/workspace tools run directly; sandbox tools lazily boot the VM.
import { vm } from './vm-main.js?v=14';

// --- Tier 0: browser workspace (OPFS) ---------------------------------------
export const workspace = {
  async _dir(create = true) {
    const root = await navigator.storage.getDirectory();
    return root.getDirectoryHandle('agent-workspace', { create });
  },
  async write(name, text) {
    const d = await this._dir();
    const f = await d.getFileHandle(name, { create: true });
    const w = await f.createWritable();
    await w.write(text);
    await w.close();
    return { name, bytes: text.length };
  },
  async read(name) {
    const d = await this._dir();
    const f = await d.getFileHandle(name);
    return { name, text: await (await f.getFile()).text() };
  },
  async list() {
    const d = await this._dir();
    const out = [];
    for await (const [n] of d.entries()) out.push(n);
    return out;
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
    return { cmd, exit: r.status, output: (r.output || '').slice(-2000) };
  },
  async hydrate(name) {
    const { text } = await workspace.read(name);
    await this.ensure();
    await vm.hydrate(name, text);
    return { name, bytes: text.length };
  }
};

// --- Tool registry ----------------------------------------------------------
export const tools = {
  'fs.write': { requiresSandbox: false, run: a => workspace.write(a.name, a.text) },
  'fs.read': { requiresSandbox: false, run: a => workspace.read(a.name) },
  'fs.list': { requiresSandbox: false, run: () => workspace.list() },
  'sandbox.hydrate': { requiresSandbox: true, run: a => sandbox.hydrate(a.name) },
  'sandbox.exec': { requiresSandbox: true, run: a => sandbox.exec(a.cmd) }
};

// --- Loop -------------------------------------------------------------------
export class Harness {
  constructor({ model, maxSteps = 8, onEvent = () => {}, history = [] }) {
    this.model = model;
    this.maxSteps = maxSteps;
    this.onEvent = onEvent;
    this.history = history;
  }

  async run(task) {
    const messages = [...this.history, { role: 'user', content: task }];
    for (let i = 0; i < this.maxSteps; i++) {
      const action = await this.model.next(messages, tools);
      if (!action) return { done: true, result: '(no action)', messages };
      if (action.thinking) this.onEvent({ type: 'thinking', content: action.thinking });
      if (action.type === 'final') return { done: true, result: action.content, messages };
      const tool = tools[action.tool];
      if (!tool) {
        messages.push({ role: 'tool', name: action.tool, content: 'unknown tool' });
        continue;
      }
      const callId = action.callId || ('call_' + i);
      this.onEvent({ type: 'tool-start', tool: action.tool, args: action.args, requiresSandbox: tool.requiresSandbox });
      messages.push({ role: 'assistant', toolCall: { id: callId, name: action.tool, args: action.args || {} } });
      let result;
      try { result = await tool.run(action.args || {}); }
      catch (e) { result = { error: (e && e.message) || String(e) }; }
      this.onEvent({ type: 'tool-end', tool: action.tool, result });
      messages.push({ role: 'tool', tool_call_id: callId, name: action.tool, content: JSON.stringify(result) });
    }
    return { done: false, result: '(max steps)', messages };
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
