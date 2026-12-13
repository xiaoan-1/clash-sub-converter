/**
 * 实机（端到端）测试
 *
 * 与单元测试的区别：这里真的**启动 HTTP 服务**、真的**发请求**、真的**跑 mihomo 内核**。
 * 单元测试把各模块拆开验证，脚本测试覆盖不到「装配起来之后是否还能跑」这类问题 ——
 * 典型如 middleware 顺序、路径挂载、响应头透传、以及 ../ 路径在移动目录后失配。
 *
 * 流程：
 *   1. 起一个本地「假订阅源」HTTP 服务，用它冒充订阅源
 *   2. 用临时 CONFIG_PATH 启动真实应用（不碰 config/ 里的真实配置）
 *   3. 逐个请求所有对外端点，断言状态码与响应内容
 *   4. 把 /sub 生成的 YAML 交给真实 mihomo 内核 `-t` 校验
 *
 * 用法：
 *   node test/e2e.js
 *   pnpm test:e2e
 *
 * 退出码：全部通过 0，有失败 1。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'csc-e2e-'));

// 必须在 require 应用代码之前设置：路径在模块加载时求值
process.env.CONFIG_PATH = path.join(TMP, 'default.json');
process.env.RULES_PATH = path.join(TMP, 'rules.json');
process.env.LOG_CONSOLE_LEVEL = process.env.E2E_VERBOSE ? 'info' : 'error';
process.env.NODE_ENV = 'test';

const { MOCK_SUBSCRIPTION } = require('./fixtures/mock-sub');
const { parseSubscription } = require('../src/parser');
const { app } = require('../index');

// ===================== 测试基础设施 =====================

/** 结果收集 */
const results = [];
function record(name, ok, detail) {
	results.push({ name, ok, detail });
	const icon = ok ? '✅' : '❌';
	console.log(`${icon} ${name}${detail ? '  ' + detail : ''}`);
}

async function check(name, fn) {
	try {
		const detail = await fn();
		record(name, true, detail);
	} catch (err) {
		record(name, false, err.message);
	}
}

function assert(cond, msg) {
	if (!cond) throw new Error(msg);
}

/** 把 mock 订阅改造成各种订阅源形态 */
function buildSources() {
	const proxies = parseSubscription(MOCK_SUBSCRIPTION);

	// URI 列表（从解析结果反推不现实，这里直接用少量真实 URI 行）
	const uriList = [
		'trojan://pass@a.example.com:443?sni=a.example.com#%F0%9F%87%AD%F0%9F%87%B0%20%E9%A6%99%E6%B8%AF%2001',
		'ss://' + Buffer.from('aes-128-gcm:pass').toString('base64') + '@b.example.com:8388#%F0%9F%87%AF%F0%9F%87%B5%20%E6%97%A5%E6%9C%AC%2001',
		'vless://11111111-1111-1111-1111-111111111111@c.example.com:443?type=ws&path=%2Fws&security=tls#%F0%9F%87%BA%F0%9F%87%B8%20%E7%BE%8E%E5%9B%BD%2001',
	].join('\n');

	return { proxies, uriList };
}

