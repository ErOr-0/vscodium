// Repro harness for VSCodium/vscodium#3118: launches an Electron build of VS Code / VSCodium,
// opens an integrated terminal with GPU acceleration on, and records how the WebGL glyph
// atlas canvas resolves its font.
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const [, , exe, label, modernUI, outDir] = process.argv;
fs.mkdirSync(outDir, { recursive: true });
const ud = fs.mkdtempSync('/tmp/ud-');
fs.mkdirSync(path.join(ud, 'User'), { recursive: true });
fs.writeFileSync(path.join(ud, 'User', 'settings.json'), JSON.stringify({
	'terminal.integrated.gpuAcceleration': 'on',
	'workbench.modernUI': modernUI === 'true',
	'workbench.startupEditor': 'none',
	'security.workspace.trust.enabled': false,
	'update.mode': 'none',
	'telemetry.telemetryLevel': 'off',
	'window.titleBarStyle': 'custom',
	'chat.disableAIFeatures': true,
	'workbench.tips.enabled': false,
	...JSON.parse(process.env.EXTRA_SETTINGS || '{}'),
}, null, 2));
const ws = fs.mkdtempSync('/tmp/ws-');

const result = { label, modernUI };
let app;
try {
	app = await electron.launch({
		executablePath: exe,
		args: [
			...(process.env.APP_DIR ? [process.env.APP_DIR] : []),
			'--no-sandbox', '--disable-gpu-sandbox',
			'--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist',
			'--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', '--disable-extensions',
			...(process.env.EXTRA_ARGS ? process.env.EXTRA_ARGS.split(' ') : []),
			`--user-data-dir=${ud}`, `--extensions-dir=${fs.mkdtempSync('/tmp/ext-')}`, ws,
		],
		timeout: 120000,
	});
	const page = await app.firstWindow();
	await page.waitForSelector('.monaco-workbench', { timeout: 120000 });
	await page.waitForTimeout(4000);
	result.workbenchClass = await page.evaluate(() => document.querySelector('.monaco-workbench')?.className);
	result.versions = await app.evaluate(() => process.versions).catch(e => String(e));
	result.userAgent = await page.evaluate(() => navigator.userAgent);

	// Record every canvas font assignment from now on.
	await page.evaluate(() => {
		const d = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, 'font');
		const log = (window.__fontLog = new Map());
		Object.defineProperty(CanvasRenderingContext2D.prototype, 'font', {
			configurable: true,
			get() { return d.get.call(this); },
			set(v) {
				d.set.call(this, v);
				const c = this.canvas;
				const key = JSON.stringify({
					set: v, got: d.get.call(this), connected: c.isConnected,
					sameDoc: c.ownerDocument === document, hasView: !!c.ownerDocument.defaultView,
					parent: c.parentElement ? c.parentElement.className : null,
					w: Math.round(this.measureText('W').width * 100) / 100,
				});
				log.set(key, (log.get(key) || 0) + 1);
			},
		});
	});

	await page.keyboard.press('Control+Backquote');
	await page.waitForSelector('.terminal-wrapper .xterm-screen', { timeout: 60000 });
	await page.waitForTimeout(5000);
	await page.keyboard.type(`printf '\\033[1mBOLD\\033[0m plain WWWW iiii lll\\n'`);
	await page.keyboard.press('Enter');
	await page.waitForTimeout(4000);

	result.dom = await page.evaluate(() => {
		const screen = document.querySelector('.terminal-wrapper .xterm-screen');
		const out = {};
		out.rendererIsDom = !!screen.querySelector('.xterm-rows');
		out.screenCanvases = [...screen.querySelectorAll('canvas')].map(c => ({ cls: c.className, display: c.style.display, w: c.width, h: c.height }));
		const chain = [];
		for (let el = screen; el; el = el.parentElement) {
			const cs = getComputedStyle(el);
			chain.push({ tag: el.tagName, cls: String(el.className).slice(0, 120), font: cs.font, ff: cs.fontFamily, fs: cs.fontSize, zoom: cs.zoom, ffs: cs.fontFeatureSettings, fsa: cs.fontSizeAdjust, inline: el.getAttribute('style')?.slice(0, 200) });
		}
		out.chain = chain;
		const xterm = screen.closest('.xterm');
		const tmp = [...xterm.querySelectorAll('canvas')].find(c => c.style.display === 'none');
		out.hiddenCanvasParents = [...xterm.querySelectorAll('canvas')].filter(c => c.style.display === 'none').map(c => c.parentElement.className);
		if (tmp) {
			const ctx = tmp.getContext('2d');
			out.tmpCanvasFontNow = ctx.font + ' W=' + ctx.measureText('W').width;
			ctx.font = 'normal 28px monospace';
			out.tmpCanvasAfterManualSet = ctx.font + ' W=' + ctx.measureText('W').width;
		}
		const probe = document.createElement('canvas');
		probe.style.display = 'none';
		xterm.appendChild(probe);
		const pctx = probe.getContext('2d', { willReadFrequently: true });
		pctx.font = 'normal 28px monospace';
		out.freshAttachedProbe = pctx.font + ' W=' + pctx.measureText('W').width;
		probe.remove();
		const det = document.createElement('canvas').getContext('2d');
		det.font = 'normal 28px monospace';
		out.detachedProbe = det.font + ' W=' + det.measureText('W').width;
		out.fontLog = [...window.__fontLog.entries()].map(([k, n]) => ({ ...JSON.parse(k), n }));
		out.dpr = window.devicePixelRatio;
		const fonts = [" normal 14px 'Droid Sans Mono', monospace, monospace", "normal 14px 'Droid Sans Mono', monospace, monospace", '14px monospace', 'bold 14px "Fira Code", monospace'];
		const places = {
			detached: () => null,
			xtermHidden: c => { c.style.display = 'none'; xterm.appendChild(c); },
			xtermVisible: c => { c.style.position = 'absolute'; c.style.width = c.style.height = '1px'; xterm.appendChild(c); },
			bodyHidden: c => { c.style.display = 'none'; document.body.appendChild(c); },
			bodyVisible: c => { c.style.position = 'absolute'; c.style.width = c.style.height = '1px'; document.body.appendChild(c); },
		};
		const matrix = [];
		for (const [place, setup] of Object.entries(places)) {
			for (const wrf of [false, true]) {
				for (const f of fonts) {
					const c = document.createElement('canvas'); c.width = c.height = 8;
					setup(c);
					const ctx = c.getContext('2d', wrf ? { willReadFrequently: true } : undefined);
					ctx.font = f;
					matrix.push({ place, wrf, set: f, got: ctx.font, w: Math.round(ctx.measureText('W').width * 100) / 100 });
					c.remove();
				}
			}
		}
		out.matrix = matrix;
		return out;
	});
	const term = await page.$('.terminal-wrapper');
	await term.screenshot({ path: path.join(outDir, `${label}-modernUI-${modernUI}.png`) });
	await page.screenshot({ path: path.join(outDir, `${label}-modernUI-${modernUI}-full.png`) });
} catch (e) {
	result.error = String(e && e.stack || e);
} finally {
	fs.writeFileSync(path.join(outDir, `${label}-modernUI-${modernUI}.json`), JSON.stringify(result, null, 2));
	console.log(JSON.stringify(result, null, 2).slice(0, 20000));
	await app?.close().catch(() => { });
}
