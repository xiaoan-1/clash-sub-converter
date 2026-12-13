/**
 * 单元测试（node:test）
 *
 * 覆盖那些「出错了也不会在端到端测试里暴露」的纯函数：
 *   - 订阅地址校验（格式 / 协议白名单）
 *   - 规则出口识别（no-resolve 修饰段）
 *   - 地区识别边界（CN2 GIA 不能被当成国内）
 *   - 节点 URL 解析（IPv6 方括号 / userinfo 百分号编码）
 *   - 分组引用（无悬空引用、无循环引用）
 *   - 订阅地址归一化（去空行 / 去重 / 只留 http(s) / 限制条数）
 *
 * 端到端的那部分（把配置交给真实 mihomo 加载）在 verify-with-mihomo.js 里，
 * 两者都由 `pnpm test` 执行。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// 保存测试会真的写配置文件 —— 指向临时文件，避免改动 config/default.json
process.env.CONFIG_PATH = path.join(os.tmpdir(), `csc-unit-config-${process.pid}.json`);
const { parseSubscriptionUrl } = require('../src/utils/url-check');
const {
	ruleTargetOf,
	parseRuleInput,
	composeRule,
	normalizeRuleList,
} = require('../src/rules/spec');
const { ruleManager } = require('../src/rules');
const { generateProxyGroups, isDomestic, getRegion } = require('../src/groups');
const { rulePlan } = require('../src/converter/group-plan');
const { parseNodeUrl } = require('../src/parser/utils');
const {
	readConfig,
	saveConfig,
	resetConfig,
	restoreGroups,
	createCustomGroup,
	catalog,
	CONFIG_PATH,
	RULES_PATH,
} = require('../src/config/model');
const {
	parseUserInfo,
	formatUserInfo,
	parseUpdateInterval,
	buildContentDisposition,
} = require('../src/utils/subscription-meta');
// ===================== 订阅地址校验 =====================

test('订阅地址：只校验格式与协议，不拦内网地址', () => {
	// 本服务仅限内网自用，不做 SSRF 防护 —— 内网订阅（NAS / 同机另一端口）
	// 必须能直接用，否则只能整体关掉校验。
	const allowed = [
		'http://127.0.0.1:8080/sub',
		'http://10.0.0.10:9000/sub',
		'http://nas.local/',
		'http://[::1]:8080/',
		'http://169.254.169.254/',
		'https://example.com/sub',
		'https://sub.example.com:8443/path?token=x',
	];
	for (const url of allowed) {
		assert.equal(parseSubscriptionUrl(url).ok, true, url);
	}
});

test('订阅地址：协议非 http(s) 一律拒绝', () => {
	const blocked = [
		'file:///etc/passwd',
		'gopher://example.com/',
		'ftp://x.com/a',
		'data:text/plain,x',
	];
	for (const url of blocked) {
		assert.equal(parseSubscriptionUrl(url).ok, false, url);
	}
});

test('订阅地址：空地址与畸形地址返回原因而非抛错', () => {
	const empty = parseSubscriptionUrl('');
	assert.equal(empty.ok, false);
	assert.equal(empty.reason, '订阅地址为空');

	const broken = parseSubscriptionUrl('not a url');
	assert.equal(broken.ok, false);
	assert.equal(broken.reason, '订阅地址格式非法');
});

// ===================== 规则出口识别 =====================

test('规则出口识别：支持 no-resolve / src 修饰段', () => {
	// 修饰段在 target 之后，target 必须从右往左跳过修饰段才取得到
	assert.equal(ruleTargetOf('IP-CIDR,10.0.0.0/8,DIRECT,no-resolve'), 'DIRECT');
	assert.equal(ruleTargetOf('IP-CIDR6,fc00::/7,DIRECT,no-resolve'), 'DIRECT');
	assert.equal(ruleTargetOf('GEOIP,CN,DIRECT'), 'DIRECT');
	assert.equal(ruleTargetOf('DOMAIN-SUFFIX,t.me,💬 Telegram'), '💬 Telegram');
	assert.equal(ruleTargetOf('MATCH,🐟 漏网之鱼'), '🐟 漏网之鱼');
	assert.equal(ruleTargetOf('FINAL,🐟 漏网之鱼'), '🐟 漏网之鱼');
});

test('规则出口识别：没有 target 的规则返回空串', () => {
	assert.equal(ruleTargetOf('IP-CIDR,1.2.3.4/32,no-resolve'), '');
	assert.equal(ruleTargetOf('DOMAIN,example.com'), '');
});

// ===================== 地区识别 =====================

test('地区识别：短英文关键词按词边界匹配', () => {
	// CN2 GIA 里的 CN 不是「中国大陆」，IN 不能命中 KINX
	assert.equal(isDomestic('CN2 GIA 洛杉矶'), false);
	assert.equal(isDomestic('KINX 韩国'), false);
	// 真正的国内节点
	assert.equal(isDomestic('上海 电信'), true);
	assert.equal(isDomestic('香港 01'), false);
});

test('地区识别：先匹配具体地区，再判断国内', () => {
	// 「台湾省」含「省」，「中华电信」含「电信」—— 必须判成台湾而非国内
	assert.equal(getRegion('[台湾省] 中华电信'), '🇹🇼 台湾');
	assert.equal(getRegion('🇭🇰 深港专线'), '🇭🇰 香港');
	assert.equal(getRegion('完全看不懂的名字'), null);
});

// ===================== 节点 URL 解析 =====================

test('节点 URL：IPv6 去掉方括号', () => {
	const parsed = parseNodeUrl('trojan://pw@[2001:db8::1]:443#节点');
	assert.ok(parsed);
	assert.equal(parsed.server, '2001:db8::1');
	assert.equal(parsed.name, '节点');
});

test('节点 URL：userinfo 解百分号编码', () => {
	// URL 会保留编码形态，不解码就会把 p%40ss 当作真实密码
	const parsed = parseNodeUrl('trojan://p%40ss@example.com:443#x');
	assert.equal(parsed.username, 'p@ss');
});

test('节点 URL：名称里的裸 % 不会让整条节点被丢弃', () => {
	// decodeURIComponent 遇到裸 % 会抛 URIError，必须宽容回退
	const parsed = parseNodeUrl('trojan://pw@example.com:443#100%稳定');
	assert.ok(parsed);
	assert.equal(parsed.name, '100%稳定');
});

test('节点 URL：畸形链接返回 null 而不是抛错', () => {
	assert.equal(parseNodeUrl('trojan://pw@:443'), null);
	assert.equal(parseNodeUrl('完全不是链接'), null);
});

// ===================== 分组引用 =====================

const BUILTINS = new Set(['DIRECT', 'REJECT', 'PASS', 'GLOBAL']);

/** 断言：所有分组引用的目标都存在，且分组之间没有环 */
function assertReferentialIntegrity(groups, proxyNames) {
	const byName = new Map(groups.map(g => [g.name, g]));
	const valid = new Set([...byName.keys(), ...BUILTINS, ...proxyNames]);

	for (const group of groups) {
		assert.ok(group.proxies.length > 0, `${group.name} 是空分组`);
		for (const ref of group.proxies) {
			assert.ok(valid.has(ref), `${group.name} 引用了不存在的 ${ref}`);
		}
	}

	const visiting = new Set();
	const done = new Set();
	const visit = name => {
		if (done.has(name)) return;
		assert.ok(!visiting.has(name), `分组存在循环引用：${name}`);
		visiting.add(name);
		const g = byName.get(name);
		if (g) {
			for (const ref of g.proxies) {
				if (byName.has(ref)) visit(ref);
			}
		}
		visiting.delete(name);
		done.add(name);
	};
	for (const g of groups) visit(g.name);
}

