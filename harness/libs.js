// Optional library loader for the Ha harness.
// Libraries are loaded from CDN on demand (not bundled) to keep the core app
// small. If offline or blocked, callers get a clear error and degrade gracefully.

const CDN = 'https://cdn.jsdelivr.net/npm/';
const cache = new Map();

// UMD scripts: inject a <script> tag and read a global.
function loadScript(url, globalName, timeoutMs = 20000) {
  if (cache.has(url)) return cache.get(url);
  const p = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = url;
    s.async = true;
    const timer = setTimeout(() => { s.remove(); reject(new Error('加载超时: ' + url)); }, timeoutMs);
    s.onload = () => {
      clearTimeout(timer);
      const g = globalName && globalName.split('.').reduce((o, k) => o && o[k], window);
      if (g) resolve(g);
      else { s.remove(); reject(new Error('库未正确加载: ' + url)); }
    };
    s.onerror = () => { clearTimeout(timer); s.remove(); reject(new Error('无法加载库（离线或被拦截）: ' + url)); };
    document.head.appendChild(s);
  });
  cache.set(url, p);
  p.catch(() => cache.delete(url));
  return p;
}

export const libs = {
  // TypeScript compiler: used for both JS/TS formatting and type checking.
  typescript: () => loadScript(CDN + 'typescript@5.9.2/lib/typescript.js', 'ts'),
  // Markdown-it + DOMPurify: richer Markdown rendering with HTML sanitizing.
  markdownIt: () => loadScript(CDN + 'markdown-it@14.1.0/dist/markdown-it.min.js', 'markdownit'),
  dompurify: () => loadScript(CDN + 'dompurify@3.2.6/dist/purify.min.js', 'DOMPurify'),
  // fflate: fast zip/gzip utilities.
  fflate: () => loadScript(CDN + 'fflate@0.8.2/umd/index.js', 'fflate')
};

export function libraryStatus() {
  return {
    typescript: !!window.ts,
    markdownIt: !!window.markdownit,
    dompurify: !!window.DOMPurify,
    fflate: !!window.fflate
  };
}
