// Code editor backed by CodeMirror 5, loaded on demand from a CDN.
// Falls back to the plain textarea in agent.html when the library cannot load.

const BASE = 'https://cdn.jsdelivr.net/npm/codemirror@5.65.16/';

const MODE_BY_EXT = {
  html: 'htmlmixed', htm: 'htmlmixed', xhtml: 'htmlmixed',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'javascript', tsx: 'javascript', json: 'javascript',
  css: 'css', scss: 'css', less: 'css',
  md: 'markdown', markdown: 'markdown',
  py: 'python', pyw: 'python',
  sql: 'sql',
  lua: 'lua',
  xml: 'xml', svg: 'xml',
  sh: 'shell', bash: 'shell'
};

const MODE_FILES = {
  htmlmixed: ['mode/xml/xml.min.js', 'mode/javascript/javascript.min.js', 'mode/css/css.min.js', 'mode/htmlmixed/htmlmixed.min.js'],
  javascript: ['mode/javascript/javascript.min.js'],
  css: ['mode/css/css.min.js'],
  markdown: ['mode/xml/xml.min.js', 'mode/markdown/markdown.min.js'],
  python: ['mode/python/python.min.js'],
  sql: ['mode/sql/sql.min.js'],
  lua: ['mode/lua/lua.min.js'],
  xml: ['mode/xml/xml.min.js'],
  shell: ['mode/shell/shell.min.js']
};

const loaded = new Map();
function loadScript(src) {
  if (loaded.has(src)) return loaded.get(src);
  const p = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { loaded.delete(src); reject(new Error('加载失败: ' + src)); };
    document.head.appendChild(s);
  });
  loaded.set(src, p);
  return p;
}
function loadCss(href) {
  if (document.querySelector('link[data-cm="' + href + '"]')) return;
  const l = document.createElement('link');
  l.rel = 'stylesheet';
  l.href = href;
  l.dataset.cm = href;
  document.head.appendChild(l);
}

let corePromise = null;
async function ensureCore() {
  if (!corePromise) {
    corePromise = (async () => {
      loadCss(BASE + 'lib/codemirror.min.css');
      loadCss(BASE + 'addon/dialog/dialog.min.css');
      await loadScript(BASE + 'lib/codemirror.min.js');
      await Promise.all([
        loadScript(BASE + 'addon/edit/closebrackets.min.js'),
        loadScript(BASE + 'addon/edit/matchbrackets.min.js'),
        loadScript(BASE + 'addon/selection/active-line.min.js'),
        loadScript(BASE + 'addon/search/searchcursor.min.js'),
        loadScript(BASE + 'addon/dialog/dialog.min.js'),
        loadScript(BASE + 'addon/search/search.min.js')
      ]);
      if (!window.CodeMirror) throw new Error('CodeMirror 未正确加载');
      return window.CodeMirror;
    })().catch((e) => { corePromise = null; throw e; });
  }
  return corePromise;
}

function extOf(filename) {
  const name = String(filename || '').toLowerCase();
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i + 1);
}
export function modeFor(filename) {
  return MODE_BY_EXT[extOf(filename)] || null;
}
async function ensureMode(mode) {
  const files = MODE_FILES[mode];
  if (!files) return;
  await Promise.all(files.map(f => loadScript(BASE + f)));
}

export async function createEditor(host, opts = {}) {
  const CM = await ensureCore();
  const mode = modeFor(opts.filename);
  if (mode) { try { await ensureMode(mode); } catch (e) {} }
  const cm = CM(host, {
    value: opts.value || '',
    mode: mode || null,
    lineNumbers: true,
    lineWrapping: true,
    indentUnit: 2,
    tabSize: 2,
    indentWithTabs: false,
    autoCloseBrackets: true,
    matchBrackets: true,
    styleActiveLine: true,
    theme: 'harness',
    viewportMargin: 40,
    extraKeys: {
      Tab: (editor) => {
        if (editor.somethingSelected()) editor.indentSelection('add');
        else editor.replaceSelection('  ', 'end');
      },
      'Shift-Tab': (editor) => editor.indentSelection('subtract'),
      'Ctrl-S': () => opts.onSave && opts.onSave(),
      'Cmd-S': () => opts.onSave && opts.onSave(),
      'Ctrl-Enter': () => opts.onPreview && opts.onPreview(),
      'Cmd-Enter': () => opts.onPreview && opts.onPreview()
    }
  });
  if (opts.onChange) cm.on('change', () => opts.onChange(cm.getValue()));
  return {
    cm,
    getValue: () => cm.getValue(),
    setValue: (v) => { cm.setValue(v || ''); cm.clearHistory(); },
    async setFilename(name) {
      const m = modeFor(name);
      if (m) { try { await ensureMode(m); } catch (e) {} }
      cm.setOption('mode', m || null);
    },
    refresh: () => cm.refresh(),
    focus: () => cm.focus(),
    destroy: () => {
      try { cm.getWrapperElement().remove(); } catch (e) {}
    }
  };
}
