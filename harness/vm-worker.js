// Harness draft: lazy headless WebVM inside a Dedicated Worker.
// Verified constraints: dedicated workers inherit cross-origin isolation on GitHub Pages;
// service workers do NOT intercept worker requests, so assets must be CORS/CORP-enabled.

// CheerpX's public build touches `window` during startup; shim it inside the worker.
if (typeof window === 'undefined') globalThis.window = globalThis;

const IMAGE = 'wss://disks.webvm.io/buster_image_large_26_05_2026.ext2';
const CX_URL = 'https://cdn.jsdelivr.net/npm/@leaningtech/cheerpx/+esm';

let cx = null, data = null, idb = null, booting = null, queue = Promise.resolve();

const post = (m) => self.postMessage(m);
const serial = (fn) => {
  const p = queue.then(fn, fn);
  queue = p.catch(() => {});
  return p;
};

async function boot() {
  if (cx) return { cx, data, idb };
  if (booting) return booting;
  booting = (async () => {
    post({ type: 'status', value: 'BOOTING' });
    const CheerpX = await import(CX_URL);
    const base = await CheerpX.CloudDevice.create(IMAGE);
    idb = await CheerpX.IDBDevice.create('harness_blocks');
    const overlay = await CheerpX.OverlayDevice.create(base, idb);
    data = await CheerpX.DataDevice.create();
    cx = await CheerpX.Linux.create({
      mounts: [
        { type: 'ext2', dev: overlay, path: '/' },
        { type: 'dir', dev: data, path: '/data' },
        { type: 'devs', path: '/dev' },
        { type: 'devpts', path: '/dev/pts' },
        { type: 'proc', path: '/proc' },
        { type: 'sys', path: '/sys' }
      ]
    });
    cx.setCustomConsole((buf) => {
      post({ type: 'out', text: new TextDecoder().decode(new Uint8Array(buf)) });
    }, 80, 25);
    post({ type: 'status', value: 'READY' });
    return { cx, data, idb };
  })();
  try { return await booting; } finally { booting = null; }
}

async function run(cmd, id) {
  const p = await boot();
  post({ type: 'run-start', id, cmd });
  const r = await p.cx.run('/bin/bash', ['-c', cmd], {
    cwd: '/home/user',
    uid: 1000,
    gid: 1000,
    env: ['HOME=/home/user', 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', 'TERM=xterm', 'LANG=en_US.UTF-8']
  });
  post({ type: 'run-end', id, status: r.status });
  return r.status;
}

self.onmessage = async (e) => {
  const m = e.data || {};
  try {
    if (m.type === 'boot') {
      await boot();
    } else if (m.type === 'exec') {
      await serial(() => run(m.cmd, m.id || 0));
    } else if (m.type === 'hydrate') {
      const p = await boot();
      await p.data.writeFile('/' + m.name, m.content);
      await serial(() => run('cat /data/' + m.name, 0));
    } else if (m.type === 'probe') {
      await serial(async () => {
        const p = await boot();
        await p.data.writeFile('/probe-in.txt', 'hello-from-data-device');
        await run('cat /data/probe-in.txt && echo vm-wrote > /home/user/probe-out.txt', -1);
        let text = null;
        try {
          const blob = await p.idb.readFileAsBlob('/home/user/probe-out.txt');
          text = blob ? await blob.text() : null;
        } catch (err) {
          post({ type: 'error', message: 'readFileAsBlob: ' + err.message });
        }
        post({ type: 'probe', vmFile: text === null ? null : text.trim() });
      });
    }
  } catch (err) {
    post({ type: 'status', value: 'DEGRADED' });
    post({ type: 'error', message: (err && err.message) || String(err) });
  }
};
