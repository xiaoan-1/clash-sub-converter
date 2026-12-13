/**
 * 模块 7：配置转换（src/converter/*）
 *
 * node-filters  节点过滤 / 保留名改名 / 去重 / 全被过滤时报错
 * rules         规则收口（丢弃指向不存在分组的规则）
 * dns           源订阅 DNS 清理
 * options       配置解析与保留分组名
 * group-plan    include/exclude 合并与规则参数
 * index         Clash 组装
 * surge         Surge 输出
 */

process.env.LOG_CONSOLE_LEVEL = 'error';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const yaml = require('js-yaml');

// 配置路径必须在 require 之前设置，避免读写真实 config/
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'csc-conv-'));
process.env.CONFIG_PATH = path.join(TMP, 'default.json');
process.env.RULES_PATH = path.join(TMP, 'rules.json');

const {
	RESERVED_PROXY_NAMES,
	dedupeAndRenameReserved,
	applyNodeFilters,
} = require('../../src/converter/node-filters');
const { filterRulesByExistingTargets } = require('../../src/converter/rules');
const { sanitizeClashDns } = require('../../src/converter/dns');
const { resolveUserConfig, reservedGroupNames } = require('../../src/converter/options');
const { applyRuleOptionsToGroups, rulePlan } = require('../../src/converter/group-plan');
const { convertToClash, convertToSurge } = require('../../src/converter/index');

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const NODES = [
	{ name: '🇭🇰 香港 01', type: 'trojan', server: 'a.com', port: 443, password: 'p' },
	{ name: '🇯🇵 日本 01', type: 'ss', server: 'b.com', port: 443, cipher: 'aes-256-gcm', password: 'p' },
	{ name: '国内专线 01', type: 'trojan', server: 'c.com', port: 443, password: 'p' },
	{ name: 'DIRECT', type: 'trojan', server: 'd.com', port: 443, password: 'p' },
];

// ===================== node-filters =====================

test('节点过滤：内置策略名与分组名冲突时改名', () => {
	const out = dedupeAndRenameReserved([{ name: 'DIRECT' }, { name: '🚀 节点选择' }], ['🚀 节点选择']);
	assert.deepEqual(out.map(p => p.name), ['DIRECT (节点)', '🚀 节点选择 (节点)']);
	assert.ok(RESERVED_PROXY_NAMES.has('REJECT'));
});

test('节点过滤：同时存在 DIRECT 节点与 DIRECT (节点) 时去重保留先出现的', () => {
	const out = dedupeAndRenameReserved([{ name: 'DIRECT' }, { name: 'DIRECT (节点)' }]);
	assert.equal(out.length, 1);
	assert.equal(out[0].name, 'DIRECT (节点)');
});

test('节点过滤：关键词排除，大小写不敏感', () => {
	const out = applyNodeFilters(
		[{ name: '香港 流量 01' }, { name: '日本 01' }],
		{},
		['流量'],
	);
	assert.deepEqual(out.map(p => p.name), ['日本 01']);
});

test('节点过滤：隐藏国内 / 隐藏国际互斥；同时开启等于不过滤', () => {
	const hideDomestic = applyNodeFilters(NODES, { hideDomestic: true }, [], []);
	assert.ok(!hideDomestic.some(p => p.name === '国内专线 01'));

	const hideIntl = applyNodeFilters(NODES, { hideInternational: true }, [], []);
	assert.ok(!hideIntl.some(p => p.name === '🇭🇰 香港 01'));

	const both = applyNodeFilters(NODES, { hideDomestic: true, hideInternational: true }, [], []);
	assert.equal(both.length, NODES.length, '同时开启应回退为不过滤');
});

test('节点过滤：全部被排除时抛 AllProxiesFilteredError', () => {
	assert.throws(
		() => applyNodeFilters([{ name: '香港 流量' }], {}, ['流量'], []),
		err => {
			assert.equal(err.code, 'ALL_PROXIES_FILTERED');
			assert.match(err.message, /全部 1 个节点都被过滤/);
			assert.match(err.hint, /排除关键词「流量」/);
			return true;
		},
	);
});

test('节点过滤：输入为空数组不报错', () => {
	assert.deepEqual(applyNodeFilters([], {}, ['x'], []), []);
});

// ===================== rules 收口 =====================