test('分组：地区分组开启后无悬空引用、无循环引用', () => {
	const proxies = [
		{ name: '🇭🇰 香港 01', type: 'vmess' },
		{ name: '🇯🇵 日本 01', type: 'vmess' },
		{ name: '上海 电信', type: 'vmess' },
		{ name: '无法识别地区的节点', type: 'vmess' },
	];
	const groups = generateProxyGroups(proxies, {
		userGroups: [{ builtin: 'regions', enabled: true, type: 'url-test' }],
	});

	assertReferentialIntegrity(
		groups,
		proxies.map(p => p.name),
	);
});

test('分组：地区分组关闭时上层分组直接列节点', () => {
	const proxies = [
		{ name: '🇭🇰 香港 01', type: 'vmess' },
		{ name: '🇯🇵 日本 01', type: 'vmess' },
	];
	const groups = generateProxyGroups(proxies, {
		userGroups: [{ builtin: 'regions', enabled: false }],
	});

	assertReferentialIntegrity(
		groups,
		proxies.map(p => p.name),
	);
	const select = groups.find(g => g.name === '🚀 节点选择');
	assert.ok(select.proxies.includes('🇭🇰 香港 01'));
});

test('分组：🐟 漏网之鱼的默认出口来自配置', () => {
	const groups = generateProxyGroups([{ name: '🇭🇰 香港 01', type: 'vmess' }], {
		userGroups: [{ builtin: 'fallback', name: '🐟 漏网之鱼', defaultProxy: 'DIRECT' }],
	});
	const fallback = groups.find(g => g.name === '🐟 漏网之鱼');
	assert.equal(fallback.proxies[0], 'DIRECT');
});

