// Web tools: search + page fetch.
// Browsers are subject to CORS, so the default path goes through Jina's reader
// (r.jina.ai / s.jina.ai), which sends permissive CORS headers.
//
// Extra search channels (all verified to send CORS headers, no key needed):
//   - Tavily keyless mode (rate limited, ~30 calls/hour per IP)
//   - DuckDuckGo Instant Answer
//   - Wikipedia (zh + en)
//   - Hacker News (Algolia)
//   - GitHub repositories
//   - Stack Overflow (Stack Exchange API)
// SearXNG is supported with a user-provided instance URL (JSON + CORS must be enabled).

export const webConfig = { provider: 'jina', key: '', instance: '' };

const clip = (s, n = 6000) => {
  const t = String(s || '');
  return t.length > n ? t.slice(0, n) + '\n…[截断 ' + (t.length - n) + ' 字符]' : t;
};

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

function htmlToText(html) {
  try {
    const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
    doc.querySelectorAll('script,style,noscript,svg,head').forEach((n) => n.remove());
    const text = (doc.body && (doc.body.innerText || doc.body.textContent)) || '';
    return text.replace(/\n{3,}/g, '\n\n').trim();
  } catch (e) {
    return String(html || '');
  }
}

async function jinaGet(path, key, signal) {
  const headers = { accept: 'text/plain' };
  if (key) headers.authorization = 'Bearer ' + key;
  const r = await fetch('https://' + path, { headers, signal });
  if (!r.ok) throw new Error('Jina ' + r.status + ': ' + (await r.text()).slice(0, 200));
  return r.text();
}

export function formatResults(rows) {
  return rows.map((x) => {
    const bits = ['- ' + (x.title || x.url || '(无标题)')];
    if (x.url) bits.push('  ' + x.url);
    if (x.snippet) bits.push('  ' + clean(x.snippet).slice(0, 400));
    return bits.join('\n');
  }).join('\n');
}

/* ---------- provider: Tavily (keyless or key) ---------- */
async function tavilySearch(query, key, signal) {
  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = 'Bearer ' + key;
  else headers['X-Tavily-Access-Mode'] = 'keyless';
  const r = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers,
    body: JSON.stringify({ query, max_results: 5, include_answer: true }),
    signal
  });
  if (!r.ok) {
    const body = (await r.text()).slice(0, 240);
    throw new Error('Tavily ' + r.status + ': ' + body + (key ? '' : '（无 Key 免费额度约 30 次/小时）'));
  }
  const j = await r.json();
  const lines = [];
  if (j.answer) lines.push('答案: ' + j.answer, '');
  for (const x of j.results || []) {
    lines.push('- ' + (x.title || x.url || '(无标题)') + '\n  ' + x.url + '\n  ' + clean(x.content).slice(0, 400));
    if (lines.length > 40) break;
  }
  return clip(lines.join('\n') || '（Tavily 无结果）');
}

/* ---------- provider: SearXNG ---------- */
async function searxSearch(query, instance, signal) {
  const base = String(instance || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('SearXNG 需要填写实例地址（例如 https://search.example.com），该实例需开启 JSON 与 CORS。');
  const r = await fetch(base + '/search?q=' + encodeURIComponent(query) + '&format=json', {
    headers: { accept: 'application/json' },
    signal
  });
  if (!r.ok) throw new Error('SearXNG ' + r.status + ': 该实例可能未开启 JSON 或 CORS');
  const j = await r.json();
  const rows = (j.results || []).slice(0, 6).map((x) => ({ title: x.title, url: x.url, snippet: x.content }));
  return clip(formatResults(rows) || '（SearXNG 无结果）');
}

/* ---------- provider: Serper (Google, key required) ---------- */
async function serperSearch(query, key, signal) {
  if (!key) throw new Error('Serper 需要 API Key（免费额度 2500 次）。可在设置中填写，或改用 Jina / Tavily 免 Key。');
  const r = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-API-KEY': key },
    body: JSON.stringify({ q: query, num: 6 }),
    signal
  });
  if (!r.ok) throw new Error('Serper ' + r.status + ': ' + (await r.text()).slice(0, 200));
  const j = await r.json();
  const rows = (j.organic || []).slice(0, 6).map((x) => ({ title: x.title, url: x.link, snippet: x.snippet }));
  return clip(formatResults(rows) || '（Serper 无结果）');
}

