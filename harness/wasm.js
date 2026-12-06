// Lightweight in-browser runtimes. All assets are vendored under harness/vendor
// (downloaded to the repo, no CDN at runtime). CDN URLs are kept only as a
// fallback for hosts that do not copy the vendor directory.
// Everything is lazy: nothing is downloaded until the first run.

const LOCAL = new URL('./vendor/', import.meta.url).href;
const CDN_ROOT = 'https://cdn.jsdelivr.net/';

const LOCAL_FILES = {
  sqljs: LOCAL + 'sqljs/sql-wasm.js',
  fengari: LOCAL + 'fengari/fengari-web.js',
  pyodide: LOCAL + 'pyodide/pyodide.js'
};
const CDN_FILES = {
  sqljs: CDN_ROOT + 'npm/sql.js@1.10.3/dist/sql-wasm.js',
  fengari: CDN_ROOT + 'npm/fengari-web@0.1.4/dist/fengari-web.js',
  pyodide: CDN_ROOT + 'pyodide/v0.26.2/full/pyodide.js'
};
const LOCAL_DIRS = {
  sqljs: LOCAL + 'sqljs/',
  pyodide: LOCAL + 'pyodide/'
};
const CDN_DIRS = {
  sqljs: CDN_ROOT + 'npm/sql.js@1.10.3/dist/',
  pyodide: CDN_ROOT + 'pyodide/v0.26.2/full/'
};

// Which origin actually worked, so locateFile/indexURL use the same one.
const useLocal = { sqljs: true, fengari: true, pyodide: true };

const loaded = new Map();
function injectScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { s.remove(); reject(new Error('脚本加载失败：' + src)); };
    document.head.appendChild(s);
  });
}
async function loadScript(key, check) {
  if (loaded.has(key)) return loaded.get(key);
  const p = (async () => {
    const urls = useLocal[key] ? [LOCAL_FILES[key], CDN_FILES[key]] : [CDN_FILES[key]];
    let last = null;
    for (let i = 0; i < urls.length; i++) {
      try {
        await injectScript(urls[i]);
        useLocal[key] = urls[i].startsWith(LOCAL);
        if (check && !check()) throw new Error('脚本已加载但未暴露预期接口');
        return;
      } catch (e) {
        last = e;
        // Local asset failed (e.g. vendor not deployed): fall through to CDN.
      }
    }
    throw last || new Error('脚本加载失败：' + key);
  })().catch((e) => { loaded.delete(key); throw e; });
  loaded.set(key, p);
  return p;
}
const dirFor = (key) => (useLocal[key] ? LOCAL_DIRS[key] : CDN_DIRS[key]);

let sqlPromise = null;
async function getSql() {
  if (!sqlPromise) {
    sqlPromise = (async () => {
      await loadScript('sqljs', () => !!window.initSqlJs);
      if (!window.initSqlJs) throw new Error('sql.js 未正确加载');
      return window.initSqlJs({ locateFile: (f) => dirFor('sqljs') + f });
    })().catch((e) => { sqlPromise = null; throw e; });
  }
  return sqlPromise;
}

let pyPromise = null;
const errMsg = (e) => (e && e.message) || String(e);

async function loadPyodideAt(useLocalDir, onStatus) {
  const script = useLocalDir ? LOCAL_FILES.pyodide : CDN_FILES.pyodide;
  if (onStatus) onStatus(useLocalDir ? '加载 Pyodide（本地，约 14MB，仅首次）…' : '从 CDN 加载 Pyodide…');
  await injectScript(script);
  if (!window.loadPyodide) throw new Error('pyodide.js 已加载但未暴露 loadPyodide');
  const indexURL = useLocalDir ? LOCAL_DIRS.pyodide : CDN_DIRS.pyodide;
  const py = await window.loadPyodide({ indexURL });
  if (onStatus) onStatus('Pyodide ' + (py.version || '') + ' 就绪');
  return py;
}

async function getPyodide(onStatus) {
  if (!pyPromise) {
    pyPromise = (async () => {
      try {
        return await loadPyodideAt(true, onStatus);
      } catch (e1) {
        // Local vendor files may be missing/partial on some hosts: retry CDN.
        if (onStatus) onStatus('本地 Pyodide 失败，改用 CDN…（' + errMsg(e1) + '）');
        try {
          return await loadPyodideAt(false, onStatus);
        } catch (e2) {
          throw new Error('Pyodide 加载失败。本地：' + errMsg(e1) + '；CDN：' + errMsg(e2));
        }
      }
    })().catch((e) => { pyPromise = null; throw e; });
  }
  return pyPromise;
}

const fmtSql = (res) => {
  if (!res || !res.length) return '（无结果集 / 语句执行成功）';
  return res.map((r) => {
    const head = r.columns.join(' | ');
    const line = r.columns.map(() => '---').join(' | ');
    const rows = r.values.map((v) => v.map((x) => (x === null ? 'NULL' : String(x))).join(' | '));
    return [head, line, ...rows].join('\n');
  }).join('\n\n');
};