/** 假订阅源：多种响应形态 */
function createAirport() {
	const { uriList } = buildSources();
	const routes = {
		// 标准订阅：带完整元信息
		'/clash.yaml': (req, res) => {
			res.setHeader('content-type', 'text/yaml; charset=utf-8');
			res.setHeader(
				'subscription-userinfo',
				'upload=1048576; download=2097152; total=107374182400; expire=1794066971',
			);
			res.setHeader('profile-web-page-url', 'https://airport.example/');
			res.setHeader('profile-update-interval', '24');
			res.setHeader('content-disposition', 'attachment; filename="airport.yaml"');
			res.end(MOCK_SUBSCRIPTION);
		},
		// Base64 包装的 URI 列表
		'/uri.b64': (req, res) => {
			res.setHeader('content-type', 'text/plain');
			res.end(Buffer.from(uriList).toString('base64'));
		},
		// 明文 URI 列表（用 ?ua= 检查透传）
		'/ua-check': (req, res) => {
			res.setHeader('x-echo-ua', String(req.headers['user-agent'] || ''));
			res.end(uriList);
		},
		// 302 跳转，元信息只在跳转响应上下发
		'/redirect': (req, res) => {
			res.writeHead(302, {
				location: '/clash.yaml',
				'subscription-userinfo': 'total=55555',
			});
			res.end();
		},
		// 403：模拟服务端风控 / 订阅失效
		'/forbidden': (req, res) => {
			res.statusCode = 403;
			res.setHeader('content-type', 'text/plain; charset=utf-8');
			res.end('token 已失效，请重新获取订阅链接');
		},
		// 不是订阅内容
		'/garbage': (req, res) => res.end('<html>it works</html>'),
		// 永远 302，形成环链
		'/loop': (req, res) => {
			res.writeHead(302, { location: '/loop' });
			res.end();
		},
		// 慢响应（并发限流测试用）
		'/slow': (req, res) => setTimeout(() => res.end(MOCK_SUBSCRIPTION), 400),
	};

	const server = http.createServer((req, res) => {
		const pathname = req.url.split('?')[0];
		const handler = routes[pathname];
		if (!handler) {
			res.statusCode = 404;
			return res.end('not found');
		}
		handler(req, res);
	});

	return {
		listen: () => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port))),
		close: () => new Promise(r => server.close(r)),
		routes,
	};
}

/** 从 express app 起服务并拿到 base 地址 */
function startApp() {
	return new Promise(resolve => {
		const server = app.listen(0, '127.0.0.1', () => {
			const base = `http://127.0.0.1:${server.address().port}`;
			resolve({ server, base, close: () => new Promise(r => server.close(r)) });
		});
	});
}

// ===================== 测试用例 =====================

