// Remote MCP client for the browser.
// Supports Streamable HTTP (POST JSON-RPC, JSON or SSE responses) and legacy
// SSE-transport servers are NOT supported (no long-lived GET). stdio servers
// cannot run in a browser either. CORS must be allowed by the MCP server or a
// proxy in front of it.

let seq = 1;

function parseSse(text) {
  const out = [];
  let data = [];
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith('data:')) data.push(raw.slice(5).replace(/^ /, ''));
    else if (raw === '') {
      if (data.length) { try { out.push(JSON.parse(data.join('\n'))); } catch (e) {} data = []; }
    }
  }
  if (data.length) { try { out.push(JSON.parse(data.join('\n'))); } catch (e) {} }
  return out;
}

export class McpClient {
  constructor({ url, token, headers }) {
    this.url = url;
    this.token = token || '';
    this.extra = headers || {};
    this.sessionId = '';
    this.protocol = '';
  }

  _headers() {
    const h = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.extra
    };
    if (this.token) h.authorization = /^bearer /i.test(this.token) ? this.token : 'Bearer ' + this.token;
    if (this.sessionId) h['mcp-session-id'] = this.sessionId;
    return h;
  }

  async _send(payload) {
    const r = await fetch(this.url, { method: 'POST', headers: this._headers(), body: JSON.stringify(payload) });
    const sid = r.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    const ctype = r.headers.get('content-type') || '';
    const text = await r.text();
    if (!r.ok) throw new Error('MCP HTTP ' + r.status + ': ' + text.slice(0, 200));
    if (ctype.includes('text/event-stream')) {
      const events = parseSse(text);
      const hit = events.find(e => e && e.id === payload.id) || events[events.length - 1];
      return hit || {};
    }
    try { return JSON.parse(text); } catch (e) { throw new Error('MCP 返回非 JSON: ' + text.slice(0, 200)); }
  }

  async _call(method, params) {
    const id = seq++;
    let msg;
    try {
      msg = await this._send({ jsonrpc: '2.0', id, method, params });
    } catch (e) {
      if (e instanceof TypeError) throw new Error('无法连接 MCP（通常是 CORS 或网络被拦截）。如服务器不允许浏览器直连，请在代理后转发。');
      throw e;
    }
    if (msg.error) throw new Error('MCP ' + method + ': ' + (msg.error.message || JSON.stringify(msg.error)));
    return msg.result;
  }

  async _notify(method, params) {
    try {
      await this._send({ jsonrpc: '2.0', method, params: params || {} });
    } catch (e) { /* notifications are best-effort */ }
  }

  async connect() {
    const res = await this._call('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'webvm-harness', version: '1.0.0' }
    });
    this.protocol = (res && res.protocolVersion) || '';
    await this._notify('notifications/initialized');
    const list = await this._call('tools/list', {});
    return (list && list.tools) || [];
  }

  async callTool(name, args) {
    const res = await this._call('tools/call', { name, arguments: args || {} });
    const content = (res && res.content) || [];
    const text = content.map(c => c.type === 'text' ? c.text : '[' + c.type + ']').join('\n');
    return { isError: !!(res && res.isError), text: text.slice(0, 6000) };
  }
}

export const sanitize = (s) => String(s).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'mcp';

// Connect a server and return registry entries ({ 'mcp_<server>_<tool>': def }).
export async function connectServer(cfg) {
  const client = new McpClient({ url: cfg.url, token: cfg.token });
  const list = await client.connect();
  const prefix = 'mcp_' + sanitize(cfg.name);
  const entries = {};
  for (const t of list) {
    const key = prefix + '_' + sanitize(t.name);
    entries[key] = {
      requiresSandbox: false,
      description: '[' + cfg.name + '] ' + (t.description || t.name),
      parameters: t.inputSchema || { type: 'object', properties: {} },
      run: async (args) => client.callTool(t.name, args)
    };
  }
  return { client, entries, names: list.map(t => t.name) };
}
