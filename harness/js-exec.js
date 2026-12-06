// js.exec — run AI-written JavaScript in an isolated Web Worker.
// NOT a Linux sandbox: runs directly with native fetch() so the agent can do
// lightweight network/data tasks without booting a VM. Worker + hard timeout
// keep it bounded.

const DEFAULT_TIMEOUT = 20000;
const MAX_TIMEOUT = 60000;

export function executeJs(code, { timeoutMs = DEFAULT_TIMEOUT, signal } = {}) {
  return new Promise((resolve) => {
    let worker;
    try {
      const base = (typeof location !== 'undefined' && location.href) || 'https://localhost/';
      worker = new Worker(new URL('js-worker.js', base));
    } catch (e) {
      resolve({ ok: false, error: '无法创建 Worker：' + ((e && e.message) || String(e)) });
      return;
    }
    const timeout = Math.max(1, Math.min(MAX_TIMEOUT, Number(timeoutMs) || DEFAULT_TIMEOUT));
    const id = Math.random().toString(36).slice(2);
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { worker.terminate(); } catch (e) {}
      resolve(value);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, error: '执行超时（' + timeout + 'ms），Worker 已终止', timedOut: true });
    }, timeout);
    worker.onmessage = (e) => {
      const d = e.data || {};
      if (d.id !== id) return;
      finish({
        ok: !!d.ok,
        output: String(d.output || ''),
        result: String(d.result || ''),
        error: d.error ? String(d.error).slice(0, 2000) : null
      });
    };
    worker.onerror = (e) => finish({ ok: false, error: 'Worker 错误：' + String(e.message || e) });
    if (signal) {
      if (signal.aborted) { finish({ ok: false, error: '已停止', aborted: true }); return; }
      signal.addEventListener('abort', () => finish({ ok: false, error: '已停止', aborted: true }), { once: true });
    }
    const baseUrl = (typeof location !== 'undefined' && location.href) || '';
    worker.postMessage({ code: String(code || ''), id, baseUrl });
  });
}

export const jsTools = {
  'js.exec': {
    requiresSandbox: false,
    description: 'Execute JavaScript in an isolated Web Worker (NOT a Linux sandbox). Native fetch() is available for network requests (relative URLs resolved against the app). Use console.log for output; the last expression/return value is also captured. Good for lightweight API calls, data parsing, JSON work without booting the VM. No DOM access.',
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', description: 'JavaScript async function body. Use fetch(...) and console.log(...). Example: const r = await fetch("https://example.com"); console.log(r.status); return await r.text();' },
        timeoutMs: { type: 'number', description: 'timeout in ms (default 20000, max 60000)' }
      },
      required: ['code']
    },
    run: async (a, signal) => {
      const code = String((a && a.code) || '');
      if (!code.trim()) return { ok: false, error: '代码为空' };
      return await executeJs(code, { timeoutMs: a.timeoutMs, signal });
    }
  }
};