test('分组：🇨🇳 中国大陆的默认出口来自配置', () => {
	const groups = generateProxyGroups([{ name: '上海 电信', type: 'vmess' }], {
		userGroups: [{ builtin: 'domestic', name: '🇨🇳 中国大陆', defaultProxy: '上海 电信' }],
	});
	const cn = groups.find(g => g.name === '🇨🇳 中国大陆');
	assert.equal(cn.proxies[0], '上海 电信');
	assert.ok(cn.proxies.includes('DIRECT'));
});

// ===================== 规则编辑 =====================

test('规则编辑：解析与组装往返一致', () => {
	assert.deepEqual(parseRuleInput('DOMAIN,chatgpt.com'), {
		type: 'DOMAIN',
		value: 'chatgpt.com',
		target: '',
		noResolve: false,
	});
	assert.deepEqual(parseRuleInput('DOMAIN,x.com,DIRECT'), {
		type: 'DOMAIN',
		value: 'x.com',
		target: 'DIRECT',
		noResolve: false,
	});
	assert.deepEqual(parseRuleInput('IP-CIDR,10.0.0.0/8,no-resolve'), {
		type: 'IP-CIDR',
		value: '10.0.0.0/8',
		target: '',
		noResolve: true,
	});

	assert.equal(composeRule({ type: 'DOMAIN', value: 'a.com' }), 'DOMAIN,a.com');
	assert.equal(
		composeRule({ type: 'DOMAIN', value: 'a.com', target: 'DIRECT' }),
		'DOMAIN,a.com,DIRECT',
	);
	assert.equal(
		composeRule({ type: 'IP-CIDR', value: '10.0.0.0/8', noResolve: true }),
		'IP-CIDR,10.0.0.0/8,no-resolve',
	);
});

test('规则编辑：非法规则被拒绝，重复规则被合并', () => {
	assert.throws(() => normalizeRuleList([{ type: 'DOMAIN', value: 'a b.com' }]), /第 1 条规则/);
	assert.throws(() => normalizeRuleList([{ type: 'MATCH', value: 'x' }]), /类型不支持/);
	assert.deepEqual(
		normalizeRuleList([
			{ type: 'DOMAIN', value: 'a.com' },
			{ type: 'DOMAIN', value: 'a.com' },
		]),
		['DOMAIN,a.com'],
	);
});

test('规则覆盖：配置里改过的规则替换内置规则，且出口跟随分组名', () => {
	const out = ruleManager.generateRules({
		openai: true,
		groupNames: { openai: '🤖 自定义名' },
		ruleOverrides: { openai: ['DOMAIN,a.com', 'DOMAIN-SUFFIX,b.com,DIRECT'] },
	});
	assert.ok(out.includes('DOMAIN,a.com,🤖 自定义名'));
	// 显式出口不被覆盖
	assert.ok(out.includes('DOMAIN-SUFFIX,b.com,DIRECT'));
	// 未覆盖的分组规则不应出现（其余分组本次全部关闭）
	assert.ok(!out.some(r => r.includes('chatgpt.com')));
});

// ===================== 配置清单 =====================

