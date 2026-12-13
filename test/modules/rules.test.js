/**
 * 模块 4：分流规则（src/rules/*）
 *
 * spec     规则文本的解析 / 校验 / 归一化（纯函数）
 * aliases  include/exclude 正则匹配
 * index    规则生成（flag 驱动、精确规则前置、自定义分组）
 */

process.env.LOG_CONSOLE_LEVEL = 'error';

const test = require('node:test');
const assert = require('node:assert');

const {
	EDITABLE_RULE_TYPES,
	ruleTargetOf,
	ruleTypeOf,
	parseRuleInput,
	composeRule,
	normalizeRuleList,
	describeRules,
} = require('../../src/rules/spec');
const { ruleGroupKeys, parseRuleOptions } = require('../../src/rules/aliases');
const { ruleManager, ALWAYS_ON_RULE_ID, RULES_DIR } = require('../../src/rules');

// ===================== spec =====================

test('规则文本：ruleTargetOf 跳过 no-resolve / src 修饰段', () => {
	assert.equal(ruleTargetOf('DOMAIN,a.com,🚀 节点选择'), '🚀 节点选择');
	assert.equal(ruleTargetOf('IP-CIDR,10.0.0.0/8,no-resolve'), '');
	assert.equal(ruleTargetOf('IP-CIDR,10.0.0.0/8,DIRECT,no-resolve'), 'DIRECT');
	assert.equal(ruleTargetOf('MATCH,🐟 漏网之鱼'), '🐟 漏网之鱼');
	assert.equal(ruleTargetOf('DOMAIN-SUFFIX,a.com'), '');
});

test('规则文本：ruleTypeOf 取第一段并大写', () => {
	assert.equal(ruleTypeOf('domain-suffix,a.com'), 'DOMAIN-SUFFIX');
	assert.equal(ruleTypeOf('  IP-CIDR ,1.2.3.4/32'), 'IP-CIDR');
});

test('规则文本：parseRuleInput 拆出 type/value/target/noResolve', () => {
	assert.deepEqual(parseRuleInput('DOMAIN-SUFFIX,a.com,🚀 节点选择'), {
		type: 'DOMAIN-SUFFIX',
		value: 'a.com',
		target: '🚀 节点选择',
		noResolve: false,
	});
	assert.deepEqual(parseRuleInput('IP-CIDR,1.2.3.4/32,no-resolve'), {
		type: 'IP-CIDR',
		value: '1.2.3.4/32',
		target: '',
		noResolve: true,
	});
	// 不可编辑类型与段数不足
	assert.equal(parseRuleInput('MATCH,DIRECT'), null);
	assert.equal(parseRuleInput('DOMAIN'), null);
});

test('规则文本：composeRule 只对 IP 类保留 no-resolve', () => {
	assert.equal(
		composeRule({ type: 'domain-suffix', value: 'a.com', target: 'X' }),
		'DOMAIN-SUFFIX,a.com,X',
	);
	assert.equal(
		composeRule({ type: 'IP-CIDR', value: '1.2.3.4/32', noResolve: true }),
		'IP-CIDR,1.2.3.4/32,no-resolve',
	);
	assert.equal(
		composeRule({ type: 'DOMAIN', value: 'a.com', noResolve: true }),
		'DOMAIN,a.com',
		'DOMAIN 不接受 no-resolve',
	);
});

test('规则文本：normalizeRuleList 去重、报错带序号', () => {
	const out = normalizeRuleList([
		'DOMAIN,a.com',
		{ type: 'DOMAIN', value: 'a.com' },
		{ type: 'DOMAIN-SUFFIX', value: 'b.com' },
	]);
	assert.deepEqual(out, ['DOMAIN,a.com', 'DOMAIN-SUFFIX,b.com']);

	assert.throws(
		() => normalizeRuleList(['DOMAIN,a.com', 'DOMAIN-KEYWORD,a b']),
		/第 2 条规则/,
	);
	// 文本形式的不可编辑类型走「格式无效」分支；结构化对象才走「类型不支持」
	assert.throws(() => normalizeRuleList(['MATCH,DIRECT']), /第 1 条规则格式无效/);
	assert.throws(
		() => normalizeRuleList([{ type: 'MATCH', value: 'DIRECT' }]),
		/第 1 条规则类型不支持/,
	);
	assert.throws(() => normalizeRuleList(['::bad::']), /第 1 条规则格式无效/);
});

