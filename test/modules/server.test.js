/**
 * 模块 9：HTTP 服务（src/server/api.js + src/server/sub.js）
 *
 * 用真实 Express 实例 + 本地假订阅源，验证配置接口与订阅转换端点的行为。
 */

process.env.LOG_CONSOLE_LEVEL = 'error';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('node:http');
const express = require('express');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'csc-server-'));
process.env.CONFIG_PATH = path.join(TMP, 'default.json');
process.env.RULES_PATH = path.join(TMP, 'rules.json');

const apiRouter = require('../../src/server/api');
const subRouter = require('../../src/server/sub');
const { resetConfig } = require('../../src/config/model');

test.after(() => {
	resetConfig();
	fs.rmSync(TMP, { recursive: true, force: true });
});

/** 起一个应用 + 假订阅源，返回 base 地址 */
async function withApp(fn, routes = {}) {
	const airport = http.createServer((req, res) => {
		const h = routes[req.url] || routes['*'];
		if (!h) {
			res.statusCode = 404;
			return res.end('nf');
		}
		h(req, res);
	});
	await new Promise(r => airport.listen(0, '127.0.0.1', r));
	const airportBase = `http://127.0.0.1:${airport.address().port}`;

	const app = express();
	app.use(express.json());
	app.use('/api', apiRouter);
	app.use('/sub', subRouter);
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

const SUB_BODY = [
	'proxies:',
	'  - name: "🇭🇰 香港 01"',
	'    type: trojan',
	'    server: a.com',
	'    port: 443',
	'    password: pw',
	'  - name: "🇯🇵 日本 01"',
	'    type: ss',
	'    server: b.com',
	'    port: 443',
	'    cipher: aes-256-gcm',
	'    password: pw',
].join('\n');

const airportRoutes = {
	'/sub.yaml': (req, res) => {
		res.setHeader('subscription-userinfo', 'upload=1; download=2; total=100');
		res.end(SUB_BODY);
	},
	'/empty.yaml': (req, res) => res.end('not a subscription at all'),
	'/broken': (req, res) => {
		res.statusCode = 403;
		res.end('token invalid');
	},
};

// ===================== /api/config =====================

test('API：GET /api/config 返回 groups / catalog / options', () =>
	withApp(async base => {
		const res = await fetch(`${base}/api/config`);
		assert.equal(res.status, 200);
		const cfg = await res.json();
		assert.ok(Array.isArray(cfg.groups) && cfg.groups.length > 0);
		assert.ok(Array.isArray(cfg.catalog));
		assert.ok(Array.isArray(cfg.options.ruleTypes));
		assert.ok(Array.isArray(cfg.removedGroups));
	}));

test('API：POST /api/config 缺 groups 返回 400', () =>
	withApp(async base => {
		const res = await fetch(`${base}/api/config`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({}),
		});
		assert.equal(res.status, 400);
		assert.match((await res.json()).error, /缺少 groups/);
	}));

test('API：POST /api/config 非法规则返回 400 且消息带序号', () =>
	withApp(async base => {
		const cfg = await (await fetch(`${base}/api/config`)).json();
		const body = {
			fetch: cfg.fetch,
			nodeFilters: cfg.nodeFilters,
			excludeKeywords: cfg.excludeKeywords,
			removed: [],
			groups: cfg.groups.map(g =>
				g.key === 'openai' ? { ...g, rules: [{ type: 'IP-CIDR', value: '1.2.3.4/33' }] } : g,
			),
		};
		const res = await fetch(`${base}/api/config`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		});
		assert.equal(res.status, 400);
		assert.match((await res.json()).error, /第 \d+ 条规则/);
	}));

test('API：POST /api/config 分组名与内置重名返回 400', () =>
	withApp(async base => {
		const cfg = await (await fetch(`${base}/api/config`)).json();
		const body = {
			...cfg,
			removed: [],
			groups: cfg.groups.map(g => (g.key === 'openai' ? { ...g, name: '💬 Telegram' } : g)),
		};
		const res = await fetch(`${base}/api/config`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body),
		});
		assert.equal(res.status, 400);
		assert.match((await res.json()).error, /重名|重复/);
	}));

test('API：POST /api/config/reset 与 /restore', () =>
	withApp(async base => {
		// 先删掉一个分组
		const cfg = await (await fetch(`${base}/api/config`)).json();
		await fetch(`${base}/api/config`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				fetch: cfg.fetch,
				nodeFilters: cfg.nodeFilters,
				excludeKeywords: cfg.excludeKeywords,
				removed: ['telegram'],
				groups: cfg.groups.filter(g => g.key !== 'telegram'),
			}),
		});
		let cur = await (await fetch(`${base}/api/config`)).json();
		assert.deepEqual(cur.removedGroups.map(g => g.key), ['telegram']);

		const restore = await fetch(`${base}/api/config/restore`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ keys: ['telegram'] }),
		});
		assert.equal(restore.status, 200);
		assert.deepEqual((await restore.json()).restored, ['telegram']);

		const reset = await fetch(`${base}/api/config/reset`, { method: 'POST' });
		cur = await (await reset.json()).config;
		assert.deepEqual(cur.removedGroups, []);
	}));

