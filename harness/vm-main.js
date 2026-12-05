// Harness VM host — main thread.
// Why not a worker: the public CheerpX build touches `window` AND `document` during
// startup (and relies on globals like CheerpJIndexedDBFolder), so it cannot run in a
// Web Worker without a full DOM emulation. Headless here means "no display", via
// setCustomConsole, not "off the main thread".

import { CX_URL, IMAGE_URL } from './config.js';

let cx = null, data = null, idb = null, booting = null, queue = Promise.resolve(), capture = null;
const serial = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };
const withTimeout = (p, ms, label) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new Error(label + ' timeout after ' + ms + 'ms')), ms))
]);

export const vm = {
  state: 'CACHE',
  hooks: { status() {}, out() {}, runStart() {}, runEnd() {}, error() {} },

  async boot() {
    if (cx) return { cx, data, idb };
    if (booting) return booting;
    booting = (async () => {
      this.state = 'BOOTING';
      this.hooks.status('BOOTING');
      const CheerpX = await import(CX_URL);
      const base = await CheerpX.CloudDevice.create(IMAGE_URL);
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
        const s = new TextDecoder().decode(new Uint8Array(buf));
        this.hooks.out(s);
        if (capture !== null) capture += s;
      }, 80, 25);
      this.state = 'READY';
      this.hooks.status('READY');
      return { cx, data, idb };
    })();
    try {
      return await booting;
    } catch (e) {
      this.state = 'DEGRADED';
      this.hooks.status('DEGRADED');
      this.hooks.error((e && e.message) || String(e));
      throw e;
    } finally {
      booting = null;
    }
  },

  async run(cmd, id) {
    const p = await this.boot();
    this.hooks.runStart(cmd);
    const r = await withTimeout(p.cx.run('/bin/bash', ['-c', cmd], {
      cwd: '/home/user',
      uid: 1000,
      gid: 1000,
      env: ['HOME=/home/user', 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', 'TERM=xterm', 'LANG=en_US.UTF-8']
    }), 120000, 'exec');
    this.hooks.runEnd(r.status);
    return r.status;
  },

  exec(cmd) { return serial(() => this.run(cmd, 0)); },

  hydrate(name, content) {
    return serial(async () => {
      const p = await this.boot();
      await p.data.writeFile('/' + name, content);
      await this.run('cat /data/' + name, 0);
    });
  },

  probe() {
    return serial(async () => {
      this.hooks.out('[probe] start');
      const p = await this.boot();
      await p.data.writeFile('/probe-in.txt', 'hello-from-data-device');
      capture = '';
      const code = await this.run('/bin/bash', ['-c',
        'cat /data/probe-in.txt && echo vm-wrote > /tmp/probe-out.txt && cat /tmp/probe-out.txt'
      ]);
      const seen = capture || '';
      capture = null;
      let viaIdb = null;
      try {
        const blob = await p.idb.readFileAsBlob('/tmp/probe-out.txt');
        viaIdb = blob ? (await blob.text()).trim() : null;
      } catch (e) {
        this.hooks.error('readFileAsBlob: ' + e.message);
      }
      this.hooks.out('[probe] exit=' + code + ' consoleHasWrite=' + /vm-wrote/.test(seen) + ' idb=' + JSON.stringify(viaIdb));
    });
  }
};
