/**
 * 模块 10：进程入口（index.js）
 *
 * 验证中间件顺序与安全行为：静态页、版本探测、安全响应头、/sub 的 CORS、
 * 写请求来源校验、并发转换限流、未匹配路径。
 */

process.env.LOG_CONSOLE_LEVEL = 'error';
process.env.MAX_CONCURRENT_CONVERTS = '1';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('node:http');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'csc-entry-'));
process.env.CONFIG_PATH = path.join(TMP, 'default.json');
process.env.RULES_PATH = path.join(TMP, 'rules.json');

const { app } = require('../../index');
const pkg = require('../../package.json');

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const SUB_BODY = [
	'proxies:',
	'  - name: "🇭🇰 香港 01"',
	'    type: trojan',
	'    server: a.com',
	'    port: 443',
	'    password: pw',
].join('\n');

async function withServer(fn, routes = {}) {
	const airport = http.createServer((req, res) => {
		const h = routes[req.url];
		if (!h) {
			res.statusCode = 404;
			return res.end('nf');
		}
		h(req, res);
	});
	await new Promise(r => airport.listen(0, '127.0.0.1', r));
	const airportBase = `http://127.0.0.1:${airport.address().port}`;

	const server = await new Promise(resolve => {
		const s = app.listen(0, '127.0.0.1', () => resolve(s));
	});
	const base = `http://127.0.0.1:${server.address().port}`;
	try {
		return await fn(base, airportBase);
	} finally {
		await new Promise(r => server.close(r));
		await new Promise(r => airport.close(r));
	}
}

// ===================== 静态页与版本 =====================

test('入口：GET / 返回配置页与安全响应头', () =>
	withServer(async base => {
		const res = await fetch(`${base}/`);
		assert.equal(res.status, 200);
		assert.match(res.headers.get('content-type'), /text\/html/);
		const html = await res.text();
		assert.match(html, /Clash 订阅转换/);

		assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
		assert.equal(res.headers.get('x-frame-options'), 'DENY');
		assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
	}));

test('入口：/version 与 /sub/version 输出后端版本且有 CORS', () =>
	withServer(async base => {
		for (const p of ['/version', '/sub/version']) {
			const res = await fetch(base + p);
			assert.equal(res.status, 200);
			assert.equal(res.headers.get('access-control-allow-origin'), '*');
			const text = await res.text();
			assert.match(text, new RegExp(`v${pkg.version.replace(/\./g, '\\.')}`));
		}
	}));

test('入口：静态资源可访问', () =>
	withServer(async base => {
		const res = await fetch(`${base}/css/base.css`);
		assert.equal(res.status, 200);
		assert.match(res.headers.get('content-type'), /text\/css/);
	}));

// ===================== CORS / 来源校验 =====================

test('入口：/sub 开启 CORS 并暴露订阅信息头', () =>
	withServer(async base => {
		const res = await fetch(`${base}/sub`);
		assert.equal(res.headers.get('access-control-allow-origin'), '*');
		assert.match(
			res.headers.get('access-control-expose-headers'),
			/subscription-userinfo/,
		);
		// 缺 url → 400
		assert.equal(res.status, 400);
	}));

test('入口：/sub 的 OPTIONS 预检返回 200', () =>
	withServer(async base => {
		const res = await fetch(`${base}/sub`, { method: 'OPTIONS' });
		assert.equal(res.status, 200);
	}));

test('入口：写请求 Origin 与本站不符时 403', () =>
	withServer(async base => {
		const res = await fetch(`${base}/api/config`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Origin: 'https://evil.example',
			},
			body: JSON.stringify({ groups: [] }),
		});
		assert.equal(res.status, 403);
		assert.match((await res.json()).error, /跨站/);
	}));

test('入口：写请求 Origin 与本站一致时放行', () =>
	withServer(async base => {
		const res = await fetch(`${base}/api/config`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Origin: base,
			},
			body: JSON.stringify({ groups: [] }),
		});
		// 缺 groups 数组内容被视为无效配置 → 400，但不再是 403
		assert.notEqual(res.status, 403);
	}));

// ===================== 并发限流 =====================

test('入口：并发转换超过上限时返回 503 与 Retry-After', () =>
	withServer(
		async (base, airport) => {
			const url = `${base}/sub?target=clash&url=${encodeURIComponent(airport + '/slow')}`;
			const [a, b] = await Promise.all([fetch(url), fetch(url)]);
			const statuses = [a.status, b.status].sort();
			assert.deepEqual(statuses, [200, 503], `实际状态 ${statuses}`);
			const limited = a.status === 503 ? a : b;
			assert.equal(limited.headers.get('retry-after'), '5');
		},
		{
			'/slow': (req, res) => {
				setTimeout(() => res.end(SUB_BODY), 250);
			},
		},
	));

// ===================== 未匹配 =====================

test('入口：未知路径返回 404', () =>
	withServer(async base => {
		const res = await fetch(`${base}/nope`);
		assert.equal(res.status, 404);
	}));

test('入口：JSON 解析失败返回 400 JSON 而非 HTML', () =>
	withServer(async base => {
		const res = await fetch(`${base}/api/config`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: '{ broken',
		});
		assert.equal(res.status, 400);
		assert.match((await res.json()).error, /合法 JSON/);
	}));
