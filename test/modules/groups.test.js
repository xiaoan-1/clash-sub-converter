/**
 * 模块 5：代理分组（src/groups/*）
 *
 * regions  地区识别（词边界、地区优先于国内）
 * index    分组组装（内置分组、地区组、规则组、自定义组、环检测、悬空引用清理）
 */

process.env.LOG_CONSOLE_LEVEL = 'error';

const test = require('node:test');
const assert = require('node:assert');

const { CN_LABEL, getRegion, isDomestic } = require('../../src/groups/regions');
const { generateProxyGroups, BUILTIN_GROUP_NAMES } = require('../../src/groups/index');
const { toUpperKeywords, filterByExcludeKeywords } = require('../../src/converter/node-filters');

/** 构造一组用户分组配置（模拟 config/model 的输出） */
function userGroups(overrides = {}) {
	const base = [
		{ key: 'select', builtin: 'select', kind: 'builtin', name: '🚀 节点选择', type: 'select', enabled: true, defaultProxy: '♻️ 自动选择' },
		{ key: 'auto', builtin: 'auto', kind: 'builtin', name: '♻️ 自动选择', type: 'url-test', enabled: true, defaultProxy: '♻️ 自动选择' },
		{ key: 'domestic', builtin: 'domestic', kind: 'builtin', name: '🇨🇳 中国大陆', type: 'select', enabled: true, defaultProxy: 'DIRECT' },
		{ key: 'regions', builtin: 'regions', kind: 'builtin', name: '🌏 地区分组', type: 'url-test', enabled: false, defaultProxy: '♻️ 自动选择' },
		{ key: 'fallback', builtin: 'fallback', kind: 'builtin', name: '🐟 漏网之鱼', type: 'select', enabled: true, defaultProxy: '🚀 节点选择' },
		{ key: 'telegram', ruleId: 'telegram', kind: 'rule', name: '💬 Telegram', type: 'select', enabled: true, defaultProxy: '♻️ 自动选择', rules: [] },
	];
	if (overrides.append) base.push(...overrides.append);
	return overrides.groups || base;
}

const NODES = [
	{ name: '🇭🇰 香港 01' },
	{ name: '🇭🇰 香港 02' },
	{ name: '🇯🇵 日本 01' },
	{ name: '🇺🇸 美国 01' },
	{ name: '国内专线 01' },
	{ name: '无法识别' },
];

// ===================== regions =====================

test('地区：短 ASCII 词按词边界匹配，不被 CN2 / KINX 误伤', () => {
	// 刻意设计：CN2 / KINX 里的 CN / IN 后面紧跟字母数字，不算词边界
	assert.equal(getRegion('CN2 GIA'), null, 'CN2 不应被当作 CN');
	assert.equal(getRegion('KINX 韩国'), '🇰🇷 韩国', 'IN 不应命中 KINX');
	assert.equal(getRegion('美国 US 01'), '🇺🇸 美国', 'US 两侧有边界应命中');
});

test('地区：先匹配地区再判国内，台湾不被电信抢走', () => {
	assert.equal(getRegion('[台湾省] 中华电信'), '🇹🇼 台湾');
	assert.equal(getRegion('广州 移动'), CN_LABEL);
});

test('地区：无法识别返回 null，空名称不抛错', () => {
	assert.equal(getRegion('随机名称'), null);
	assert.equal(getRegion(''), null);
	assert.equal(getRegion(null), null);
});

test('地区：isDomestic 与 getRegion 一致', () => {
	assert.equal(isDomestic('国内专线'), true);
	assert.equal(isDomestic('🇯🇵 日本'), false);
	assert.equal(isDomestic('无法识别'), false);
});

// ===================== 关键词过滤 =====================

test('关键词：toUpperKeywords 去空白转大写并保持顺序', () => {
	assert.deepEqual(toUpperKeywords([' 流量 ', '', 'token', '   ']), ['流量', 'TOKEN']);
	assert.deepEqual(toUpperKeywords(null), []);
});

test('关键词：filterByExcludeKeywords 大小写不敏感，空列表不过滤', () => {
	const proxies = [{ name: '香港 流量 01' }, { name: '日本 01' }];
	assert.deepEqual(
		filterByExcludeKeywords(proxies, ['流量']).map(p => p.name),
		['日本 01'],
	);
	assert.equal(filterByExcludeKeywords(proxies, []).length, 2);
	assert.equal(filterByExcludeKeywords(proxies, ['TOKEN']).length, 2);
});

// ===================== 分组组装 =====================

test('分组：必选分组始终存在且顺序固定', () => {
	const groups = generateProxyGroups(NODES, { userGroups: userGroups() });
	const names = groups.map(g => g.name);
	assert.equal(names[0], '🚀 节点选择');
	assert.equal(names[1], '♻️ 自动选择');
	assert.ok(names.includes('🐟 漏网之鱼'));
	assert.equal(names[names.length - 1], '🐟 漏网之鱼', '规则组之后是漏网之鱼');

	assert.ok(BUILTIN_GROUP_NAMES.includes('🚀 节点选择'));
});

test('分组：地区组关闭时候选直接是具体节点', () => {
	const groups = generateProxyGroups(NODES, { userGroups: userGroups() });
	const select = groups.find(g => g.name === '🚀 节点选择');
	assert.ok(select.proxies.includes('🇭🇰 香港 01'));
	// 不应出现地区组名（精确等于 '🇭🇰 香港' 的是分组，不是节点）
	assert.ok(!select.proxies.includes('🇭🇰 香港'));
});