test('规则文本：值校验覆盖各类类型', () => {
	assert.throws(() => normalizeRuleList(['IP-CIDR,1.2.3.4/33']), /前缀长度/);
	assert.throws(() => normalizeRuleList(['IP-CIDR,999.1.1.1/32']), /0~255/);
	assert.throws(() => normalizeRuleList(['IP-CIDR,abc']), /IPv4/);
	assert.throws(() => normalizeRuleList(['IP-CIDR6,::1/129']), /前缀长度/);
	assert.throws(() => normalizeRuleList(['IP-CIDR6,zzz']), /IPv6/);
	assert.throws(() => normalizeRuleList(['DST-PORT,abc']), /端口/);
	assert.throws(() => normalizeRuleList(['DST-PORT,70000']), /1~65535/);
	assert.throws(() => normalizeRuleList(['DST-PORT,9000-8000']), /左小右大/);
	assert.throws(() => normalizeRuleList(['DOMAIN,bad domain']), /域名/);
	assert.throws(() => normalizeRuleList(['DOMAIN-KEYWORD,a b']), /空白/);
	assert.doesNotThrow(() => normalizeRuleList(['IP-CIDR,1.2.3.4/32']));
	assert.doesNotThrow(() => normalizeRuleList(['IP-CIDR6,::1/128']));
	assert.doesNotThrow(() => normalizeRuleList(['DST-PORT,8000-9000']));
	assert.doesNotThrow(() => normalizeRuleList(['GEOSITE,cn']));
	assert.doesNotThrow(() => normalizeRuleList(['GEOSITE,cn,X']), '带出口也合法');
	assert.doesNotThrow(() => normalizeRuleList(['DOMAIN-REGEX,^.*\\.a\\.com$']));
});

test('规则文本：describeRules 返回结构化对象并省略空字段', () => {
	assert.deepEqual(describeRules(['DOMAIN,a.com', 'IP-CIDR,1.2.3.4/32,no-resolve', 'bad']), [
		{ type: 'DOMAIN', value: 'a.com' },
		{ type: 'IP-CIDR', value: '1.2.3.4/32', noResolve: true },
	]);
	assert.deepEqual(describeRules(null), []);
	assert.ok(EDITABLE_RULE_TYPES.includes('DOMAIN-SUFFIX'));
	assert.ok(!EDITABLE_RULE_TYPES.includes('MATCH'));
	assert.ok(!EDITABLE_RULE_TYPES.includes('RULE-SET'));
});

// ===================== aliases =====================

test('别名匹配：ruleGroupKeys 排除 common', () => {
	const keys = ruleGroupKeys();
	assert.ok(!keys.includes(ALWAYS_ON_RULE_ID));
	assert.ok(keys.includes('openai'));
	assert.ok(RULES_DIR.endsWith('rules'));
});

test('别名匹配：无 include/exclude 时全部启用', () => {
	const opts = parseRuleOptions();
	assert.ok(Object.keys(opts).length > 0);
	assert.ok(Object.values(opts).every(v => v === true));
});

test('别名匹配：include 只开启命中的分组（正则）', () => {
	const opts = parseRuleOptions('openai|netflix');
	assert.equal(opts.openai, true);
	assert.equal(opts.netflix, true);
	assert.equal(opts.telegram, false);
});

test('别名匹配：exclude 关闭命中的分组', () => {
	const opts = parseRuleOptions(undefined, 'netflix');
	assert.equal(opts.netflix, false);
	assert.equal(opts.openai, true);
});

test('别名匹配：去掉 (?i) 前缀；单独 (?i) 不匹配任何分组', () => {
	const opts1 = parseRuleOptions('(?i)openai');
	assert.equal(opts1.openai, true);
	assert.equal(opts1.netflix, false, 'include 未命中项应关闭');

	const opts2 = parseRuleOptions('(?i)');
	assert.ok(Object.values(opts2).every(v => v === true), '空模式不应改动任何开关');
});

