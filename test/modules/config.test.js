/**
 * 模块 6：配置模型（src/config/* + src/http/ua-presets.js）
 *
 * store      文件 I/O 与缓存（基线 / 生效 / 规则覆盖）
 * model      出厂目录 + 用户增量（removed / overrides / custom）
 * ua-presets 拉取 UA 解析与清洗（在 http 层，与 HTTP 请求头相关）
 */

process.env.LOG_CONSOLE_LEVEL = 'error';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// store/model 的路径在 require 时确定，必须先设置环境变量
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'csc-config-'));
process.env.CONFIG_PATH = path.join(TMP, 'default.json');
process.env.RULES_PATH = path.join(TMP, 'rules.json');

const store = require('../../src/config/store');
const model = require('../../src/config/model');
const ua = require('../../src/http/ua-presets');

const { readConfig, saveConfig, resetConfig, restoreGroups, createCustomGroup, catalog, isCustomId, CONFIG_PATH, RULES_PATH } = model;

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

function fullConfig(overrides = {}) {
	const cfg = readConfig();
	return {
		fetch: cfg.fetch,
		nodeFilters: cfg.nodeFilters,
		excludeKeywords: cfg.excludeKeywords,
		removed: cfg.removedGroups.map(g => g.key),
		groups: cfg.groups.map(g => ({
			ruleId: g.ruleId,
			builtin: g.builtin,
			custom: g.custom,
			name: g.name,
			type: g.type,
			enabled: g.enabled,
			defaultProxy: g.defaultProxy,
			...(g.customized ? { rules: g.rules } : {}),
		})),
		...overrides,
	};
}

// ===================== store =====================

test('store：配置路径可由环境变量注入', () => {
	assert.equal(store.CONFIG_PATH, process.env.CONFIG_PATH);
	assert.equal(store.RULES_PATH, process.env.RULES_PATH);
	assert.ok(store.BASELINE_CONFIG_PATH.endsWith('default.json'));
});

test('store：无生效文件时回落到出厂基线', () => {
	store.removeCurrent();
	const cur = store.loadCurrent();
	assert.ok(Array.isArray(cur.groups));
	assert.ok(cur.groups.length > 0, '基线应含分组');
	assert.deepEqual(store.loadRuleOverrides(), {});
});

test('store：写入 / 读取生效配置，删除后回落基线', () => {
	store.removeRuleOverrides();
	store.writeCurrent({ fetch: { userAgent: 'auto' }, groups: [{ builtin: 'select' }] });
	assert.deepEqual(store.loadCurrent().groups, [{ builtin: 'select' }]);

	store.removeCurrent();
	assert.ok(store.loadCurrent().groups.length > 1, '删除后应回落基线');
});

test('store：规则覆盖可写、可读、可删，缺失时返回空对象', () => {
	store.writeRuleOverrides({ apple: ['DOMAIN,a.com'] });
	assert.deepEqual(store.loadRuleOverrides(), { apple: ['DOMAIN,a.com'] });
	store.removeRuleOverrides();
	assert.deepEqual(store.loadRuleOverrides(), {});
});

test('store：损坏的 JSON 不抛错，回落默认值', () => {
	fs.writeFileSync(store.CONFIG_PATH, '{ broken', 'utf-8');
	assert.ok(Array.isArray(store.loadCurrent().groups));
	store.removeCurrent();
});

test('store：原子写入不留临时文件', () => {
	store.writeCurrent({ groups: [] });
	const leftovers = fs.readdirSync(TMP).filter(f => f.endsWith('.tmp'));
	assert.deepEqual(leftovers, []);
	store.removeCurrent();
});

// ===================== model：出厂目录 =====================

test('model：出厂目录含内置分组与全部规则分组，key 唯一', () => {
	const keys = catalog().map(g => g.key);
	for (const k of ['select', 'auto', 'domestic', 'regions', 'fallback']) assert.ok(keys.includes(k));
	assert.ok(keys.includes('openai'));
	assert.ok(!keys.includes('common'), 'common 不生成分组');
	assert.equal(new Set(keys).size, keys.length);
});

test('model：锁定分组不可删除、不可改名', () => {
	resetConfig();
	const cfg = readConfig();
	const saved = saveConfig(
		fullConfig({
			removed: ['select', 'auto', 'fallback'],
			groups: cfg.groups.map(g =>
				g.key === 'select' ? { ...g, name: '改名试试', enabled: false } : g,
			),
		}),
	);
	assert.deepEqual(saved.removedGroups, []);
	assert.equal(saved.groups.find(g => g.key === 'select').name, '🚀 节点选择');
	assert.equal(saved.groups.find(g => g.key === 'select').enabled, true);
	resetConfig();
});