test('分组：地区组开启时按地区生成，未识别归入「其他地区」', () => {
	const groups = generateProxyGroups(NODES, {
		userGroups: userGroups({ groups: userGroups().map(g => (g.key === 'regions' ? { ...g, enabled: true } : g)) }),
	});
	const names = groups.map(g => g.name);
	assert.ok(names.includes('🇭🇰 香港'));
	assert.ok(names.includes('🌐 其他地区'));
	// 地区组排在最后
	assert.ok(names.indexOf('🇭🇰 香港') > names.indexOf('🐟 漏网之鱼'));
	const hk = groups.find(g => g.name === '🇭🇰 香港');
	assert.deepEqual(hk.proxies, ['🇭🇰 香港 01', '🇭🇰 香港 02']);
});

test('分组：中国大陆仅在有国内节点时生成（叶子组只列节点）', () => {
	const withDomestic = generateProxyGroups(NODES, { userGroups: userGroups() });
	const cn = withDomestic.find(g => g.name === CN_LABEL);
	assert.ok(cn);
	assert.deepEqual(cn.proxies[0], 'DIRECT', 'defaultProxy 排头');
	assert.ok(cn.proxies.includes('国内专线 01'));

	const without = generateProxyGroups(
		[{ name: '🇯🇵 日本 01' }],
		{ userGroups: userGroups() },
	);
	assert.ok(!without.some(g => g.name === CN_LABEL));
});

test('分组：自动选择不参与国内节点测速', () => {
	const groups = generateProxyGroups(NODES, { userGroups: userGroups() });
	const auto = groups.find(g => g.name === '♻️ 自动选择');
	assert.ok(!auto.proxies.includes('国内专线 01'));
	assert.equal(auto.type, 'url-test');
	assert.ok(auto.url);
});

test('分组：规则组关闭时不生成，改名的分组用新名字', () => {
	const groups = generateProxyGroups(NODES, {
		userGroups: userGroups({
			groups: userGroups().map(g =>
				g.key === 'telegram' ? { ...g, enabled: false, name: '💬 TG 自定义' } : g,
			),
		}),
	});
	assert.ok(!groups.some(g => g.name === '💬 Telegram'));
	assert.ok(!groups.some(g => g.name === '💬 TG 自定义'));
});

test('分组：自定义分组追加在规则组之后、漏网之鱼之前', () => {
	const groups = generateProxyGroups(NODES, {
		userGroups: userGroups({
			append: [
				{ key: 'custom-1', ruleId: 'custom-1', custom: true, kind: 'rule', name: '🎯 自建', type: 'select', enabled: true, defaultProxy: '♻️ 自动选择', rules: [] },
			],
		}),
	});
	const names = groups.map(g => g.name);
	assert.ok(names.includes('🎯 自建'));
	assert.ok(names.indexOf('🎯 自建') > names.indexOf('💬 Telegram'));
	assert.ok(names.indexOf('🎯 自建') < names.indexOf('🐟 漏网之鱼'));
});

test('分组：自定义分组关闭时不生成', () => {
	const groups = generateProxyGroups(NODES, {
		userGroups: userGroups({
			append: [
				{ key: 'custom-1', ruleId: 'custom-1', custom: true, kind: 'rule', name: '🎯 自建', type: 'select', enabled: false, defaultProxy: '♻️ 自动选择', rules: [] },
			],
		}),
	});
	assert.ok(!groups.some(g => g.name === '🎯 自建'));
});

test('分组：所有分组引用都存在且无环', () => {
	const groups = generateProxyGroups(NODES, {
		userGroups: userGroups({ groups: userGroups().map(g => (g.key === 'regions' ? { ...g, enabled: true } : g)) }),
	});
	const names = new Set(groups.map(g => g.name));
	const builtins = new Set(['DIRECT', 'REJECT', 'PASS', 'GLOBAL']);
	const nodeNames = new Set(NODES.map(n => n.name));

	for (const g of groups) {
		assert.ok(g.proxies.length > 0, `${g.name} 不能为空`);
		for (const p of g.proxies) {
			assert.ok(
				names.has(p) || builtins.has(p) || nodeNames.has(p),
				`${g.name} 引用了不存在的 ${p}`,
			);
		}
	}
	// 简单环检测
	const byName = new Map(groups.map(g => [g.name, new Set(g.proxies)]));
	for (const [name, proxies] of byName) {
		for (const p of proxies) {
			if (!byName.has(p)) continue;
			assert.ok(!byName.get(p).has(name), `${name} 与 ${p} 互相引用成环`);
		}
	}
});

test('分组：订阅里只有国内节点时自动选择退化为全部节点', () => {
	const groups = generateProxyGroups([{ name: '国内 01' }, { name: '国内 02' }], {
		userGroups: userGroups(),
	});
	const auto = groups.find(g => g.name === '♻️ 自动选择');
	assert.deepEqual(auto.proxies, ['国内 01', '国内 02']);
});

test('分组：没有任何节点时仍有可加载的最小结构', () => {
	const groups = generateProxyGroups([], { userGroups: userGroups() });
	const auto = groups.find(g => g.name === '♻️ 自动选择');
	assert.deepEqual(auto.proxies, ['DIRECT']);
	assert.ok(groups.find(g => g.name === '🚀 节点选择'));
});

test('分组：漏网之鱼 / 中国大陆的默认出口来自配置', () => {
	const groups = generateProxyGroups(NODES, {
		userGroups: userGroups({
			groups: userGroups().map(g => {
				if (g.key === 'fallback') return { ...g, defaultProxy: '♻️ 自动选择' };
				if (g.key === 'domestic') return { ...g, defaultProxy: '国内专线 01' };
				return g;
			}),
		}),
	});
	assert.equal(groups.find(g => g.name === '🐟 漏网之鱼').proxies[0], '♻️ 自动选择');
	assert.equal(groups.find(g => g.name === CN_LABEL).proxies[0], '国内专线 01');
});