test('规则收口：指向不存在分组的规则被移除，内置策略与无出口规则保留', () => {
	const kept = filterRulesByExistingTargets(
		[
			'DOMAIN,a.com,🚀 节点选择',
			'DOMAIN,b.com,已删除分组',
			'DOMAIN,c.com,DIRECT',
			'IP-CIDR,10.0.0.0/8,no-resolve',
			'MATCH,🐟 漏网之鱼',
		],
		[{ name: '🚀 节点选择' }, { name: '🐟 漏网之鱼' }],
	);
	assert.ok(kept.includes('DOMAIN,a.com,🚀 节点选择'));
	assert.ok(kept.includes('DOMAIN,c.com,DIRECT'));
	assert.ok(kept.includes('IP-CIDR,10.0.0.0/8,no-resolve'));
	assert.ok(!kept.some(r => r.includes('已删除分组')));
	assert.ok(kept.includes('MATCH,🐟 漏网之鱼'));
});

// ===================== dns =====================

test('DNS 清理：移除 geosite 相关字段，其余保留', () => {
	const out = sanitizeClashDns({
		enable: true,
		nameserver: ['223.5.5.5'],
		'fallback-filter': { geoip: true, geosite: 'gfw', ipcidr: ['240.0.0.0/4'] },
		geosite: 'cn',
	});
	assert.deepEqual(out, {
		enable: true,
		nameserver: ['223.5.5.5'],
		'fallback-filter': { geoip: true, ipcidr: ['240.0.0.0/4'] },
	});
});

test('DNS 清理：非法输入返回 null，只剩 geosite 时返回 null', () => {
	assert.equal(sanitizeClashDns(null), null);
	assert.equal(sanitizeClashDns([]), null);
	assert.equal(sanitizeClashDns('x'), null);
	assert.equal(sanitizeClashDns({ geosite: 'cn' }), null);
});

// ===================== options =====================

test('选项：未传时回落到配置，显式传空数组视为未指定', () => {
	const cfg = resolveUserConfig();
	assert.ok(Array.isArray(cfg.userGroups) && cfg.userGroups.length > 0);
	assert.equal(resolveUserConfig({ userGroups: [] }).userGroups.length > 0, true);

	// nodeFilters 用「是否传了」判断：{} 是明确意图
	assert.deepEqual(resolveUserConfig({ nodeFilters: {} }).nodeFilters, {});
	assert.deepEqual(resolveUserConfig({ excludeKeywords: [] }).excludeKeywords, []);
});

test('选项：reservedGroupNames 含内置名、配置里的名与规则默认名', () => {
	const names = reservedGroupNames([{ name: '🎯 自建' }]);
	assert.ok(names.includes('🚀 节点选择'));
	assert.ok(names.includes('🎯 自建'));
	assert.ok(names.includes('🤖 OpenAI'));
});

// ===================== group-plan =====================

test('分组计划：include/exclude 只能关不能开', () => {
	const groups = [
		{ ruleId: 'openai', name: '🤖 OpenAI', enabled: true },
		{ ruleId: 'netflix', name: '🎬 Netflix', enabled: false },
		{ builtin: 'select', name: '🚀 节点选择', enabled: true },
	];
	const out = applyRuleOptionsToGroups(groups, { openai: true, netflix: true });
	assert.equal(out.find(g => g.ruleId === 'openai').enabled, true);
	assert.equal(
		out.find(g => g.ruleId === 'netflix').enabled,
		false,
		'配置里关闭的分组不能被 include 打开',
	);
	assert.equal(out.find(g => g.builtin === 'select').enabled, true, '内置分组不受影响');
});

test('分组计划：rulePlan 产出 flags / overrides / names / extraGroups', () => {
	const plan = rulePlan([
		{ ruleId: 'openai', name: '改名', enabled: false, rules: [{ type: 'DOMAIN', value: 'a.com' }] },
		{ ruleId: 'custom-1', custom: true, name: '🎯 自建', enabled: true },
	]);
	assert.equal(plan.flags.openai, false);
	assert.equal(plan.names.openai, '改名');
	assert.deepEqual(plan.overrides.openai, ['DOMAIN,a.com']);
	assert.deepEqual(plan.extraGroups, [{ id: 'custom-1', name: '🎯 自建', rules: [] }]);
});

test('分组计划：非法规则被跳过而不是抛错', () => {
	const plan = rulePlan([{ ruleId: 'openai', name: '🤖 OpenAI', enabled: true, rules: [{ type: 'MATCH', value: 'X' }] }]);
	assert.equal(plan.overrides.openai, undefined);
});

// ===================== convertToClash =====================

