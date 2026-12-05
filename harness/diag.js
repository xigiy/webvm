// On-page diagnostics: captures console/errors and checks external dependencies.
// Needed because the test device has no DevTools.
import { CX_URL, CX_ORIGIN, IMAGE_URL } from './config.js?v=19';

const DEPS = [
  { name: 'CheerpX JS (jsdelivr)', url: CX_URL, kind: 'http' },
  { name: '磁盘镜像 (wss)', url: IMAGE_URL, kind: 'ws' },
  { name: 'CheerpX 引擎域 (' + new URL(CX_ORIGIN).host + ')', url: CX_ORIGIN + '/', kind: 'reach' }
];

async function checkHttp(url, timeout = 8000) {
  const t0 = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
    return { ok: r.ok, detail: 'HTTP ' + r.status, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    return { ok: false, detail: e.name + ': ' + e.message, ms: Math.round(performance.now() - t0) };
  } finally { clearTimeout(timer); }
}

function checkWs(url, timeout = 8000) {
  return new Promise(resolve => {
    const t0 = performance.now();
    let done = false;
    let ws;
    let timer = 0;
    const fin = (ok, detail) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws && ws.close(); } catch (e) {}
      resolve({ ok, detail, ms: Math.round(performance.now() - t0) });
    };
    try {
      ws = new WebSocket(url);
      ws.onopen = () => fin(true, 'open');
      ws.onerror = () => fin(false, 'error');
      ws.onclose = e => fin(false, 'closed code=' + e.code);
      timer = setTimeout(() => fin(false, 'timeout'), timeout);
    } catch (e) { resolve({ ok: false, detail: e.message, ms: Math.round(performance.now() - t0) }); }
  });
}

async function checkReach(url, timeout = 8000) {
  const t0 = performance.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    await fetch(url, { mode: 'no-cors', signal: ctrl.signal, cache: 'no-store' });
    return { ok: true, detail: 'reachable', ms: Math.round(performance.now() - t0) };
  } catch (e) {
    return { ok: false, detail: e.name + ': ' + e.message, ms: Math.round(performance.now() - t0) };
  } finally { clearTimeout(timer); }
}

export function initDiagnostics(mountId) {
  const mount = document.getElementById(mountId);
  if (!mount) return { add() {}, checkDeps() {} };

  mount.innerHTML =
    '<div style="margin:8px 0">' +
    '<button id="dg-check">依赖自检</button> ' +
    '<button id="dg-copy">复制日志</button> ' +
    '<button id="dg-clear">清空</button>' +
    '</div><pre id="dg-out" style="white-space:pre-wrap;background:#000;border:1px solid #333;padding:8px;height:180px;overflow:auto;margin:0"></pre>';

  const out = mount.querySelector('#dg-out');
  const lines = [];
  const render = () => {
    out.textContent = lines.join('\n');
    out.scrollTop = out.scrollHeight;
  };
  const add = (s) => {
    lines.push('[' + new Date().toLocaleTimeString() + '] ' + s);
    if (lines.length > 400) lines.splice(0, lines.length - 400);
    render();
  };

  const safe = (v) => {
    if (typeof v === 'string') return v;
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  };

  window.addEventListener('error', e => add('ERROR ' + e.message + ' @ ' + (e.filename || '') + ':' + e.lineno));
  window.addEventListener('unhandledrejection', e => add('REJECT ' + safe(e.reason && e.reason.message ? e.reason.message : e.reason)));
  const origErr = console.error.bind(console);
  console.error = (...a) => { add('console.error ' + a.map(safe).join(' ')); origErr(...a); };
  const origWarn = console.warn.bind(console);
  console.warn = (...a) => { add('console.warn ' + a.map(safe).join(' ')); origWarn(...a); };

  async function checkDeps() {
    add('--- 依赖自检开始 ---');
    add('online=' + navigator.onLine + ' secure=' + isSecureContext + ' coi=' + crossOriginIsolated);
    for (const d of DEPS) {
      add('检查 ' + d.name + ' ...');
      let r;
      if (d.kind === 'http') r = await checkHttp(d.url);
      else if (d.kind === 'ws') r = await checkWs(d.url);
      else r = await checkReach(d.url);
      add((r.ok ? 'OK   ' : 'FAIL ') + d.name + ' | ' + r.detail + ' | ' + r.ms + 'ms');
    }
    add('--- 依赖自检结束 ---');
  }

  mount.querySelector('#dg-check').onclick = checkDeps;
  mount.querySelector('#dg-copy').onclick = async () => {
    try { await navigator.clipboard.writeText(lines.join('\n')); add('日志已复制'); }
    catch (e) { add('复制失败: ' + e.message); }
  };
  mount.querySelector('#dg-clear').onclick = () => { lines.length = 0; render(); };

  add('diagnostics ready | coi=' + crossOriginIsolated);
  setTimeout(checkDeps, 500);
  return { add, checkDeps };
}