test('别名匹配：非法正则退化为允许词边界字面量匹配', () => {
	// '(' 开头的非法正则，但能按切词命中 openai
	const opts = parseRuleOptions('(?i)openai[');
	assert.equal(opts.openai, true);
	// 反向误伤：confirm[ 不应打开 netflix（nf 太短）
	const opts2 = parseRuleOptions(undefined, 'confirm[');
	assert.equal(opts2.netflix, true, 'confirm 不应误伤 netflix');
});

test('别名匹配：超长模式被忽略', () => {
	const long = 'a'.repeat(3000);
	const opts = parseRuleOptions(undefined, long);
	assert.ok(Object.values(opts).every(v => v === true), '超长模式应被忽略');
});

// ===================== index / generateRules =====================

test('规则生成：无 flag 时全部启用，并以 GEOIP + MATCH 收尾', () => {
	const out = ruleManager.generateRules();
	assert.ok(out.length > 100);
	assert.equal(out[out.length - 1], 'MATCH,🐟 漏网之鱼');
	assert.ok(out.includes('GEOIP,CN,DIRECT'));
});

test('规则生成：flag 关掉的分组规则不出现', () => {
	const out = ruleManager.generateRules({ openai: false, netflix: true });
	assert.ok(!out.some(r => r.includes('chatgpt.com')));
	assert.ok(out.some(r => r.includes('netflix')));
});

test('规则生成：DOMAIN 精确规则排在 DOMAIN-SUFFIX / KEYWORD 前', () => {
	const out = ruleManager.generateRules({ microsoft: true, openai: true });
	const idxDomain = out.findIndex(r => r.startsWith('DOMAIN,') && r.includes('azurefd.net'));
	const idxSuffix = out.findIndex(
		r => r.startsWith('DOMAIN-SUFFIX,') && r.includes('azurefd.net'),
	);
	if (idxDomain >= 0 && idxSuffix >= 0) {
		assert.ok(idxDomain < idxSuffix, '精确 DOMAIN 必须在 SUFFIX 之前');
	}
});

test('规则生成：改过的分组名作为规则出口', () => {
	const out = ruleManager.generateRules({
		telegram: true,
		groupNames: { telegram: '💬 自定义 TG' },
	});
	assert.ok(out.some(r => r.endsWith(',💬 自定义 TG')));
});

test('规则生成：ruleOverrides 替换内置规则', () => {
	const out = ruleManager.generateRules({
		openai: true,
		ruleOverrides: { openai: ['DOMAIN,a.com'] },
	});
	assert.ok(out.includes('DOMAIN,a.com,🤖 OpenAI'));
	assert.ok(!out.some(r => r.includes('chatgpt.com')));
});

test('规则生成：显式出口不被分组名覆盖', () => {
	const out = ruleManager.generateRules({
		openai: true,
		ruleOverrides: { openai: ['DOMAIN-SUFFIX,b.com,DIRECT'] },
	});
	assert.ok(out.includes('DOMAIN-SUFFIX,b.com,DIRECT'));
});

test('规则生成：extraGroups 让自建分组产出规则', () => {
	const out = ruleManager.generateRules({
		'custom-1': true,
		ruleOverrides: { 'custom-1': ['DOMAIN-SUFFIX,mine.test'] },
		extraGroups: [{ id: 'custom-1', name: '🎯 我的组', rules: [] }],
	});
	assert.ok(out.includes('DOMAIN-SUFFIX,mine.test,🎯 我的组'));
});

test('规则生成：未知 target 不被误认为已带出口', () => {
	// 规则第二段看起来像 target，但不在已知分组名里 → 应补上分组出口
	const out = ruleManager.generateRules({
		openai: true,
		ruleOverrides: { openai: ['DOMAIN-SUFFIX,a.com,UnknownGroup'] },
	});
	assert.ok(out.includes('DOMAIN-SUFFIX,a.com,UnknownGroup,🤖 OpenAI'));
});