test('model：默认值等于出厂时不落盘任何差异字段', () => {
	resetConfig();
	saveConfig(fullConfig());
	const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
	assert.ok(!('removed' in raw));
	assert.ok(!('overrides' in raw));
	assert.ok(!('custom' in raw));
	assert.ok(!fs.existsSync(RULES_PATH), '没有自定义规则时不应生成 rules.json');
	resetConfig();
});

test('model：删除分组只记 key，可 restore 回原位置', () => {
	resetConfig();
	const cfg = readConfig();
	const removed = saveConfig(fullConfig({ removed: ['telegram'], groups: cfg.groups.filter(g => g.key !== 'telegram') }));
	assert.ok(!removed.groups.some(g => g.key === 'telegram'));
	assert.deepEqual(removed.removedGroups.map(g => g.key), ['telegram']);

	const restored = restoreGroups(['telegram']);
	assert.deepEqual(restored.restored, ['telegram']);
	assert.deepEqual(restored.config.groups.map(g => g.key), catalog().map(g => g.key));
	resetConfig();
});

test('model：overrides 只记与出厂不同的字段', () => {
	resetConfig();
	const cfg = readConfig();
	const saved = saveConfig(
		fullConfig({
			groups: cfg.groups.map(g =>
				g.key === 'openai' ? { ...g, enabled: false, name: '自定义', defaultProxy: 'DIRECT' } : g,
			),
		}),
	);
	const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
	assert.deepEqual(raw.overrides.openai, { name: '自定义', enabled: false, defaultProxy: 'DIRECT' });
	assert.equal(saved.groups.find(g => g.key === 'openai').name, '自定义');
	resetConfig();
});

test('model：规则覆盖写进 rules.json，回到内置后自动删除', () => {
	resetConfig();
	const cfg = readConfig();
	const rules = [{ type: 'DOMAIN-SUFFIX', value: 'example.com' }];
	let saved = saveConfig(
		fullConfig({
			groups: cfg.groups.map(g => (g.key === 'openai' ? { ...g, rules } : g)),
		}),
	);
	assert.deepEqual(JSON.parse(fs.readFileSync(RULES_PATH, 'utf-8')).openai, [
		'DOMAIN-SUFFIX,example.com',
	]);
	assert.equal(saved.groups.find(g => g.key === 'openai').customized, true);

	saved = saveConfig(
		fullConfig({
			// 与前端一致：不再自定义的分组不送 rules，服务端据此回落内置规则
			groups: saved.groups.map(g => {
				if (g.key !== 'openai') return g;
				const rest = { ...g };
				delete rest.rules;
				return rest;
			}),
		}),
	);
	assert.ok(!fs.existsSync(RULES_PATH), '与内置一致时应删除 rules.json');
	assert.equal(saved.groups.find(g => g.key === 'openai').customized, false);
	resetConfig();
});

test('model：无效的规则覆盖被忽略而不是让整份配置失效', () => {
	resetConfig();
	store.writeRuleOverrides({ openai: ['MATCH,DIRECT'] });
	const cfg = readConfig();
	const openai = cfg.groups.find(g => g.key === 'openai');
	assert.equal(openai.customized, false, '非法覆盖应回落内置规则');
	assert.ok(openai.ruleCount > 0);
	resetConfig();
});

test('model：分组名重复 / 与内置重名被拒绝', () => {
	resetConfig();
	assert.throws(
		() => saveConfig(fullConfig({ groups: readConfig().groups.map(g => (g.key === 'openai' ? { ...g, name: '💬 Telegram' } : g)) })),
		/重复|重名/,
	);
	resetConfig();
});

// ===================== model：自定义分组 =====================

test('model：创建自定义分组、id 递增、落盘到 custom', () => {
	resetConfig();
	const { id, config } = createCustomGroup({ name: '🎯 A' });
	assert.ok(isCustomId(id));
	assert.ok(config.groups.some(g => g.key === id && g.custom === true));

	const second = createCustomGroup({ name: '🎯 B' });
	assert.notEqual(second.id, id);

	const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
	assert.deepEqual(raw.custom.map(c => c.id), [id, second.id]);
	resetConfig();
});

test('model：自定义分组名称校验', () => {
	resetConfig();
	assert.throws(() => createCustomGroup({ name: '' }), /不能为空/);
	assert.throws(() => createCustomGroup({ name: 'x'.repeat(41) }), /过长/);
	assert.throws(() => createCustomGroup({ name: '🤖 OpenAI' }), /已存在/);
	createCustomGroup({ name: '🎯 A' });
	assert.throws(() => createCustomGroup({ name: '🎯 A' }), /已存在/);
	resetConfig();
});