test('配置：删除的分组不再出现在清单里，且可通过 restore 加回', () => {
	try {
		const cfg = readConfig();
		assert.ok(cfg.groups.some(g => g.key === 'telegram'));

		const saved = saveConfig({
			fetch: cfg.fetch,
			nodeFilters: cfg.nodeFilters,
			excludeKeywords: cfg.excludeKeywords,
			removed: ['telegram'],
			groups: cfg.groups.filter(g => g.key !== 'telegram'),
		});
		assert.ok(!saved.groups.some(g => g.key === 'telegram'));
		assert.deepEqual(saved.removedGroups.map(g => g.key), ['telegram']);
		assert.deepEqual(
			readConfig().groups.map(g => g.key),
			saved.groups.map(g => g.key),
		);

		// 恢复：回到出厂位置（catalog 顺序），默认值生效
		const restored = restoreGroups(['telegram']);
		assert.deepEqual(restored.restored, ['telegram']);
		assert.deepEqual(restored.config.removedGroups, []);
		assert.equal(
			restored.config.groups.map(g => g.key).join(','),
			catalog().map(g => g.key).join(','),
		);
	} finally {
		resetConfig();
	}
});

test('配置：出厂目录新增分组后无需同步，自动出现在清单里', () => {
	try {
		// 没写过任何配置时，清单就是完整出厂目录
		const keys = readConfig().groups.map(g => g.key);
		assert.deepEqual(keys, catalog().map(g => g.key));
		assert.deepEqual(readConfig().removedGroups, []);
	} finally {
		resetConfig();
	}
});

test('配置：内部锁定分组不可被删除', () => {
	try {
		const cfg = readConfig();
		const saved = saveConfig({
			fetch: cfg.fetch,
			nodeFilters: cfg.nodeFilters,
			excludeKeywords: cfg.excludeKeywords,
			removed: ['select', 'auto', 'fallback'],
			groups: cfg.groups,
		});
		assert.deepEqual(saved.removedGroups, []);
		for (const key of ['select', 'auto', 'fallback']) {
			assert.ok(saved.groups.some(g => g.key === key), `${key} 必须保留`);
		}
	} finally {
		resetConfig();
	}
});

test('配置：只与出厂值不同的字段才落盘', () => {
	const fs = require('fs');
	try {
		const cfg = readConfig();
		const saved = saveConfig({
			fetch: cfg.fetch,
			nodeFilters: cfg.nodeFilters,
			excludeKeywords: cfg.excludeKeywords,
			groups: cfg.groups,
		});
		assert.equal(saved.groups.filter(g => g.customized).length, 0);
		// 全部为出厂值时不应写 removed / overrides
		const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
		assert.ok(!('removed' in raw), '没有删除时不写 removed');
		assert.ok(!('overrides' in raw), '没有改动时不写 overrides');
	} finally {
		resetConfig();
	}
});

test('配置：改开关 / 改名 / 改出口都只记差异', () => {
	const fs = require('fs');
	try {
		const cfg = readConfig();
		const saved = saveConfig({
			fetch: cfg.fetch,
			nodeFilters: cfg.nodeFilters,
			excludeKeywords: cfg.excludeKeywords,
			groups: cfg.groups.map(g =>
				g.key === 'openai'
					? { ...g, enabled: false, name: '自定义名', defaultProxy: 'DIRECT' }
					: g,
			),
		});
		const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
		assert.deepEqual(raw.overrides, {
			openai: { name: '自定义名', enabled: false, defaultProxy: 'DIRECT' },
		});
		const g = saved.groups.find(x => x.key === 'openai');
		assert.equal(g.enabled, false);
		assert.equal(g.name, '自定义名');
		assert.equal(g.defaultProxy, 'DIRECT');
	} finally {
		resetConfig();
	}
});

test('配置：修改规则后能读回，重置后恢复内置规则', () => {
	try {
		const cfg = readConfig();
		const openai = cfg.groups.find(g => g.key === 'openai');
		openai.rules = [{ type: 'DOMAIN', value: 'chatgpt.com' }];

		const saved = saveConfig({
			fetch: cfg.fetch,
			nodeFilters: cfg.nodeFilters,
			excludeKeywords: cfg.excludeKeywords,
			groups: cfg.groups,
		});
		const after = saved.groups.find(g => g.key === 'openai');
		assert.equal(after.customized, true);
		assert.deepEqual(after.rules, [{ type: 'DOMAIN', value: 'chatgpt.com' }]);
	} finally {
		resetConfig();
	}
});

