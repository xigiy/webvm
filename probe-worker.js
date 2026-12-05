async function run() {
  const r = { coi: self.crossOriginIsolated, sab: typeof SharedArrayBuffer };
  try { new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }); r.wasm = 'ok'; }
  catch (e) { r.wasm = 'fail:' + e.message; }
  try {
    const x = await fetch('/webvm/probe-ping.txt', { cache: 'no-store' });
    r.same = x.status + ' ' + (await x.text()).trim();
  } catch (e) { r.same = 'fail:' + e.name + ':' + e.message; }
  try {
    const x = await fetch('https://cdn.jsdelivr.net/npm/@leaningtech/cheerpx/package.json', { mode: 'cors' });
    r.crossCors = x.status;
  } catch (e) { r.crossCors = 'fail:' + e.name; }
  try {
    const m = await new Function('u', 'return import(u)')('https://cdn.jsdelivr.net/npm/@leaningtech/cheerpx/+esm');
    r.importCheerpX = 'ok keys=' + Object.keys(m).slice(0, 8).join(',');
  } catch (e) { r.importCheerpX = 'fail:' + e.name + ':' + String(e.message).slice(0, 120); }
  return r;
}

if ('onconnect' in self) {
  self.onconnect = e => {
    const port = e.ports[0];
    port.onmessage = async () => port.postMessage(await run());
  };
} else {
  self.onmessage = async () => self.postMessage(await run());
}
