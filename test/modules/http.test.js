/**
 * 模块 8：订阅拉取（src/http/fetch.js）
 *
 * 用本地 HTTP 服务器模拟订阅源，覆盖：元信息解析、跨跳收集、重定向、错误诊断、
 * 体积上限、超时预算、UA 透传与响应头转发。
 */

process.env.LOG_CONSOLE_LEVEL = 'error';
// 体积上限调小，便于测试「正文过大」；不影响其它模块（独立测试进程）
process.env.MAX_SUB_BYTES = '1024';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const {
	requestSubscription,
	applySubscriptionHeaders,
	MAX_URLS,
	TOTAL_TIMEOUT_MS,
	newDeadline,
} = require('../../src/http/fetch');

/** 起一个按路由表响应的本地服务器 */
async function withServer(routes, fn) {
	const server = http.createServer((req, res) => {
		const handler = routes[req.url] || routes['*'];
		if (!handler) {
			res.statusCode = 404;
			return res.end('not found');
		}
		handler(req, res);
	});
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${server.address().port}`;
	try {
		return await fn(base);
	} finally {
		await new Promise(r => server.close(r));
	}
}

// ===================== 成功路径 =====================

test('拉取：成功返回正文并解析元信息头', () =>
	withServer(
		{
			'/sub': (req, res) => {
				res.setHeader('subscription-userinfo', 'upload=1; download=2; total=100; expire=1794066971');
				res.setHeader('profile-web-page-url', 'https://airport.example');
				res.setHeader('profile-update-interval', '24');
				res.setHeader('content-disposition', 'attachment; filename="airport.yaml"');
				res.setHeader('content-type', 'text/yaml');
				res.end('proxies: []');
			},
		},
		async base => {
			const r = await requestSubscription(`${base}/sub`);
			assert.equal(r.text, 'proxies: []');
			assert.deepEqual(r.userInfo, { upload: 1, download: 2, total: 100, expire: 1794066971 });
			assert.equal(r.homeUrl, 'https://airport.example/');
			assert.equal(r.updateInterval, '24');
			assert.equal(r.fileName, 'airport.yaml');
		},
	));

test('拉取：UA 来自配置并透传给订阅源', async () => {
	let seenUA = '';
	await withServer(
		{
			'/sub': (req, res) => {
				seenUA = req.headers['user-agent'];
				res.end('ok');
			},
		},
		async base => {
			await requestSubscription(`${base}/sub`, {
				fetchCfg: { userAgent: 'custom', customUserAgent: 'my-client/1.0' },
			});
		},
	);
	assert.equal(seenUA, 'my-client/1.0');
});

test('拉取：auto 模式透传调用方代理客户端 UA', async () => {
	let seenUA = '';
	await withServer(
		{
			'/sub': (req, res) => {
				seenUA = req.headers['user-agent'];
				res.end('ok');
			},
		},
		async base => {
			await requestSubscription(`${base}/sub`, {
				fetchCfg: { userAgent: 'auto' },
				callerUA: 'clash-verge/v2.4.7',
			});
		},
	);
	assert.equal(seenUA, 'clash-verge/v2.4.7');
});

// ===================== 重定向 =====================

test('拉取：元信息只在 302 上时也能收集到', () =>
	withServer(
		{
			'/sub': (req, res) => {
				// 第一跳下发元信息，最终 200 没有
				res.writeHead(302, {
					location: '/final',
					'subscription-userinfo': 'total=42',
				});
				res.end();
			},
			'/final': (req, res) => res.end('proxies: []'),
		},
		async base => {
			const r = await requestSubscription(`${base}/sub`);
			assert.equal(r.text, 'proxies: []');
			assert.deepEqual(r.userInfo, { total: 42 });
		},
	));

test('拉取：重定向超过次数上限报错', () =>
	withServer(
		{
			'*': (req, res) => {
				res.writeHead(302, { location: '/loop' });
				res.end();
			},
		},
		async base => {
			await assert.rejects(requestSubscription(`${base}/loop`), err => {
				assert.equal(err.stage, 'http');
				assert.match(err.message, /重定向超过/);
				return true;
			});
		},
	));

test('拉取：302 缺少 Location 报错', () =>
	withServer(
		{
			'/sub': (req, res) => {
				res.writeHead(302);
				res.end();
			},
		},
		async base => {
			await assert.rejects(requestSubscription(`${base}/sub`), /缺少 Location/);
		},
	));

test('拉取：重定向到非 http 协议被拒绝', () =>
	withServer(
		{
			'/sub': (req, res) => {
				res.writeHead(302, { location: 'file:///etc/passwd' });
				res.end();
			},
		},
		async base => {
			await assert.rejects(requestSubscription(`${base}/sub`), err => {
				assert.equal(err.stage, 'guard');
				assert.match(err.message, /重定向地址非法/);
				return true;
			});
		},
	));

// ===================== 错误路径 =====================

test('拉取：非法订阅地址在 guard 阶段被拒，不发请求', async () => {
	await assert.rejects(requestSubscription('file:///etc/passwd'), err => {
		assert.equal(err.stage, 'guard');
		assert.match(err.message, /仅支持 http/);
		return true;
	});
});

test('拉取：4xx 带状态码、正文摘要与排查提示', () =>
	withServer(
		{
			'/sub': (req, res) => {
				res.statusCode = 403;
				res.setHeader('server', 'cloudflare');
				res.end('token 已失效，请重新获取订阅链接');
			},
		},
		async base => {
			await assert.rejects(requestSubscription(`${base}/sub`), err => {
				assert.equal(err.status, 403);
				assert.equal(err.stage, 'http');
				assert.match(err.responseBody, /token 已失效/);
				assert.match(err.hint, /UA|失效|禁止/);
				return true;
			});
		},
	));

test('拉取：响应体超过上限时中止', () =>
	withServer(
		{
			'/sub': (req, res) => {
				res.statusCode = 200;
				// 分块写入超过 1024 字节
				res.write('x'.repeat(800));
				res.write('y'.repeat(800));
				res.end();
			},
		},
		async base => {
			await assert.rejects(requestSubscription(`${base}/sub`), err => {
				assert.equal(err.stage, 'size');
				return true;
			});
		},
	));

test('拉取：连接失败时标记 stage=connect', async () => {
	// 找一个未监听端口
	const server = http.createServer();
	await new Promise(r => server.listen(0, '127.0.0.1', r));
	const port = server.address().port;
	await new Promise(r => server.close(r));

	await assert.rejects(requestSubscription(`http://127.0.0.1:${port}/sub`), err => {
		assert.equal(err.stage, 'connect');
		assert.ok(err.failReason);
		return true;
	});
});