test('配置：出厂目录覆盖全部可配置规则分组', () => {
	const keys = catalog().map(g => g.key);
	assert.ok(keys.includes('common') === false, 'common 是始终启用的系统规则，不生成分组');
	assert.ok(keys.includes('openai'));
	assert.ok(keys.includes('select'));
	assert.equal(new Set(keys).size, keys.length, '分组 key 不能重复');
});

// ===================== 自定义分组 =====================

test('自定义分组：可以创建、追加在末尾，并能带规则落盘', () => {
	const fs = require('fs');
	try {
		const { id, config } = createCustomGroup({ name: '🎯 我的分组' });
		assert.ok(/^custom-\d+$/.test(id), `id 形如 custom-N，实际 ${id}`);

		const g = config.groups.find(x => x.key === id);
		assert.ok(g, '新分组应出现在生效清单里');
		assert.equal(g.name, '🎯 我的分组');
		assert.equal(g.custom, true);
		assert.equal(g.type, 'select');
		assert.equal(g.enabled, true);
		assert.equal(g.ruleCount, 0);

		// 追加在出厂分组之后
		assert.equal(config.groups[config.groups.length - 1].key, id);

		// 落盘位置：default.json 的 custom 数组
		const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
		assert.deepEqual(raw.custom, [{ id, name: '🎯 我的分组' }]);

		// 加一条规则后写进 rules.json，而不是 default.json
		const saved = saveConfig({
			fetch: config.fetch,
			nodeFilters: config.nodeFilters,
			excludeKeywords: config.excludeKeywords,
			groups: config.groups.map(x =>
				x.key === id ? { ...x, rules: [{ type: 'DOMAIN-SUFFIX', value: 'example.com' }] } : x,
			),
		});
		const rulesRaw = JSON.parse(fs.readFileSync(RULES_PATH, 'utf-8'));
		assert.deepEqual(rulesRaw[id], ['DOMAIN-SUFFIX,example.com']);
		assert.equal(saved.groups.find(x => x.key === id).ruleCount, 1);
	} finally {
		resetConfig();
	}
});

test('自定义分组：删除后从清单消失，规则也一并清掉', () => {
	const fs = require('fs');
	try {
		const { id, config } = createCustomGroup({ name: '🎯 临时分组' });
		saveConfig({
			fetch: config.fetch,
			nodeFilters: config.nodeFilters,
			excludeKeywords: config.excludeKeywords,
			groups: config.groups.map(x =>
				x.key === id ? { ...x, rules: [{ type: 'DOMAIN', value: 'a.com' }] } : x,
			),
		});

		const cur = readConfig();
		const after = saveConfig({
			fetch: cur.fetch,
			nodeFilters: cur.nodeFilters,
			excludeKeywords: cur.excludeKeywords,
			removed: cur.removedGroups.map(g => g.key),
			groups: cur.groups.filter(x => x.key !== id),
		});
		assert.ok(!after.groups.some(g => g.key === id));
		// 规则文件里不应残留已删分组的键
		assert.ok(!fs.existsSync(RULES_PATH), '没有规则时应删除 rules.json');
	} finally {
		resetConfig();
	}
});

test('自定义分组：重名被拒绝', () => {
	try {
		assert.throws(() => createCustomGroup({ name: '🤖 OpenAI' }), /已存在/);
		const { config } = createCustomGroup({ name: '🎯 A' });
		assert.ok(config.groups.some(g => g.name === '🎯 A'));
		assert.throws(() => createCustomGroup({ name: '🎯 A' }), /已存在/);
		assert.throws(() => createCustomGroup({ name: '   ' }), /不能为空/);
	} finally {
		resetConfig();
	}
});