test('model：删除自定义分组后规则一并清空', () => {
	resetConfig();
	const { id, config } = createCustomGroup({ name: '🎯 A' });
	saveConfig(
		fullConfig({
			groups: config.groups.map(g => (g.key === id ? { ...g, rules: [{ type: 'DOMAIN', value: 'a.com' }] } : g)),
		}),
	);
	assert.ok(fs.existsSync(RULES_PATH));

	const cur = readConfig();
	const after = saveConfig(fullConfig({ groups: cur.groups.filter(g => g.key !== id) }));
	assert.ok(!after.groups.some(g => g.key === id));
	assert.ok(!fs.existsSync(RULES_PATH), '没有剩余规则时应删除 rules.json');
	resetConfig();
});

test('model：isCustomId 只认 custom- 前缀', () => {
	assert.equal(isCustomId('custom-1'), true);
	assert.equal(isCustomId('custom-abc'), true);
	assert.equal(isCustomId('openai'), false);
	assert.equal(isCustomId('custom-'), false);
	assert.equal(isCustomId(null), false);
});

// ===================== ua-presets =====================

test('UA：sanitizeUa 剥掉非 ASCII 与控制字符并限长', () => {
	assert.equal(ua.sanitizeUa('clash-verge/v2.0.0'), 'clash-verge/v2.0.0');
	assert.equal(ua.sanitizeUa('a\r\nb'), 'a b');
	assert.equal(ua.sanitizeUa('中文UA'), 'UA');
	assert.equal(ua.sanitizeUa(null), '');
	assert.equal(ua.sanitizeUa('x'.repeat(300)).length, 200);
});

test('UA：isBrowserUA / isProxyClientUA 判定', () => {
	assert.equal(ua.isBrowserUA('Mozilla/5.0 ...'), true);
	assert.equal(ua.isBrowserUA('curl/8.0'), false);

	assert.equal(ua.isProxyClientUA('clash-verge/v2.0.0'), true);
	assert.equal(ua.isProxyClientUA('OpenClash/v0.45'), true);
	assert.equal(ua.isProxyClientUA('ClashForAndroid/1.0'), true);
	assert.equal(ua.isProxyClientUA('Mozilla/5.0'), false, '浏览器不算代理客户端');
	assert.equal(ua.isProxyClientUA('curl/8.0'), false);
	assert.equal(ua.isProxyClientUA(''), false);
	// 黑名单：含 stash 但其实是 prestashop
	assert.equal(ua.isProxyClientUA('prestashop/1.0'), false);
});

test('UA：resolveUserAgent 覆盖 custom / auto / 预设 / 无效 id', () => {
	const presetId = ua.DEFAULT_UA_ID;
	const presetUa = ua.presetUa(presetId);
	assert.ok(presetUa, '默认预设必须有 UA 字符串');

	// custom 已填
	assert.equal(
		ua.resolveUserAgent({ userAgent: 'custom', customUserAgent: 'my-ua/1.0' }, '').ua,
		'my-ua/1.0',
	);
	// custom 未填 → 回退默认预设
	assert.equal(ua.resolveUserAgent({ userAgent: 'custom', customUserAgent: '' }, '').ua, presetUa);

	// auto + 代理客户端 → 透传
	assert.equal(
		ua.resolveUserAgent({ userAgent: 'auto' }, 'clash-verge/v2.4.7').ua,
		'clash-verge/v2.4.7',
	);
	// auto + 浏览器 → 回退
	assert.equal(ua.resolveUserAgent({ userAgent: 'auto' }, 'Mozilla/5.0').ua, presetUa);

	// 固定预设
	assert.equal(ua.resolveUserAgent({ userAgent: presetId }, '').ua, presetUa);
	// 无效 id → 回退
	assert.equal(ua.resolveUserAgent({ userAgent: 'nope' }, '').ua, presetUa);
	// 大小写不敏感
	assert.equal(ua.resolveUserAgent({ userAgent: 'AUTO' }, 'clash-verge/v2').ua, 'clash-verge/v2');
});

test('UA：listPresets 返回前端所需字段', () => {
	const list = ua.listPresets();
	assert.ok(Array.isArray(list) && list.length > 0);
	for (const p of list) {
		assert.equal(typeof p.id, 'string');
		assert.equal(typeof p.name, 'string');
		assert.ok('ua' in p);
		assert.ok('platform' in p);
	}
	assert.equal(ua.getPreset('definitely-not-a-preset'), null);
});