export const wasm = {
  async sqlite(code) {
    const SQL = await getSql();
    const db = new SQL.Database();
    try {
      const res = db.exec(String(code || ''));
      return { ok: true, output: fmtSql(res) };
    } finally {
      try { db.close(); } catch (e) {}
    }
  },

  async lua(code, onStatus) {
    if (onStatus) onStatus('加载 Lua (Fengari)…');
    await loadScript('fengari', () => !!(window.fengari && window.fengari.lua));
    const F = window.fengari;
    if (!F || !F.lua) throw new Error('Fengari 未正确加载');
    let out = '';
    const { lua, lauxlib } = F;
    const toLua = F.to_luastring || ((s) => new TextEncoder().encode(s));
    const toJs = F.to_jsstring || ((u) => new TextDecoder().decode(u));
    const L = lauxlib.luaL_newstate();
    const openlibs = (F.lualib && F.lualib.luaL_openlibs) || lauxlib.luaL_openlibs || lua.luaL_openlibs;
    if (!openlibs) throw new Error('Lua 标准库缺失（Fengari 版本不兼容）');
    openlibs(L);
    const prelude = [
      '__out = {}',
      'print = function(...)',
      '  local t = {...}',
      '  local o = {}',
      '  for i = 1, #t do o[i] = tostring(t[i]) end',
      "  __out[#__out + 1] = table.concat(o, '\\t')",
      'end'
    ].join('\n');
    const readOut = () => {
      lua.lua_getglobal(L, toLua('__out'));
      if (lua.lua_type(L, -1) !== lua.LUA_TTABLE) { lua.lua_pop(L, 1); return ''; }
      const len = lua.lua_rawlen ? lua.lua_rawlen(L, -1) : lua.lua_objlen(L, -1);
      const lines = [];
      for (let i = 1; i <= len; i++) {
        lua.lua_rawgeti(L, -1, i);
        const s = lua.lua_tostring(L, -1);
        lines.push(s ? toJs(s) : '');
        lua.lua_pop(L, 1);
      }
      lua.lua_pop(L, 1);
      return lines.join('\n');
    };
    const run = (src) => {
      const rc = lauxlib.luaL_loadstring(L, toLua(src));
      if (rc !== lua.LUA_OK) return { err: toJs(lua.lua_tostring(L, -1)) };
      const rc2 = lua.lua_pcall(L, 0, 0, 0);
      if (rc2 !== lua.LUA_OK) return { err: toJs(lua.lua_tostring(L, -1)) };
      return { ok: true };
    };
    try {
      let r = run(prelude);
      if (r.err) throw new Error(r.err);
      r = run(String(code || ''));
      if (r.err) throw new Error(r.err);
      out = readOut();
      return { ok: true, output: out || '（无输出）' };
    } finally {
      try { lua.lua_close(L); } catch (e) {}
    }
  },

  async python(code, onStatus) {
    const py = await getPyodide(onStatus);
    let out = '';
    py.setStdout({ batched: (s) => { out += s + '\n'; } });
    py.setStderr({ batched: (s) => { out += s + '\n'; } });
    try {
      // Auto-load common third-party packages (numpy, pandas, ...) when imported.
      // Downloads on demand from the same index as Pyodide itself.
      if (typeof py.loadPackagesFromImports === 'function') {
        try { await py.loadPackagesFromImports(String(code || '')); }
        catch (e) { /* the run below will surface an import error */ }
      }
      const ret = await py.runPythonAsync(String(code || ''));
      const tail = ret === undefined || ret === null ? '' : '\n=> ' + String(ret);
      return { ok: true, output: (out || '（无输出）') + tail };
    } finally {
      try { py.setStdout({ batched: () => {} }); } catch (e) {}
      try { py.setStderr({ batched: () => {} }); } catch (e) {}
    }
  }
};

const codeParam = {
  type: 'object',
  properties: { code: { type: 'string', description: 'SQL / Lua / Python source to execute' } },
  required: ['code']
};
const wrap = (fn) => async (args) => {
  try { return await fn(String((args && args.code) || '')); }
  catch (e) { return { error: (e && e.message) || String(e) }; }
};

export const wasmTools = {
  'wasm.sqlite': {
    requiresSandbox: false,
    description: 'Run SQL statements in an in-browser SQLite (sql.js). Each call uses a fresh in-memory database. Returns result rows as text.',
    parameters: codeParam,
    run: wrap((code) => wasm.sqlite(code))
  },
  'wasm.lua': {
    requiresSandbox: false,
    description: 'Run Lua 5.3 code in the browser (Fengari). print() output is returned.',
    parameters: codeParam,
    run: wrap((code) => wasm.lua(code))
  },
  'wasm.python': {
    requiresSandbox: false,
    description: 'Run Python code in the browser (Pyodide/WASM). Slow on first call while it downloads. print() output is returned.',
    parameters: codeParam,
    run: wrap((code) => wasm.python(code))
  }
};