/* ---------- provider: DuckDuckGo Instant Answer ---------- */
async function ddgSearch(query, signal) {
  const u = 'https://api.duckduckgo.com/?q=' + encodeURIComponent(query) + '&format=json&no_html=1&skip_disambig=1';
  const r = await fetch(u, { signal });
  if (!r.ok) throw new Error('DuckDuckGo ' + r.status);
  const j = await r.json();
  const lines = [];
  if (j.AbstractText) lines.push('答案: ' + j.AbstractText, j.AbstractURL ? '来源: ' + j.AbstractURL : '', '');
  const walk = (arr) => {
    for (const t of arr || []) {
      if (t.FirstURL) lines.push('- ' + clean(t.Text) + '\n  ' + t.FirstURL);
      else if (t.Topics) walk(t.Topics);
    }
  };
  walk(j.RelatedTopics);
  return clip(lines.filter(Boolean).join('\n') || '（DuckDuckGo 没有即时答案，试试 wiki / hn / github）');
}

/* ---------- free supplementary channels ---------- */
async function wikiSearch(query, signal) {
  const run = async (lang) => {
    const u = 'https://' + lang + '.wikipedia.org/w/api.php?action=query&list=search&srsearch=' +
      encodeURIComponent(query) + '&format=json&origin=*&srlimit=5';
    const r = await fetch(u, { signal });
    if (!r.ok) throw new Error('Wikipedia ' + lang + ' ' + r.status);
    const j = await r.json();
    return ((j.query && j.query.search) || []).map((x) => ({
      title: x.title,
      url: 'https://' + lang + '.wikipedia.org/wiki/' + encodeURIComponent(x.title.replace(/ /g, '_')),
      snippet: String(x.snippet || '').replace(/<[^>]+>/g, '')
    }));
  };
  let rows = [];
  let lang = 'zh';
  try { rows = await run('zh'); } catch (e) { /* try en */ }
  if (!rows.length) { lang = 'en'; rows = await run('en'); }
  return clip(formatResults(rows) || '（维基百科无结果）');
}

async function hnSearch(query, signal) {
  const u = 'https://hn.algolia.com/api/v1/search?tags=story&hitsPerPage=6&query=' + encodeURIComponent(query);
  const r = await fetch(u, { signal });
  if (!r.ok) throw new Error('Hacker News ' + r.status);
  const j = await r.json();
  const rows = (j.hits || []).map((x) => ({
    title: x.title || x.story_title || '(无标题)',
    url: x.url || ('https://news.ycombinator.com/item?id=' + x.objectID),
    snippet: (x.points || 0) + ' points · ' + (x.num_comments || 0) + ' comments'
  }));
  return clip(formatResults(rows) || '（Hacker News 无结果）');
}

async function githubSearch(query, signal) {
  const u = 'https://api.github.com/search/repositories?per_page=6&q=' + encodeURIComponent(query);
  const r = await fetch(u, { headers: { accept: 'application/vnd.github+json' }, signal });
  if (!r.ok) throw new Error('GitHub ' + r.status + ': ' + (await r.text()).slice(0, 160));
  const j = await r.json();
  const rows = (j.items || []).map((x) => ({
    title: x.full_name,
    url: x.html_url,
    snippet: '★ ' + x.stargazers_count + ' · ' + (x.language || '') + ' · ' + (x.description || '')
  }));
  return clip(formatResults(rows) || '（GitHub 无结果）');
}

async function soSearch(query, signal) {
  const u = 'https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=' +
    encodeURIComponent(query) + '&site=stackoverflow&pagesize=6';
  const r = await fetch(u, { signal });
  if (!r.ok) throw new Error('Stack Overflow ' + r.status);
  const j = await r.json();
  const rows = (j.items || []).map((x) => ({
    title: x.title,
    url: x.link,
    snippet: (x.score || 0) + ' 分 · ' + (x.answer_count || 0) + ' 个回答' + (x.is_answered ? ' · 已解决' : '')
  }));
  return clip(formatResults(rows) || '（Stack Overflow 无结果）');
}

/* ---------- routing ---------- */
async function searchWeb(query, signal) {
  const { provider, key, instance } = webConfig;
  if (provider === 'tavily') return tavilySearch(query, key, signal);
  if (provider === 'searxng') return searxSearch(query, instance, signal);
  if (provider === 'serper') return serperSearch(query, key, signal);
  if (provider === 'ddg') return ddgSearch(query, signal);
  // jina (default)
  return clip(await jinaGet('s.jina.ai/' + encodeURIComponent(query), key, signal));
}