test('自定义分组：规则进入 Clash 输出，出口是新分组名', () => {
	try {
		const { id, config } = createCustomGroup({ name: '🎯 测试组' });
		saveConfig({
			fetch: config.fetch,
			nodeFilters: config.nodeFilters,
			excludeKeywords: config.excludeKeywords,
			groups: config.groups.map(x =>
				x.key === id ? { ...x, rules: [{ type: 'DOMAIN-SUFFIX', value: 'custom.test' }] } : x,
			),
		});

		const groups = readConfig().groups.map(g => ({
			ruleId: g.ruleId,
			custom: g.custom,
			builtin: g.builtin,
			name: g.name,
			type: g.type,
			enabled: g.enabled,
			defaultProxy: g.defaultProxy,
			rules: g.rules,
		}));
		const plan = rulePlan(groups);
		const rules = ruleManager.generateRules({
			...plan.flags,
			ruleOverrides: plan.overrides,
			groupNames: plan.names,
			extraGroups: plan.extraGroups,
		});
		assert.ok(rules.includes('DOMAIN-SUFFIX,custom.test,🎯 测试组'));

		// 分组本身也要生成
		const proxyGroups = generateProxyGroups([{ name: '🇭🇰 香港 01' }], { userGroups: groups });
		const g = proxyGroups.find(x => x.name === '🎯 测试组');
		assert.ok(g, '自定义分组应出现在 proxy-groups 里');
		assert.equal(g.type, 'select');
	} finally {
		resetConfig();
	}
});
// ===================== 订阅元信息（流量 / 到期） =====================

test('订阅元信息：标准 subscription-userinfo 原样解析', () => {
	const info = parseUserInfo(
		'upload=132568703; download=4360315146; total=322122547200; expire=1794066971',
	);
	assert.deepEqual(info, {
		upload: 132568703,
		download: 4360315146,
		total: 322122547200,
		expire: 1794066971,
	});
	assert.equal(
		formatUserInfo(info),
		'upload=132568703; download=4360315146; total=322122547200; expire=1794066971',
	);
});

test('订阅元信息：expire 为毫秒时间戳时换算为秒（而不是丢掉）', () => {
	// 部分订阅源发 13 位毫秒值；按「超过 2100 年算非法」直接丢弃会造成
	// 「有流量、没有到期时间」这种最难排查的表现
	const info = parseUserInfo('total=100; expire=1794066971000');
	assert.ok(info);
	assert.equal(info.expire, 1794066971);
});

test('订阅元信息：空字段跳过，不当成 0', () => {
	const info = parseUserInfo('upload=; download=5; total=; expire=');
	assert.deepEqual(info, { download: 5 });
});

test('订阅元信息：非标准/非法值不抛错', () => {
	assert.equal(parseUserInfo(''), null);
	assert.equal(parseUserInfo('garbage'), null);
	assert.equal(parseUserInfo('total=abc'), null);
	assert.equal(parseUserInfo('expire=99999999999999'), null); // 超出毫秒范围
	assert.deepEqual(parseUserInfo('UPLOAD=1;TOTAL=2'), { upload: 1, total: 2 });
});

test('订阅元信息：profile-update-interval 夹在 1~720', () => {
	assert.equal(parseUpdateInterval('24'), '24');
	// 0.5 若 floor 成 0，客户端会当成「无效 / 不自动更新」
	assert.equal(parseUpdateInterval('0.5'), '1');
	assert.equal(parseUpdateInterval('9999'), '720');
	assert.equal(parseUpdateInterval('0'), '');
	assert.equal(parseUpdateInterval('abc'), '');
});

test('Content-Disposition：纯中文文件名用 UTF-8 兜底，ASCII 不回退成残渣', () => {
	const v = buildContentDisposition('落云.yaml');
	assert.ok(v.includes('filename="subscription.yaml"'), v);
	assert.ok(v.includes("filename*=UTF-8''"), v);

	const ascii = buildContentDisposition('airport.yaml');
	assert.equal(ascii, 'attachment; filename="airport.yaml"');
});

// ===================== 规则优先级 =====================

/** 模拟 mihomo 的 first-match，返回命中的规则 */
function firstMatch(rules, host) {
	for (const line of rules) {
		const parts = String(line)
			.split(',')
			.map(s => s.trim());
		const type = parts[0].toUpperCase();
		const value = parts[1] || '';
		const target = parts[2] || '';
		if (type === 'DOMAIN' && host === value) return { type, value, target };
		if (type === 'DOMAIN-SUFFIX' && (host === value || host.endsWith('.' + value))) {
			return { type, value, target };
		}
		if (type === 'DOMAIN-KEYWORD' && host.includes(value)) return { type, value, target };
	}
	return null;
}

