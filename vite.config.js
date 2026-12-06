import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { viteStaticCopy } from 'vite-plugin-static-copy';

export default defineConfig({
	resolve: {
		alias: {
			'/config_terminal': process.env.WEBVM_MODE == "github" ? 'config_github_terminal.js' : 'config_public_terminal.js',
			"@leaningtech/cheerpx": process.env.CX_URL ? process.env.CX_URL : "@leaningtech/cheerpx"
		}
	},
	build: {
		target: "es2022"
	},
	esbuild: {
		// Keep non-ASCII characters escaped in the output. Font Awesome icons are Private Use Area
		// codepoints and CSS is served without a charset, so raw UTF-8 is decoded as windows-1252
		// when the fetch has no encoding hint from the document, e.g. when initiated by DevTools
		charset: "ascii"
	},
	plugins: [
		sveltekit(),
		viteStaticCopy({
			targets: [
				{ src: 'tower.ico', dest: '' },
				{ src: 'scrollbar.css', dest: '' },
				{ src: 'serviceWorker.js', dest: '' },
				{ src: 'probe.html', dest: '' },
				{ src: 'probe-worker.js', dest: '' },
				{ src: 'probe-ping.txt', dest: '' },
				{ src: 'harness/index.html', dest: 'harness' },
				{ src: 'harness/agent.html', dest: 'harness' },
				{ src: 'harness/config.js', dest: 'harness' },
				{ src: 'harness/diag.js', dest: 'harness' },
				{ src: 'harness/agent.js', dest: 'harness' },
				{ src: 'harness/provider.js', dest: 'harness' },
				{ src: 'harness/models.js', dest: 'harness' },
				{ src: 'harness/custom-tools.js', dest: 'harness' },
				{ src: 'harness/web.js', dest: 'harness' },
				{ src: 'harness/mcp.js', dest: 'harness' },
				{ src: 'harness/skills.js', dest: 'harness' },
				{ src: 'harness/wasm.js', dest: 'harness' },
				{ src: 'harness/plugins.js', dest: 'harness' },
				{ src: 'harness/zip.js', dest: 'harness' },
				{ src: 'harness/editor.js', dest: 'harness' },
				{ src: 'harness/context-index.js', dest: 'harness' },
				{ src: 'harness/browserpod.js', dest: 'harness' },
				{ src: 'harness/browser-tools.js', dest: 'harness' },
				{ src: 'harness/js-exec.js', dest: 'harness' },
				{ src: 'harness/js-worker.js', dest: 'harness' },
				{ src: 'harness/vscode.js', dest: 'harness' },
				{ src: 'harness/libs.js', dest: 'harness' },
				{ src: 'harness/tscheck.js', dest: 'harness' },
				{ src: 'harness/fallback.js', dest: 'harness' },
				{ src: 'harness/offline-sw.js', dest: 'harness' },
				{ src: 'harness/vendor/', dest: 'harness' },
				{ src: 'harness/vm-worker.js', dest: 'harness' },
				{ src: 'harness/vm-main.js', dest: 'harness' },
				{ src: 'login.html', dest: '' },
				{ src: 'bpauth.html', dest: '' },
				{ src: 'assets/', dest: '' },
				{ src: 'documents/', dest: '' }
			]
		})
	]
});