async function searchAuto(query, signal) {
  try {
    return await searchWeb(query, signal);
  } catch (e) {
    // Free fallbacks: Tavily keyless, then Wikipedia + HN.
    const errors = [(e && e.message) || String(e)];
    try {
      return await tavilySearch(query, '', signal) + '\n\n（Jina 失败，已回退到 Tavily 免 Key）';
    } catch (e2) { errors.push((e2 && e2.message) || String(e2)); }
    try {
      const [w, h] = await Promise.all([wikiSearch(query, signal), hnSearch(query, signal)]);
      return '【Wikipedia】\n' + w + '\n\n【Hacker News】\n' + h + '\n\n（联网服务不可用，已回退到免费来源：' + errors.join(' / ') + '）';
    } catch (e3) { errors.push((e3 && e3.message) || String(e3)); }
    throw new Error('搜索失败：' + errors.join(' / '));
  }
}

async function searchAll(query, signal) {
  const jobs = [
    ['Web', () => searchWeb(query, signal)],
    ['Wikipedia', () => wikiSearch(query, signal)],
    ['Hacker News', () => hnSearch(query, signal)],
    ['GitHub', () => githubSearch(query, signal)],
    ['Stack Overflow', () => soSearch(query, signal)]
  ];
  const out = await Promise.allSettled(jobs.map(([, fn]) => fn()));
  const parts = out.map((r, i) => {
    const name = jobs[i][0];
    if (r.status === 'fulfilled') return '【' + name + '】\n' + r.value;
    return '【' + name + '】失败：' + ((r.reason && r.reason.message) || r.reason);
  });
  return clip(parts.join('\n\n'), 9000);
}

async function search(query, signal, source = 'auto') {
  const q = String(query || '').trim();
  if (!q) throw new Error('缺少查询内容');
  if (source === 'wiki') return wikiSearch(q, signal);
  if (source === 'hn') return hnSearch(q, signal);
  if (source === 'github') return githubSearch(q, signal);
  if (source === 'stackoverflow') return soSearch(q, signal);
  if (source === 'ddg') return ddgSearch(q, signal);
  if (source === 'all') return searchAll(q, signal);
  if (source === 'web') return searchWeb(q, signal);
  return searchAuto(q, signal);
}

async function fetchPage(url, signal) {
  const { provider, key } = webConfig;
  let directErr = null;
  if (provider === 'jina') {
    try { return clip(await jinaGet('r.jina.ai/' + url, key, signal)); }
    catch (e) { directErr = e; }
    try {
      const r = await fetch(url, { signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return clip(htmlToText(await r.text()));
    } catch (e) {
      throw new Error('抓取失败：Jina ' + ((directErr && directErr.message) || directErr) + '；直连 ' + ((e && e.message) || e));
    }
  }
  try {
    const r = await fetch(url, { signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return clip(htmlToText(await r.text()));
  } catch (e) { directErr = e; }
  try {
    return clip(await jinaGet('r.jina.ai/' + url, key, signal));
  } catch (e) {
    throw new Error('抓取失败：直连 ' + ((directErr && directErr.message) || directErr) + '（多为 CORS）；Jina ' + ((e && e.message) || e));
  }
}

export const webTools = {
  'web.search': {
    requiresSandbox: false,
    description: 'Search the web. source=auto (configured provider, with free fallbacks), web, wiki, hn, github, stackoverflow, ddg, or all (parallel, combined).',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'search query' },
        source: {
          type: 'string',
          description: 'auto | web | wiki | hn | github | stackoverflow | ddg | all',
          enum: ['auto', 'web', 'wiki', 'hn', 'github', 'stackoverflow', 'ddg', 'all']
        }
      },
      required: ['query']
    },
    run: (a, signal) => search(a.query, signal, a.source || 'auto')
  },
  'web.fetch': {
    requiresSandbox: false,
    description: 'Fetch a web page and return its main text content (Jina reader + direct CORS fallback).',
    parameters: { type: 'object', properties: { url: { type: 'string', description: 'absolute http(s) URL' } }, required: ['url'] },
    run: (a, signal) => fetchPage(a.url, signal)
  }
};