test('规则优先级：DOMAIN 精确规则排在 DOMAIN-SUFFIX / KEYWORD 之前', () => {
	const rules = ruleManager.generateRules();

	// common（LAN / 私有网段）整体排在最前，不参与分区
	const commonRules = ruleManager.getById('common').rules;
	assert.deepEqual(
		rules.slice(0, commonRules.length),
		commonRules.map(r => (r.split(',').length >= 3 ? r : `${r},DIRECT`)),
		'common 的规则应原样排在最前',
	);

	// 去掉结尾的 GEOIP / MATCH，只看各服务组的规则
	const rest = rules.slice(commonRules.length, rules.length - 2);
	const firstSuffix = rest.findIndex(r => r.startsWith('DOMAIN-SUFFIX,'));
	const firstKeyword = rest.findIndex(r => r.startsWith('DOMAIN-KEYWORD,'));
	const lastExact = rest
		.map((r, i) => (r.startsWith('DOMAIN,') ? i : -1))
		.filter(i => i >= 0)
		.pop();

	assert.ok(lastExact >= 0, '应有非 common 的精确规则');
	assert.ok(
		firstSuffix < 0 || lastExact < firstSuffix,
		`精确规则最后位置 ${lastExact} 应早于第一条 suffix ${firstSuffix}`,
	);
	assert.ok(
		firstKeyword < 0 || lastExact < firstKeyword,
		`精确规则最后位置 ${lastExact} 应早于第一条 keyword ${firstKeyword}`,
	);
});

test('规则优先级：OpenAI 的 Azure 精确域名不被微软后缀抢走', () => {
	const rules = ruleManager.generateRules();

	// microsoft.json 的宽后缀不得抢先匹配 openai.json 的精确域名
	const cases = [
		['openaicom-api-bdcpf8c6d2e9atf6.z01.azurefd.net', '🤖 OpenAI'],
		['openaicomproductionae4b.blob.core.windows.net', '🤖 OpenAI'],
		['production-openaicom-storage.azureedge.net', '🤖 OpenAI'],
		['openaiapi-site.azureedge.net', '🤖 OpenAI'],
		['netflix.com.edgesuite.net', '🎬 Netflix'],
	];
	for (const [host, expect] of cases) {
		const hit = firstMatch(rules, host);
		assert.ok(hit, `${host} 应命中某条规则`);
		assert.equal(hit.target, expect, `${host} 应走 ${expect}，实际 ${hit.target}`);
	}

	// 泛域名不能被误伤：普通 Azure 域名仍归微软
	assert.equal(firstMatch(rules, 'some.blob.core.windows.net').target, 'Ⓜ️ 微软服务');
	assert.equal(firstMatch(rules, 'api.openai.com').target, '🤖 OpenAI');
});

test('规则优先级：Steam 账号体系与下载走不同的组', () => {
	const rules = ruleManager.generateRules();

	// 登录 / API 必须在同一组，否则扫码这类跨域登录会被服务端判定为异常
	assert.equal(firstMatch(rules, 'api.steampowered.com').target, '🎮 Steam 商店/社区');
	assert.equal(firstMatch(rules, 'store.steampowered.com').target, '🎮 Steam 商店/社区');
	assert.equal(firstMatch(rules, 'steamcommunity.com').target, '🎮 Steam 商店/社区');

	// 下载流量仍走 DIRECT 组
	assert.equal(firstMatch(rules, 'steamcontent.com').target, '🎮 Steam 下载/联机');
	assert.equal(firstMatch(rules, 'steampipe.akamaized.net').target, '🎮 Steam 下载/联机');
});

test('规则优先级：不存在被更宽后缀遮蔽的 DOMAIN-SUFFIX', () => {
	const groups = ruleManager.getAll();
	const suffix = [];
	for (const g of groups) {
		for (const r of g.rules) {
			const m = /^DOMAIN-SUFFIX,([^,]+)/.exec(r);
			if (m) suffix.push({ host: m[1], group: g.target || g.name });
		}
	}

	const shadowed = [];
	for (let i = 0; i < suffix.length; i++) {
		for (let j = i + 1; j < suffix.length; j++) {
			const a = suffix[i];
			const b = suffix[j];
			if (a.group === b.group) continue;
			// b 落在 a 的后缀下 → b 永远匹配不到
			if (b.host === a.host || b.host.endsWith('.' + a.host)) {
				shadowed.push(`${b.host}(${b.group}) 被 ${a.host}(${a.group}) 抢先`);
			}
		}
	}
	assert.deepEqual(shadowed, []);
});