test('Clash 转换：输出合法 YAML，分组与规则自洽', () => {
	const { yaml: text, totalNodes, filteredNodes, groups } = convertToClash(NODES, {
		userGroups: null,
		nodeFilters: {},
		excludeKeywords: [],
	});
	const doc = yaml.load(text);

	assert.equal(totalNodes, 4);
	assert.equal(filteredNodes, 4);
	assert.ok(Array.isArray(doc.proxies));
	assert.ok(doc['proxy-groups'].length > 3);
	assert.equal(doc.rules[doc.rules.length - 1], 'MATCH,🐟 漏网之鱼');
	assert.ok(doc.rules.includes('GEOIP,CN,DIRECT'));

	// 所有规则出口都必须存在于分组或内置策略里
	const names = new Set([...doc['proxy-groups'].map(g => g.name), 'DIRECT', 'REJECT', 'PASS', 'GLOBAL']);
	for (const rule of doc.rules) {
		const parts = rule.split(',');
		const target = /^(MATCH|FINAL)$/i.test(parts[0]) ? parts[1] : parts[parts.length - 1];
		if (target === 'no-resolve' || target === 'src') continue;
		assert.ok(names.has(target), `规则 ${rule} 的出口 ${target} 不存在`);
	}

	assert.ok(groups.some(g => g.type === 'system'), '应含系统条目');
});

test('Clash 转换：拒绝节点与分组同名（自动改名）', () => {
	const { yaml: text } = convertToClash([{ name: 'DIRECT', type: 'trojan', server: 'a.com', port: 443, password: 'p' }], {
		userGroups: null,
		nodeFilters: {},
		excludeKeywords: [],
	});
	const doc = yaml.load(text);
	assert.ok(doc.proxies.some(p => p.name === 'DIRECT (节点)'));
});

test('Clash 转换：透传源 DNS 并清理 geosite', () => {
	const { yaml: text } = convertToClash(NODES, {
		userGroups: null,
		nodeFilters: {},
		excludeKeywords: [],
		dns: { enable: true, nameserver: ['223.5.5.5'], geosite: 'cn' },
	});
	const doc = yaml.load(text);
	assert.deepEqual(doc.dns, { enable: true, nameserver: ['223.5.5.5'] });
});

test('Clash 转换：全部节点被过滤时抛错', () => {
	assert.throws(
		() =>
			convertToClash([{ name: '流量 01', type: 'trojan', server: 'a.com', port: 443, password: 'p' }], {
				userGroups: null,
				nodeFilters: {},
				excludeKeywords: ['流量'],
			}),
		/全部 1 个节点都被过滤/,
	);
});

// ===================== convertToSurge =====================

test('Surge 转换：输出结构完整，MATCH 改写为 FINAL', () => {
	const text = convertToSurge(NODES, { userGroups: null, nodeFilters: {}, excludeKeywords: [] });
	assert.match(text, /^#!name = /);
	assert.ok(text.includes('[General]'));
	assert.ok(text.includes('[Proxy]'));
	assert.ok(text.includes('[Proxy Group]'));
	assert.ok(text.includes('[Rule]'));
	assert.ok(text.includes('FINAL,'));
	assert.ok(!/^MATCH,/m.test(text), 'FINAL 应替换 MATCH');
});

test('Surge 转换：不支持的协议被跳过，分组不引用它们', () => {
	const nodes = [
		{ name: '香港 01', type: 'vmess', server: 'a.com', port: 443, uuid: 'u' },
		{ name: '日本 01', type: 'trojan', server: 'b.com', port: 443, password: 'p' },
	];
	const text = convertToSurge(nodes, { userGroups: null, nodeFilters: {}, excludeKeywords: [] });
	assert.ok(text.includes('日本 01 = trojan'));
	assert.ok(!text.includes('香港 01 = '), 'vmess 不应出现在 [Proxy]');
});

test('Surge 转换：ss / socks5 / http / snell / hysteria2 语法', () => {
	const nodes = [
		{ name: 'SS', type: 'ss', server: 'a.com', port: 443, cipher: 'aes-256-gcm', password: 'p' },
		{ name: 'S5', type: 'socks5', server: 'b.com', port: 1080, username: 'u', password: 'p', tls: true },
		{ name: 'HT', type: 'http', server: 'c.com', port: 8080 },
		{ name: 'SN', type: 'snell', server: 'd.com', port: 443, psk: 'k', version: 3 },
		{ name: 'H2', type: 'hysteria2', server: 'e.com', port: 443, password: 'p', sni: 's' },
	];
	const text = convertToSurge(nodes, { userGroups: null, nodeFilters: {}, excludeKeywords: [] });
	assert.ok(text.includes('SS = ss, a.com, 443, encrypt-method=aes-256-gcm, password=p'));
	assert.ok(text.includes('S5 = socks5, b.com, 1080, username=u, password=p, tls=true'));
	assert.ok(text.includes('HT = http, c.com, 8080'));
	assert.ok(text.includes('SN = snell, d.com, 443, psk=k, version=3'));
	assert.ok(text.includes('H2 = hysteria2, e.com, 443, password=p, sni=s'));
});