test('拉取：预算耗尽时立即判超时', () => {
	// deadline 在过去 → budget <= 0
	return assert.rejects(
		requestSubscription('http://127.0.0.1:1/sub', { deadline: Date.now() - 1000 }),
		err => {
			assert.equal(err.stage, 'timeout');
			assert.match(err.failReason, /总时长预算/);
			return true;
		},
	);
});

// ===================== 常量与工具 =====================

test('常量：MAX_URLS / TOTAL_TIMEOUT_MS 有合理默认值，newDeadline 在未来', () => {
	assert.ok(MAX_URLS >= 1);
	assert.ok(TOTAL_TIMEOUT_MS >= 1000);
	assert.ok(newDeadline() > Date.now());
});

// ===================== 响应头转发 =====================

function mockRes() {
	const headers = {};
	return {
		headers,
		setHeader: (k, v) => {
			headers[k.toLowerCase()] = v;
		},
	};
}

test('转发：多份订阅的流量累加、其余取第一份非空', () => {
	const res = mockRes();
	applySubscriptionHeaders(res, [
		{ userInfo: { upload: 1, download: 2, total: 10 }, homeUrl: '', updateInterval: '', fileName: '' },
		{ userInfo: { upload: 3, download: 4, total: 20, expire: 100 }, homeUrl: 'https://a.example', updateInterval: '12', fileName: 'a.yaml' },
	]);
	assert.equal(res.headers['subscription-userinfo'], 'upload=4; download=6; total=30; expire=100');
	assert.equal(res.headers['profile-web-page-url'], 'https://a.example');
	assert.equal(res.headers['profile-update-interval'], '12');
	assert.match(res.headers['content-disposition'], /a\.yaml/);
});

test('转发：空元信息列表不设置任何头', () => {
	const res = mockRes();
	applySubscriptionHeaders(res, []);
	assert.deepEqual(res.headers, {});
	applySubscriptionHeaders(res, [null, {}]);
	assert.deepEqual(res.headers, {});
});

test('转发：文件名缺扩展名时按输出格式补上', () => {
	// 订阅源可能只发纯名字，不带扩展名
	const noExt = { userInfo: null, homeUrl: '', updateInterval: '', fileName: '我的订阅' };

	const clash = mockRes();
	applySubscriptionHeaders(clash, [noExt], { extension: '.yaml' });
	assert.match(
		decodeURIComponent(clash.headers['content-disposition']),
		/filename\*=UTF-8''我的订阅\.yaml/,
		`实际：${clash.headers['content-disposition']}`,
	);

	const surge = mockRes();
	applySubscriptionHeaders(surge, [noExt], { extension: '.conf' });
	assert.match(decodeURIComponent(surge.headers['content-disposition']), /我的订阅\.conf/);
});

test('转发：文件名已有扩展名时不再追加', () => {
	for (const name of ['a.yaml', 'a.yml', 'a.conf', 'a.txt', 'a.YAML']) {
		const res = mockRes();
		applySubscriptionHeaders(res, [{ fileName: name }], { extension: '.yaml' });
		const decoded = decodeURIComponent(res.headers['content-disposition']);
		assert.ok(
			decoded.includes(name) && !decoded.includes(name + '.yaml'),
			`${name} 被错误追加：${decoded}`,
		);
	}
});

test('转发：未传 extension 时保持原始文件名', () => {
	const res = mockRes();
	applySubscriptionHeaders(res, [{ fileName: '我的订阅' }]);
	const decoded = decodeURIComponent(res.headers['content-disposition']);
	assert.ok(decoded.includes('我的订阅'));
	assert.ok(!decoded.includes('我的订阅.'), '不应自行追加扩展名');
});
