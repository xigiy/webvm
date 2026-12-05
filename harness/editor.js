// Code editor backed by a locally bundled CodeMirror 6 (harness/vendor/cm6.js).
// No CDN, no service worker. If the bundle cannot load, agent.html falls back
// to the plain textarea.

let modPromise = null;
function loadMod() {
  if (!modPromise) {
    modPromise = import('./vendor/cm6.js?v=19').catch((e) => {
      modPromise = null;
      throw e;
    });
  }
  return modPromise;
}

export function modeFor(filename) {
  const name = String(filename || '').toLowerCase();
  const i = name.lastIndexOf('.');
  return i < 0 ? null : name.slice(i + 1);
}

export async function createEditor(host, opts = {}) {
  const mod = await loadMod();
  return mod.createEditor(host, opts);
}
