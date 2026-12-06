// BrowserPod adapter — a second, independent sandbox (a microVM in the tab).
// Loaded lazily from BrowserPod's own runtime; the page must be cross-origin
// isolated (COOP/COEP), which the root serviceWorker already provides.
// Docs: https://browserpod.io/docs
const RT_URL = 'https://rt.browserpod.io/4.3.1/browserpod.js';

let pod = null;
let booting = null;
let terminal = null;
let queue = Promise.resolve();
const serial = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

const stripAnsi = (s) => String(s)
  .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
  .replace(/\x1b\][^\x07]*\x07/g, '')
  .replace(/\r/g, '');

const shellQuote = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

async function ensure() {
  if (pod) return pod;
  if (booting) return booting;
  if (typeof crossOriginIsolated !== 'undefined' && !crossOriginIsolated) {
    throw new Error('BrowserPod 需要 COOP/COEP 跨源隔离，当前页面未启用');
  }
  booting = (async () => {
    const mod = await import(/* @vite-ignore */ RT_URL);
    const BP = mod.BrowserPod || (mod.default && mod.default.BrowserPod);
    if (!BP) throw new Error('BrowserPod 运行时未暴露 BrowserPod');
    pod = await BP.boot({});
    return pod;
  })().catch((e) => { booting = null; throw e; });
  return booting;
}

async function ensureTerminal() {
  if (terminal) return terminal;
  terminal = await pod.createCustomTerminal({
    cols: 120,
    rows: 40,
    onOutput: (bytes) => {
      if (!terminal || !terminal._collect) return;
      try { terminal._collect(new TextDecoder().decode(bytes)); } catch (e) {}
    }
  });
  return terminal;
}

export const browserpod = {
  get state() { return pod ? 'READY' : booting ? 'BOOTING' : 'CACHE'; },
  async boot() { return ensure(); },
  async exec(cmd) {
    const command = String(cmd || '').trim();
    if (!command) throw new Error('缺少命令');
    await ensure();
    return serial(async () => {
      const term = await ensureTerminal();
      let out = '';
      term._collect = (s) => { out += s; };
      try {
        const code = await pod.run('bash', ['-lc', command], { terminal: term });
        return { exit: code, output: stripAnsi(out).slice(-8000) || '（无输出）' };
      } finally {
        term._collect = null;
      }
    });
  },
  async write(path, text) {
    const p = String(path || '').replace(/^\/+/, '');
    if (!p) throw new Error('缺少文件路径');
    await ensure();
    return serial(async () => {
      const full = '/' + p;
      const dir = full.slice(0, full.lastIndexOf('/')) || '/';
      if (dir && dir !== '/') await pod.createDirectory(dir, { recursive: true });
      const f = await pod.createFile(full, 'utf-8');
      await f.write(String(text == null ? '' : text));
      await f.close();
      return { ok: true, path: full, bytes: String(text || '').length };
    });
  },
  async read(path) {
    const r = await this.exec('cat ' + shellQuote('/' + String(path || '').replace(/^\/+/, '')));
    return { exit: r.exit, text: r.output };
  }
};

const obj = (props, required) => ({ type: 'object', properties: props, required: required || [] });
const S = (description) => ({ type: 'string', description });
const wrap = (fn) => async (a) => {
  try { return await fn(a || {}); }
  catch (e) { return { error: (e && e.message) || String(e) }; }
};

export const browserpodTools = {
  'pod.exec': {
    requiresSandbox: true,
    description: 'Run a shell command in an independent BrowserPod microVM (Node.js, bash, git, npm). Separate from the Linux sandbox. First call boots it.',
    parameters: obj({ cmd: S('shell command') }, ['cmd']),
    run: wrap(a => browserpod.exec(a.cmd))
  },
  'pod.write': {
    requiresSandbox: true,
    description: 'Write a text file into the BrowserPod filesystem (path relative to /).',
    parameters: obj({ path: S('file path, e.g. project/index.js'), text: S('file content') }, ['path', 'text']),
    run: wrap(a => browserpod.write(a.path, a.text))
  },
  'pod.read': {
    requiresSandbox: true,
    description: 'Read a text file from the BrowserPod filesystem.',
    parameters: obj({ path: S('file path relative to /') }, ['path']),
    run: wrap(a => browserpod.read(a.path))
  },
  'pod.install': {
    requiresSandbox: true,
    description: 'Install npm dependencies inside the BrowserPod (runs npm install in the given directory, default /project).',
    parameters: obj({ dir: S('directory (optional, default /project)') }),
    run: wrap(a => browserpod.exec('cd ' + shellQuote(a.dir || '/project') + ' && npm install'))
  }
};