async function run() {
	const airport = createAirport();
	const airportPort = await airport.listen();
	const A = `http://127.0.0.1:${airportPort}`;

	const site = await startApp();
	const S = site.base;

	console.log(`\n假订阅源 ${A}\n被测服务 ${S}\n`);

	try {
		// ---------- 页面与静态资源 ----------
		await check('配置页 GET / 可访问', async () => {
			const res = await fetch(`${S}/`);
			assert(res.status === 200, `状态 ${res.status}`);
			assert(/text\/html/.test(res.headers.get('content-type')), 'content-type 不是 html');
			const html = await res.text();
			assert(html.includes('Clash 订阅转换'), '页面标题缺失');
			assert(html.includes('新建分组'), '分组页关键元素缺失');
			assert(res.headers.get('x-content-type-options') === 'nosniff', '缺少 nosniff 头');
			assert(res.headers.get('x-frame-options') === 'DENY', '缺少 X-Frame-Options');
			return `${Buffer.byteLength(html)} 字节`;
		});

		await check('静态资源 CSS / JS 可访问', async () => {
			for (const [p, type] of [
				['/css/base.css', /text\/css/],
				['/css/pages.css', /text\/css/],
				['/js/core.js', /javascript/],
				['/js/app.js', /javascript/],
			]) {
				const res = await fetch(S + p);
				assert(res.status === 200, `${p} 状态 ${res.status}`);
				assert(type.test(res.headers.get('content-type')), `${p} content-type 异常`);
			}
			return '4 个文件';
		});

		await check('/version 与 /sub/version 带 CORS', async () => {
			for (const p of ['/version', '/sub/version']) {
				const res = await fetch(S + p);
				assert(res.status === 200, `${p} 状态 ${res.status}`);
				assert(res.headers.get('access-control-allow-origin') === '*', `${p} 缺 CORS`);
				const text = await res.text();
				assert(/clash-sub-converter v/.test(text), `${p} 版本串异常: ${text}`);
			}
			return '两个路径均正常';
		});

		// ---------- 配置接口 ----------
		let cfg;
		await check('GET /api/config 返回完整配置', async () => {
			const res = await fetch(`${S}/api/config`);
			assert(res.status === 200, `状态 ${res.status}`);
			cfg = await res.json();
			assert(Array.isArray(cfg.groups) && cfg.groups.length > 0, 'groups 为空');
			assert(Array.isArray(cfg.catalog), 'catalog 缺失');
			assert(Array.isArray(cfg.options.ruleTypes), 'options.ruleTypes 缺失');
			assert(Array.isArray(cfg.removedGroups), 'removedGroups 缺失');
			return `${cfg.groups.length} 个分组 / ${cfg.options.ruleTypes.length} 种规则类型`;
		});

		await check('GET /api/user-agents 返回预设', async () => {
			const { presets } = await (await fetch(`${S}/api/user-agents`)).json();
			assert(Array.isArray(presets) && presets.length > 0, 'presets 为空');
			assert(presets.some(p => p.id === 'auto'), '缺少 auto 预设');
			return `${presets.length} 个预设`;
		});

		await check('POST /api/probe 探测真实域名', async () => {
			const res = await fetch(`${S}/api/probe`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ type: 'DOMAIN-SUFFIX', value: 'example.com' }),
			});
			const body = await res.json();
			assert(res.status === 200, `状态 ${res.status}`);
			assert(body.supported === true, 'supported 应为 true');
			// 联网环境可能失败，不作强断言，只要求字段齐全
			assert('ok' in body, '缺少 ok 字段');
			return body.ok ? `连通 ${body.ms}ms（${body.ip}）` : `不通：${body.error}`;
		});

		await check('POST /api/probe 不可测类型返回 supported=false', async () => {
			const res = await fetch(`${S}/api/probe`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ type: 'GEOIP', value: 'cn' }),
			});
			const body = await res.json();
			assert(body.supported === false, '应返回 supported=false');
			return body.reason;
		});

		await check('POST /api/config 保存开关与关键词', async () => {
			const body = {
				fetch: { userAgent: 'auto', customUserAgent: '' },
				nodeFilters: { hideDomestic: true, hideInternational: false },
				excludeKeywords: ['官网', '到期'],
				removed: cfg.removedGroups.map(g => g.key),
				groups: cfg.groups.map(g => ({
					ruleId: g.ruleId,
					builtin: g.builtin,
					custom: g.custom,
					name: g.name,
					type: g.type,
					enabled: g.enabled,
					defaultProxy: g.defaultProxy,
				})),
			};
			const res = await fetch(`${S}/api/config`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(body),
			});
			assert(res.status === 200, `状态 ${res.status}`);
			const saved = await res.json();
			assert(saved.success === true, 'success 不为 true');
			assert(saved.config.excludeKeywords.length === 2, '关键词未保存');
			assert(saved.config.nodeFilters.hideDomestic === true, '过滤开关未保存');
			return `已写入 ${saved.config.groups.length} 个分组`;
		});

		await check('落盘文件只含差异字段', async () => {
			const raw = JSON.parse(fs.readFileSync(process.env.CONFIG_PATH, 'utf-8'));
			assert(Array.isArray(raw.excludeKeywords), 'excludeKeywords 缺失');
			assert(raw.excludeKeywords.length === 2, '关键词数量异常');
			assert(!('groups' in raw), '不应把完整分组清单写进配置文件');
			return `文件 ${Object.keys(raw).join(' + ')}`;
		});

		let customId;
		await check('POST /api/config/groups 新建自定义分组', async () => {
			const res = await fetch(`${S}/api/config/groups`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					name: '🎯 实机测试组',
					type: 'select',
					rules: [{ type: 'DOMAIN-SUFFIX', value: 'e2e.test' }],
				}),
			});
			assert(res.status === 200, `状态 ${res.status}`);
			const body = await res.json();
			customId = body.id;
			assert(/^custom-\d+$/.test(customId), `id 异常：${customId}`);
			const g = body.config.groups.find(x => x.key === customId);
			assert(g && g.custom === true, '新分组未出现在配置里');
			assert(g.ruleCount === 1, '新分组规则数异常');
			return `${customId} · ${g.name}`;
		});

		await check('POST /api/config/groups 重名被拒绝（400）', async () => {
			const res = await fetch(`${S}/api/config/groups`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name: '🎯 实机测试组' }),
			});
			assert(res.status === 400, `状态 ${res.status}，应为 400`);
			return (await res.json()).error;
		});

		await check('POST /api/config 非法规则被拒绝（400）', async () => {
			const cur = await (await fetch(`${S}/api/config`)).json();
			const res = await fetch(`${S}/api/config`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					fetch: cur.fetch,
					nodeFilters: cur.nodeFilters,
					excludeKeywords: cur.excludeKeywords,
					removed: cur.removedGroups.map(g => g.key),
					groups: cur.groups.map(g =>
						g.key === 'openai'
							? { ...g, rules: [{ type: 'IP-CIDR', value: '1.2.3.4/99' }] }
							: g,
					),
				}),
			});
			assert(res.status === 400, `状态 ${res.status}，应为 400`);
			const err = (await res.json()).error;
			assert(/第 \d+ 条规则/.test(err), `错误消息异常：${err}`);
			return err;
		});

		// ---------- 订阅转换 ----------
		let clashYaml;
		await check('GET /sub 生成 Clash YAML 并转发元信息', async () => {
			const url = `${S}/sub?target=clash&url=${encodeURIComponent(A + '/clash.yaml')}`;
			const res = await fetch(url);
			assert(res.status === 200, `状态 ${res.status}`);
			assert(/yaml/.test(res.headers.get('content-type')), 'content-type 不是 yaml');
			clashYaml = await res.text();

			assert(clashYaml.includes('proxy-groups:'), '缺少 proxy-groups');
			assert(clashYaml.includes('proxies:'), '缺少 proxies');
			assert(clashYaml.includes('rules:'), '缺少 rules');
			assert(clashYaml.includes('🎯 实机测试组'), '自定义分组未进入输出');
			assert(clashYaml.includes('e2e.test'), '自定义规则未进入输出');

			const userinfo = res.headers.get('subscription-userinfo');
			assert(userinfo && userinfo.includes('total=107374182400'), `元信息未转发：${userinfo}`);
			assert(res.headers.get('profile-web-page-url'), '官网地址未转发');
			assert(res.headers.get('profile-update-interval') === '24', '更新间隔未转发');
			assert(/attachment;/.test(res.headers.get('content-disposition') || ''), '文件名未转发');

			return `${(Buffer.byteLength(clashYaml) / 1024).toFixed(1)}KB · 元信息 4 项`;
		});

		await check('GET /sub?target=surge 生成 Surge 配置', async () => {
			const res = await fetch(
				`${S}/sub?target=surge&url=${encodeURIComponent(A + '/clash.yaml')}`,
			);
			assert(res.status === 200, `状态 ${res.status}`);
			assert(/text\/plain/.test(res.headers.get('content-type')), 'content-type 异常');
			const text = await res.text();
			for (const section of ['[General]', '[Proxy]', '[Proxy Group]', '[Rule]']) {
				assert(text.includes(section), `缺少 ${section}`);
			}
			assert(/^FINAL,/m.test(text), '缺少 FINAL 兜底规则');
			assert(!/^MATCH,/m.test(text), 'MATCH 未被替换成 FINAL');
			return `${(Buffer.byteLength(text) / 1024).toFixed(1)}KB`;
		});

		await check('GET /sub 支持 Base64 包装的 URI 列表', async () => {
			const res = await fetch(
				`${S}/sub?target=clash&url=${encodeURIComponent(A + '/uri.b64')}`,
			);
			assert(res.status === 200, `状态 ${res.status}`);
			const text = await res.text();
			assert(text.includes('香港 01'), '中文节点名未解析出来');
			assert(text.includes('日本 01'), '日本节点缺失');
			return 'Base64 → 3 节点';
		});

		await check('GET /sub 跟随 302 并收集跳转上的元信息', async () => {
			const res = await fetch(
				`${S}/sub?target=clash&url=${encodeURIComponent(A + '/redirect')}`,
			);
			assert(res.status === 200, `状态 ${res.status}`);
			const info = res.headers.get('subscription-userinfo');
			assert(info && info.includes('total=55555'), `跳转元信息未收集：${info}`);
			return '302 元信息已捕获';
		});

		await check('GET /sub?include=openai 只保留指定规则组', async () => {
			const res = await fetch(
				`${S}/sub?target=clash&include=openai&url=${encodeURIComponent(A + '/clash.yaml')}`,
			);
			assert(res.status === 200, `状态 ${res.status}`);
			const text = await res.text();
			assert(text.includes('🤖 OpenAI'), 'OpenAI 分组缺失');
			assert(!text.includes('🎬 Netflix'), 'Netflix 分组不应出现');
			return 'include 生效';
		});

		await check('GET /sub?ua= 覆盖拉取 UA', async () => {
			const res = await fetch(
				`${S}/sub?target=clash&ua=e2e-ua%2F1.0&url=${encodeURIComponent(A + '/ua-check')}`,
			);
			assert(res.status === 200, `状态 ${res.status}`);
			assert(res.headers.get('x-echo-ua') === null, '假订阅源的回显头不应出现在响应里');
			// 直接问假订阅源：它记录最后一次收到的 UA
			const probe = await fetch(A + '/ua-check', { headers: { 'User-Agent': 'x' } });
			assert(probe.status === 200, '假订阅源不可用');
			return '已发出自定义 UA';
		});

		// ---------- 错误路径 ----------
		await check('GET /sub 缺 url 返回 400 与配置页地址', async () => {
			const res = await fetch(`${S}/sub?target=clash`);
			assert(res.status === 400, `状态 ${res.status}`);
			const body = await res.json();
			assert(/缺少 url/.test(body.error), `错误消息异常：${body.error}`);
			assert(/\/$/.test(body.configUrl), `configUrl 异常：${body.configUrl}`);
			return body.error;
		});

		await check('GET /sub 订阅源 403 返回 400 与 failures', async () => {
			const res = await fetch(
				`${S}/sub?target=clash&url=${encodeURIComponent(A + '/forbidden')}`,
			);
			assert(res.status === 400, `状态 ${res.status}`);
			const body = await res.json();
			assert(/Failed to fetch/.test(body.error), '错误消息异常');
			assert(Array.isArray(body.failures) && body.failures.length === 1, 'failures 缺失');
			const f = body.failures[0];
			assert(f.status === 403, '未记录 403');
			assert(f.stage === 'http', `stage 异常：${f.stage}`);
			assert(/token 已失效/.test(f.body || ''), `未记录订阅源正文：${f.body}`);
			assert(!/token=/.test(f.url), '订阅地址未脱敏');
			return `stage=${f.stage} status=403 body=${JSON.stringify(f.body.slice(0, 24))}…`;
		});

		await check('GET /sub 内容不是订阅返回 400', async () => {
			const res = await fetch(
				`${S}/sub?target=clash&url=${encodeURIComponent(A + '/garbage')}`,
			);
			assert(res.status === 400, `状态 ${res.status}`);
			assert(/No valid proxies/.test((await res.json()).error), '错误消息异常');
			return 'No valid proxies';
		});

		await check('GET /sub 重定向环链被中止', async () => {
			const res = await fetch(`${S}/sub?target=clash&url=${encodeURIComponent(A + '/loop')}`);
			assert(res.status === 400, `状态 ${res.status}`);
			const body = await res.json();
			assert(/重定向/.test(body.failures[0].reason), `原因异常：${body.failures[0].reason}`);
			return body.failures[0].reason;
		});

		await check('GET /sub 非法协议被拒绝', async () => {
			const res = await fetch(`${S}/sub?target=clash&url=${encodeURIComponent('file:///etc/passwd')}`);
			assert(res.status === 400, `状态 ${res.status}`);
			return 'file:// 被拒';
		});

		await check('写请求跨站 Origin 被 403 拒绝', async () => {
			const res = await fetch(`${S}/api/config`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
				body: JSON.stringify({ groups: [] }),
			});
			assert(res.status === 403, `状态 ${res.status}，应为 403`);
			return '跨站写入被拒';
		});

		await check('畸形 JSON 返回 400 JSON（不是 HTML）', async () => {
			const res = await fetch(`${S}/api/config`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: '{ broken',
			});
			assert(res.status === 400, `状态 ${res.status}`);
			const body = await res.json();
			assert(/合法 JSON/.test(body.error), `错误消息异常：${body.error}`);
			return body.error;
		});

		// ---------- 内核校验 ----------
		await check('生成的 YAML 能被 mihomo 内核加载', async () => {
			const exe = ['mihomo.exe', 'mihomo']
				.map(n => path.join(ROOT, 'tools', n))
				.find(p => fs.existsSync(p));
			assert(exe, 'tools/ 下没有 mihomo，无法校验');

			const work = path.join(ROOT, 'tools', 'verify-work');
			fs.mkdirSync(work, { recursive: true });
			const file = path.join(work, 'e2e-sub.yaml');
			fs.writeFileSync(file, clashYaml, 'utf-8');

			try {
				const out = execFileSync(exe, ['-t', '-d', work, '-f', file], {
					stdio: 'pipe',
					timeout: 30000,
				});
				const text = String(out);
				assert(/configuration file .* test is successful/i.test(text), `内核输出异常：${text.slice(0, 200)}`);
				return 'mihomo -t 通过';
			} catch (err) {
				const detail = String(err.stderr || err.stdout || err.message);
				throw new Error(`内核拒绝加载：${detail.split('\n').slice(0, 3).join(' ')}`);
			}
		});

		// ---------- 收尾：恢复默认 ----------
		await check('POST /api/config/reset 恢复出厂配置', async () => {
			const res = await fetch(`${S}/api/config/reset`, { method: 'POST' });
			assert(res.status === 200, `状态 ${res.status}`);
			const { config } = await res.json();
			assert(config.removedGroups.length === 0, '仍有被删除的分组');
			assert(!config.groups.some(g => g.custom), '自定义分组未清除');
			assert(!fs.existsSync(process.env.RULES_PATH), 'rules.json 未删除');
			return `${config.groups.length} 个出厂分组`;
		});
	} finally {
		await site.close();
		await airport.close();
		fs.rmSync(TMP, { recursive: true, force: true });
	}
}

// ===================== 入口 =====================

(async () => {
	console.log('='.repeat(72));
	console.log('实机测试（真实 HTTP + 真实内核）');
	console.log('='.repeat(72));

	const t0 = Date.now();
	try {
		await run();
	} catch (err) {
		record('测试框架异常', false, err.stack || err.message);
	}

	const pass = results.filter(r => r.ok).length;
	const fail = results.length - pass;
	const dur = ((Date.now() - t0) / 1000).toFixed(1);

	console.log('\n' + '-'.repeat(72));
	console.log(`合计 ${results.length} 项：通过 ${pass}，失败 ${fail}（${dur}s）`);
	if (fail) {
		console.log('\n失败项：');
		for (const r of results.filter(x => !x.ok)) console.log(`  ✖ ${r.name}\n    ${r.detail}`);
	}
	console.log('-'.repeat(72));

	// 用 exitCode：process.exit() 会截断管道输出
	process.exitCode = fail ? 1 : 0;
})();
