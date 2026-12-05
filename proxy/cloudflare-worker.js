// Cloudflare Worker: reverse proxy for the CheerpX engine origin.
// Needed when cxrtnc.leaningtech.com is unreachable from the browser but the
// worker's domain is. It relays paths 1:1 so cx.esm.js's relative wasm imports
// keep resolving under the same prefix.
//
// Deploy:  npx wrangler deploy proxy/cloudflare-worker.js --name cx-proxy
// Then set CX_ORIGIN in harness/config.js to https://<name>.<account>.workers.dev
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: cors() });
    }
    if (url.pathname === '/' || url.pathname === '') {
      return new Response('cx proxy ok', { headers: cors() });
    }
    const target = 'https://cxrtnc.leaningtech.com' + url.pathname + url.search;
    const upstream = await fetch(target, {
      method: request.method,
      headers: { 'user-agent': request.headers.get('user-agent') || 'cx-proxy' },
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body
    });
    const headers = new Headers(upstream.headers);
    headers.set('access-control-allow-origin', '*');
    headers.delete('content-security-policy');
    headers.delete('content-security-policy-report-only');
    return new Response(upstream.body, { status: upstream.status, headers });
  }
};

function cors() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,HEAD,OPTIONS',
    'access-control-allow-headers': '*'
  };
}
