// Harness VM host — main thread.
// Why not a worker: the public CheerpX build touches `window` AND `document` during
// startup (and relies on globals like CheerpJIndexedDBFolder), so it cannot run in a
// Web Worker without a full DOM emulation. Headless here means "no display", via
// setCustomConsole, not "off the main thread".

import { CX_URL, IMAGE_URL as DEFAULT_IMAGE } from './config.js?v=19';

let IMAGE = (typeof localStorage !== 'undefined' && localStorage.getItem('harness-image')) || DEFAULT_IMAGE;
export function setImage(url) {
  if (cx) throw new Error('VM 已启动，刷新页面后再更换镜像');
  IMAGE = url;
  localStorage.setItem('harness-image', url);
}
export function getImage() { return IMAGE; }

let cx = null, data = null, idb = null, booting = null, queue = Promise.resolve(), capture = null;
const serial = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };
const withTimeout = (p, ms, label) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new Error(label + ' timeout after ' + ms + 'ms')), ms))
]);
const sq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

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
        const s = new TextDecoder().decode(new Uint8Array(buf));
        this.hooks.out(s);
        if (capture !== null) capture += s;
      }, 80, 25);
      this.state = 'READY';
      this.hooks.status('READY');
      return { cx, data, idb };
    })();
    try {
      return await withTimeout(booting, 150000, 'boot');
    } catch (e) {
      this.state = 'DEGRADED';
      this.hooks.status('DEGRADED');
      this.hooks.error(((e && e.message) || String(e)) + ' — 低内存设备请关闭其他标签，或在设置里改用 Alpine 镜像');
      throw e;
    } finally {
      booting = null;
    }
  },

  _exec(p, shell, cmd) {
    return p.cx.run(shell, ['-c', cmd], {
      cwd: '/',
      uid: 1000,
      gid: 1000,
      env: ['HOME=/home/user', 'PATH=/usr/bin:/bin:/usr/sbin:/sbin', 'TERM=xterm', 'LANG=en_US.UTF-8']
    });
  },

  async run(cmd, id) {
    const p = await this.boot();
    this.hooks.runStart(cmd);
    const t0 = performance.now();
    const slow = setTimeout(() => this.hooks.out('[vm] 命令仍在执行（首次运行或低配设备会更慢）…'), 5000);
    let r;
    try {
      r = await withTimeout(this._exec(p, '/bin/bash', cmd), 120000, 'exec');
    } catch (e) {
      clearTimeout(slow);
      if (/timeout/i.test(String((e && e.message) || e))) throw e;
      if (!this._shellFallback) {
        this._shellFallback = true;
        this.hooks.out('[vm] /bin/bash 不可用，改用 /bin/sh');
      }
      r = await withTimeout(this._exec(p, '/bin/sh', cmd), 120000, 'exec');
    }
    clearTimeout(slow);
    this.hooks.runEnd(r.status);
    this.hooks.out('(' + Math.round(performance.now() - t0) + 'ms)');
    return r.status;
  },

  exec(cmd) { return serial(() => this.run(cmd, 0)); },

  execCapture(cmd) {
    return serial(async () => {
      capture = '';
      const status = await this.run(cmd);
      const output = capture || '';
      capture = null;
      return { status, output };
    });
  },

  hydrate(name, content) {
    return serial(async () => {
      const p = await this.boot();
      try {
        await p.data.writeFile('/' + name, content);
      } catch (e) {
        // DataDevice.writeFile cannot overwrite; write a fresh temp file and cp it in the guest.
        const tmp = '.h-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        await p.data.writeFile('/' + tmp, content);
        await this.run('cp ' + sq('/data/' + tmp) + ' ' + sq('/data/' + name) + ' && rm -f ' + sq('/data/' + tmp));
      }
      return { name, bytes: content.length };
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
