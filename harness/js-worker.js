// Web Worker for js.exec tool. Runs AI-written JS with captured console output.
// fetch() is native; relative URLs are resolved against the host page URL.
self.onmessage = async (e) => {
  const d = e.data || {};
  const { code, id, baseUrl } = d;
  const logs = [];
  const push = (level, args) => {
    try {
      logs.push(level + ': ' + args.map(a => {
        if (typeof a === 'string') return a;
        try { return JSON.stringify(a); } catch (err) { return String(a); }
      }).join(' '));
    } catch (err) {}
  };
  const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  console.log = (...a) => push('log', a);
  console.info = (...a) => push('info', a);
  console.warn = (...a) => push('warn', a);
  console.error = (...a) => push('error', a);

  const nativeFetch = self.fetch.bind(self);
  const wrappedFetch = (input, init) => {
    let url = input;
    if (typeof input === 'string' && !/^[a-z]+:\/\//i.test(input)) {
      url = new URL(input, baseUrl || 'https://localhost/').href;
    } else if (input && typeof input.url === 'string') {
      url = input.url;
    }
    return nativeFetch(url, init);
  };
  self.fetch = wrappedFetch;

  let result, error = null;
  try {
    const fn = new Function('fetch', 'return (async () => {\n' + code + '\n})()');
    result = await fn(wrappedFetch);
  } catch (err) {
    error = (err && (err.stack || err.message)) || String(err);
  } finally {
    console.log = orig.log; console.info = orig.info; console.warn = orig.warn; console.error = orig.error;
  }
  let out;
  if (result !== undefined && result !== null) {
    if (typeof result === 'string') out = result;
    else { try { out = JSON.stringify(result, null, 2); } catch (err) { out = String(result); } }
  }
  self.postMessage({ id, ok: !error, output: logs.join('\n'), result: out || '', error });
};
