// Web tools: search + page fetch.
// Browsers are subject to CORS, so by default requests go through Jina's reader
// (r.jina.ai / s.jina.ai), which sends permissive CORS headers. Tavily is also
// supported when the user supplies a key. Configure in Settings.

export const webConfig = { provider: 'jina', key: '' };

const clip = (s, n = 6000) => {
  const t = String(s || '');
  return t.length > n ? t.slice(0, n) + '\n…[截断 ' + (t.length - n) + ' 字符]' : t;
};

async function jinaGet(path, key, signal) {
  const headers = { accept: 'text/plain' };
  if (key) headers.authorization = 'Bearer ' + key;
  const r = await fetch('https://' + path, { headers, signal });
  if (!r.ok) throw new Error('Jina ' + r.status + ': ' + (await r.text()).slice(0, 200));
  return r.text();
}

async function search(query, signal) {
  const { provider, key } = webConfig;
  if (provider === 'tavily') {
    if (!key) throw new Error('Tavily 需要 API Key（实测无 Key 会返回 401）。可改用 Jina，或在 设置 → 工具函数 添加免 Key 的 Bing 搜索示例。');
    const r = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: key, query, max_results: 5, include_answer: true }),
      signal
    });
    if (!r.ok) throw new Error('Tavily ' + r.status + ': ' + (await r.text()).slice(0, 200));
    const j = await r.json();
    const lines = [];
    if (j.answer) lines.push('答案: ' + j.answer, '');
    for (const x of j.results || []) lines.push('- ' + x.title + '\n  ' + x.url + '\n  ' + (x.content || '').replace(/\s+/g, ' ').slice(0, 400));
    return clip(lines.join('\n'));
  }
  // jina search
  const text = await jinaGet('s.jina.ai/' + encodeURIComponent(query), key, signal);
  return clip(text);
}

async function fetchPage(url, signal) {
  const { provider, key } = webConfig;
  if (provider !== 'jina') {
    try {
      const r = await fetch(url, { signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return clip(await r.text());
    } catch (e) {
      throw new Error('直接抓取失败（多为 CORS）: ' + (e.message || e) + '。可把联网服务切到 Jina 走阅读代理。');
    }
  }
  const text = await jinaGet('r.jina.ai/' + url, key, signal);
  return clip(text);
}

export const webTools = {
  'web.search': {
    requiresSandbox: false,
    description: 'Search the web and return the top results with snippets.',
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'search query' } }, required: ['query'] },
    run: (a, signal) => search(a.query, signal)
  },
  'web.fetch': {
    requiresSandbox: false,
    description: 'Fetch a web page and return its main text content.',
    parameters: { type: 'object', properties: { url: { type: 'string', description: 'absolute http(s) URL' } }, required: ['url'] },
    run: (a, signal) => fetchPage(a.url, signal)
  }
};
