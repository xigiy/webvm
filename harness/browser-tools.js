// Browser inspection tools for the Ha harness.
// These let the agent "look at" an HTML page it wrote into the workspace:
// parse structure, extract visible text, list interactive elements, and flag
// common problems (missing viewport meta, empty body, external scripts that
// won't load in the sandboxed preview, etc.). No real screenshot is taken —
// the structured report is reliable and works everywhere (including mobile).

const obj = (props, required) => ({ type: 'object', properties: props, required: required || [] });
const S = (d) => ({ type: 'string', description: d });

function summarizeText(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

function analyzeHtml(html, url) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  const title = doc.title || '';
  const hasViewport = !!doc.querySelector('meta[name="viewport"]');
  const body = doc.body;
  const text = body ? (body.innerText || body.textContent || '') : '';
  const nodes = doc.querySelectorAll('body *');
  const tags = {};
  nodes.forEach(n => { tags[n.tagName.toLowerCase()] = (tags[n.tagName.toLowerCase()] || 0) + 1; });
  const interactive = [...doc.querySelectorAll('button,a,input,select,textarea,[onclick]')].slice(0, 40).map(n => {
    const label = (n.textContent || n.getAttribute('aria-label') || n.getAttribute('placeholder') || '').trim().slice(0, 40);
    return n.tagName.toLowerCase() + (label ? ': ' + label : '');
  });
  const externalScripts = [...doc.querySelectorAll('script[src]')].map(s => s.getAttribute('src')).slice(0, 20);
  const images = [...doc.querySelectorAll('img')].map(i => i.getAttribute('src')).slice(0, 20);
  const warnings = [];
  if (!hasViewport) warnings.push('缺少 viewport meta，手机端可能显示异常');
  if (!text.trim()) warnings.push('页面正文为空');
  if (externalScripts.length) warnings.push('包含 ' + externalScripts.length + ' 个外部脚本，沙箱预览中可能无法加载');
  return {
    ok: true,
    url: url || '(workspace file)',
    title,
    hasViewport,
    textLength: text.length,
    text: summarizeText(text, 1500),
    elementCount: nodes.length,
    tagCounts: tags,
    interactive,
    externalScripts,
    images,
    warnings
  };
}

export const browserTools = {
  'browser.inspect': {
    requiresSandbox: false,
    description: 'Inspect an HTML file in the workspace to verify its structure. Returns the page title, visible text, element counts, interactive elements, and warnings (e.g. missing viewport meta). Use this to self-check a web page you just wrote.',
    parameters: obj({ name: S('HTML file path in the workspace, e.g. index.html') }, ['name']),
    run: async (a, signal, workspace) => {
      const scope = a.__scope;
      const r = await workspace.read(a.name, scope);
      const html = String(r.text || '');
      if (!html.trim()) return { ok: false, error: '文件为空' };
      const report = analyzeHtml(html, a.name);
      report.name = a.name;
      report.bytes = html.length;
      return report;
    }
  }
};