test('API：POST /api/config/groups 新建成功、重名 400', () =>
	withApp(async base => {
		const ok = await fetch(`${base}/api/config/groups`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: '🎯 API 自建' }),
		});
		assert.equal(ok.status, 200);
		const created = await ok.json();
		assert.match(created.id, /^custom-\d+$/);
		assert.ok(created.config.groups.some(g => g.key === created.id));

		const dup = await fetch(`${base}/api/config/groups`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name: '🎯 API 自建' }),
		});
		assert.equal(dup.status, 400);
	}));

test('API：GET /api/user-agents 返回预设数组', () =>
	withApp(async base => {
		const res = await fetch(`${base}/api/user-agents`);
		const body = await res.json();
		assert.ok(Array.isArray(body.presets) && body.presets.length > 0);
	}));

test('API：POST /api/probe 缺参数 400，不可测类型 supported=false', () =>
	withApp(async base => {
		const missing = await fetch(`${base}/api/probe`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({}),
		});
		assert.equal(missing.status, 400);

		const unprobeable = await fetch(`${base}/api/probe`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ type: 'DOMAIN-KEYWORD', value: 'abc' }),
		});
		const body = await unprobeable.json();
		assert.equal(body.supported, false);
	}));

// ===================== /sub =====================

test('SUB：缺 url 返回 400 且带 configUrl 提示', () =>
	withApp(async base => {
		const res = await fetch(`${base}/sub?target=clash`);
		assert.equal(res.status, 400);
		const body = await res.json();
		assert.match(body.error, /缺少 url/);
		assert.match(body.configUrl, /\/$/);
	}));

test('SUB：成功拉取并输出 Clash YAML', () =>
	withApp(
		async (base, airport) => {
			const res = await fetch(`${base}/sub?target=clash&url=${encodeURIComponent(airport + '/sub.yaml')}`);
			assert.equal(res.status, 200);
			assert.match(res.headers.get('content-type'), /yaml/);
			const text = await res.text();
			assert.match(text, /proxy-groups:/);
			assert.match(text, /🇭🇰 香港 01/);
			assert.equal(res.headers.get('subscription-userinfo'), 'upload=1; download=2; total=100');
		},
		airportRoutes,
	));

test('SUB：target=surge 输出文本并转 FINAL', () =>
	withApp(
		async (base, airport) => {
			const res = await fetch(`${base}/sub?target=surge&url=${encodeURIComponent(airport + '/sub.yaml')}`);
			assert.equal(res.status, 200);
			assert.match(res.headers.get('content-type'), /text\/plain/);
			const text = await res.text();
			assert.match(text, /\[Proxy\]/);
			assert.match(text, /FINAL,/);
		},
		airportRoutes,
	));

test('SUB：全部订阅拉取失败返回 400 并附 failures', () =>
	withApp(
		async (base, airport) => {
			const res = await fetch(`${base}/sub?target=clash&url=${encodeURIComponent(airport + '/broken')}`);
			assert.equal(res.status, 400);
			const body = await res.json();
			assert.match(body.error, /Failed to fetch/);
			assert.ok(Array.isArray(body.failures) && body.failures.length === 1);
			assert.equal(body.failures[0].status, 403);
		},
		airportRoutes,
	));

test('SUB：解析不出节点返回 400', () =>
	withApp(
		async (base, airport) => {
			const res = await fetch(`${base}/sub?target=clash&url=${encodeURIComponent(airport + '/empty.yaml')}`);
			assert.equal(res.status, 400);
			assert.match((await res.json()).error, /No valid proxies/);
		},
		airportRoutes,
	));

test('SUB：订阅份数超过上限返回 400', () =>
	withApp(async base => {
		const many = Array.from({ length: 11 }, (_, i) => `http://127.0.0.1:1/${i}`).join('|');
		const res = await fetch(`${base}/sub?target=clash&url=${encodeURIComponent(many)}`);
		assert.equal(res.status, 400);
		assert.match((await res.json()).error, /份数超过上限/);
	}));

test('SUB：include 只保留匹配的规则组', () =>
	withApp(
		async (base, airport) => {
			const res = await fetch(
				`${base}/sub?target=clash&include=openai&url=${encodeURIComponent(airport + '/sub.yaml')}`,
			);
			assert.equal(res.status, 200);
			const text = await res.text();
			assert.match(text, /🤖 OpenAI/);
			assert.ok(!text.includes('🎬 Netflix'), '未 include 的规则组不应生成');
		},
		airportRoutes,
	));

test('SUB：?ua= 会覆盖配置里的 UA', () =>
	withApp(
		async (base, airport) => {
			let seen = '';
			airportRoutes['/ua-check'] = (req, res) => {
				seen = req.headers['user-agent'];
				res.end(SUB_BODY);
			};
			const res = await fetch(
				`${base}/sub?target=clash&ua=query-ua%2F1.0&url=${encodeURIComponent(airport + '/ua-check')}`,
			);
			assert.equal(res.status, 200);
			assert.equal(seen, 'query-ua/1.0');
			delete airportRoutes['/ua-check'];
		},
		airportRoutes,
	));
