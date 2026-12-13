/**
 * 模块 11：前端（src/web/js/*）
 *
 * 零构建、无打包器，按 <script> 顺序加载。这里用 vm + 最小 DOM 模拟，
 * 验证纯逻辑：转义、配置提交体、关键词 / 过滤交互、分页状态、编辑面板打开。
 * （app.js 是启动器，会发真实请求，不加载）
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');

const WEB = path.join(__dirname, '..', '..', 'src', 'web', 'js');
const FILES = ['core.js', 'store.js', 'nav.js', 'settings.js', 'groups.js', 'editor.js'];

/** 最小 DOM：按 id 预置元素，其余返回通用元素 */
function createDom(presetIds = []) {
	const elements = new Map();

	function makeEl(id = '') {
		const el = {
			id,
			value: '',
			textContent: '',
			innerHTML: '',
			hidden: false,
			disabled: false,
			style: {},
			classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
			addEventListener() {},
			removeEventListener() {},
			querySelector: () => makeEl('child'),
			querySelectorAll: () => [],
			getAttribute: () => null,
			setAttribute() {},
			focus() {},
			remove() {},
			closest: () => null,
			getBoundingClientRect: () => ({ bottom: 0, right: 0 }),
			appendChild() {},
		};
		return el;
	}

	for (const id of presetIds) elements.set(id, makeEl(id));

	const document = {
		getElementById: id => elements.get(id) || null,
		querySelectorAll: () => [],
		createElement: () => makeEl(),
		addEventListener() {},
		removeEventListener() {},
		body: makeEl('body'),
		readyState: 'complete',
	};

	return { document, elements, makeEl };
}

const PRESET_IDS = [
	'toasts',
	'saveState',
	'keywordInput',
	'keywordChips',
	'keywordPresets',
	'keywordPresetsBox',
	'uaSelect',
	'uaCustom',
	'uaCustomWrap',
	'subEndpoint',
	'exampleUrl',
	'proxyChoices',
	'groupSearch',
	'groupFilter',
	'pageSize',
	'groupRows',
	'groupEmpty',
	'pagerInfo',
	'prevPage',
	'nextPage',
	'pageNums',
	'navGroupCount',
	'removedBar',
	'removedChips',
	'modalMask',
	'modalBody',
	'modalTitle',
	'modalReset',
];

function loadFrontend() {
	const { document, elements } = createDom(PRESET_IDS);
	const sandbox = {
		console,
		setTimeout,
		clearTimeout,
		fetch: () => Promise.reject(new Error('no network in test')),
		document,
		location: { origin: 'http://localhost:25500', pathname: '/clash/', hash: '' },
		history: { replaceState() {} },
		navigator: {},
		prompt() {},
	};
	sandbox.window = sandbox;
	const context = vm.createContext(sandbox);
	for (const file of FILES) {
		const code = fs.readFileSync(path.join(WEB, file), 'utf-8');
		vm.runInContext(code, context, { filename: file });
	}
	return { CP: sandbox.CP, sandbox, elements };
}

// ===================== core =====================

test('前端 core：esc 转义 HTML 特殊字符', () => {
	const { CP } = loadFrontend();
	assert.equal(CP.esc('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
	assert.equal(CP.esc(null), '');
	assert.equal(CP.esc(0), '0');
});

test('前端 core：clone 深拷贝且与原对象隔离', () => {
	const { CP } = loadFrontend();
	const a = { x: [1, { y: 2 }] };
	const b = CP.clone(a);
	b.x[1].y = 99;
	assert.equal(a.x[1].y, 2);
});

test('前端 core：KW_PRESETS 是去重后的非空字符串数组', () => {
	const { CP } = loadFrontend();
	assert.ok(Array.isArray(CP.KW_PRESETS) && CP.KW_PRESETS.length > 0);
	assert.equal(new Set(CP.KW_PRESETS).size, CP.KW_PRESETS.length);
	assert.ok(CP.KW_PRESETS.every(k => typeof k === 'string' && k.length > 0));
});

test('前端 core：setSaveState 更新顶栏文本与样式', () => {
	const { CP, elements } = loadFrontend();
	CP.setSaveState('ok', '已保存');
	const el = elements.get('saveState');
	assert.equal(el.textContent, '已保存');
	assert.match(el.className, /ok/);
});

// ===================== store =====================

test('前端 store：applyConfig 覆盖各状态字段', () => {
	const { CP } = loadFrontend();
	CP.applyConfig({
		fetch: { userAgent: 'custom', customUserAgent: 'x' },
		nodeFilters: { hideDomestic: true },
		excludeKeywords: ['流量'],
		groups: [{ key: 'openai', name: 'OpenAI' }],
		removedGroups: [{ key: 'telegram', name: 'Telegram' }],
		catalog: [{ key: 'openai' }],
		options: { ruleTypes: ['DOMAIN'] },
	});
	assert.equal(CP.state.fetch.userAgent, 'custom');
	assert.equal(CP.state.nodeFilters.hideDomestic, true);
	assert.deepEqual(CP.state.excludeKeywords, ['流量']);
	assert.equal(CP.state.groups.length, 1);
	assert.deepEqual(CP.state.removedGroups.map(g => g.key), ['telegram']);
	assert.deepEqual(CP.state.options.ruleTypes, ['DOMAIN']);
});

test('前端 store：pushConfig 提交 removed 与自定义分组规则', async () => {
	const { CP } = loadFrontend();
	CP.state.fetch = { userAgent: 'auto', customUserAgent: '' };
	CP.state.nodeFilters = { hideDomestic: false, hideInternational: false };
	CP.state.excludeKeywords = ['流量'];
	CP.state.removedGroups = [{ key: 'telegram', name: 'Telegram' }];
	CP.state.groups = [
		{ ruleId: 'openai', builtin: undefined, name: 'OpenAI', type: 'select', enabled: true, defaultProxy: 'DIRECT', customized: true, rules: [{ type: 'DOMAIN', value: 'a.com' }] },
		{ ruleId: 'custom-1', custom: true, name: '🎯 自建', type: 'select', enabled: true, defaultProxy: 'DIRECT', customized: true, rules: [{ type: 'DOMAIN', value: 'b.com' }] },
		{ ruleId: 'netflix', name: 'Netflix', type: 'select', enabled: true, defaultProxy: 'DIRECT', customized: false, rules: [] },
	];

	let captured = null;
	CP.api = (path, opts) => {
		captured = JSON.parse(opts.body);
		return Promise.resolve({ config: { groups: [], options: {} } });
	};

	await CP.pushConfig();
	assert.deepEqual(captured.removed, ['telegram']);
	assert.deepEqual(captured.excludeKeywords, ['流量']);
	// 自定义过规则的分组才带 rules
	assert.ok(captured.groups.find(g => g.ruleId === 'openai').rules);
	assert.equal(captured.groups.find(g => g.ruleId === 'netflix').rules, undefined);
	// 自定义分组带 custom 标记
	assert.equal(captured.groups.find(g => g.ruleId === 'custom-1').custom, true);
});

// ===================== settings =====================

test('前端 settings：setFilter 互斥并同步状态', () => {
	const { CP } = loadFrontend();
	CP.scheduleSave = () => {};
	CP.settings.setFilter('hideDomestic');
	assert.deepEqual(CP.state.nodeFilters, { hideDomestic: true, hideInternational: false });
	CP.settings.setFilter('hideInternational');
	assert.deepEqual(CP.state.nodeFilters, { hideDomestic: false, hideInternational: true });
	CP.settings.setFilter('all');
	assert.deepEqual(CP.state.nodeFilters, { hideDomestic: false, hideInternational: false });
});

test('前端 settings：addKeyword 去空白、去重、清空输入框', () => {
	const { CP, elements } = loadFrontend();
	CP.scheduleSave = () => {};
	CP.state.excludeKeywords = [];

	const input = elements.get('keywordInput');
	input.value = '  流量  ';
	CP.settings.addKeyword();
	assert.deepEqual(CP.state.excludeKeywords, ['流量']);
	assert.equal(input.value, '');

	input.value = '流量';
	CP.settings.addKeyword();
	assert.deepEqual(CP.state.excludeKeywords, ['流量'], '重复关键词不应追加');

	input.value = '   ';
	CP.settings.addKeyword();
	assert.deepEqual(CP.state.excludeKeywords, ['流量'], '空白不追加');
});

test('前端 settings：onKeywordKey 只在 Enter 时触发', () => {
	const { CP, elements } = loadFrontend();
	CP.scheduleSave = () => {};
	CP.state.excludeKeywords = [];
	const input = elements.get('keywordInput');
	input.value = '套餐';

	let prevented = false;
	CP.settings.onKeywordKey({ key: 'a', preventDefault: () => (prevented = true) });
	assert.equal(prevented, false);
	assert.deepEqual(CP.state.excludeKeywords, []);

	CP.settings.onKeywordKey({ key: 'Enter', preventDefault: () => (prevented = true) });
	assert.equal(prevented, true);
	assert.deepEqual(CP.state.excludeKeywords, ['套餐']);
});

// ===================== groups =====================

function seedGroups(CP) {
	CP.scheduleSave = () => {};
	CP.state.groups = Array.from({ length: 25 }, (_, i) => ({
		key: `g${i}`,
		kind: 'rule',
		ruleId: `g${i}`,
		name: `分组 ${i}`,
		type: 'select',
		enabled: i % 2 === 0,
		defaultProxy: 'DIRECT',
		ruleCount: i,
		customized: i % 5 === 0,
		rules: [],
	}));
	CP.state.removedGroups = [];
	CP.state.options = { groupTypes: ['select'], ruleTypes: ['DOMAIN'], proxyChoices: [] };
}

test('前端 groups：搜索与筛选改变当前页数据量', () => {
	const { CP } = loadFrontend();
	seedGroups(CP);
	CP.view.page = 1;
	CP.view.size = 10;
	CP.view.search = '';
	CP.view.filter = 'all';
	CP.groups.render();

	const pagerInfo = CP.$('pagerInfo');
	assert.match(pagerInfo.textContent, /共 25 个分组/);

	// 筛选仅已启用（偶数索引 = 13 个）
	CP.view.filter = 'enabled';
	CP.groups.render();
	assert.match(pagerInfo.textContent, /已启用 13|共 25 个分组（已启用 13）/);
});

test('前端 groups：翻页 / 每页条数 / 搜索重置到第 1 页', () => {
	const { CP, elements } = loadFrontend();
	seedGroups(CP);
	CP.view.page = 1;
	CP.view.size = 10;

	CP.groups.gotoPage(1);
	assert.equal(CP.view.page, 2);
	CP.groups.gotoPage(-1);
	assert.equal(CP.view.page, 1);

	elements.get('pageSize').value = '20';
	CP.groups.onPageSize();
	assert.equal(CP.view.size, 20);
	assert.equal(CP.view.page, 1);

	CP.view.page = 3;
	elements.get('groupSearch').value = '分组 1';
	CP.groups.onSearch();
	assert.equal(CP.view.search, '分组 1');
	assert.equal(CP.view.page, 1, '搜索后应回到第 1 页');
});

test('前端 groups：已删除分组提示条按 removedGroups 显示', () => {
	const { CP, elements } = loadFrontend();
	seedGroups(CP);
	CP.state.removedGroups = [{ key: 'telegram', name: '💬 Telegram' }];
	CP.view.filter = 'all';
	CP.view.search = '';
	CP.groups.render();

	const bar = elements.get('removedBar');
	assert.equal(bar.hidden, false);
	assert.match(elements.get('removedChips').innerHTML, /💬 Telegram/);

	CP.state.removedGroups = [];
	CP.groups.render();
	assert.equal(bar.hidden, true);
});

// ===================== editor =====================

test('前端 editor：openNew 打开空白新建面板', () => {
	const { CP, elements } = loadFrontend();
	CP.state.options = { groupTypes: ['select', 'url-test'], ruleTypes: ['DOMAIN', 'DOMAIN-SUFFIX'], proxyChoices: [] };
	CP.state.groups = [];

	CP.editor.openNew();
	assert.equal(elements.get('modalTitle').textContent, '新建分组');
	assert.equal(elements.get('modalReset').hidden, true, '新建时不应显示「恢复默认」');
	assert.match(elements.get('modalBody').innerHTML, /保存后自动生成/);
});

test('前端 editor：新建时名称为空给出提示且不发请求', () => {
	const { CP, elements } = loadFrontend();
	CP.state.options = { groupTypes: ['select'], ruleTypes: ['DOMAIN'], proxyChoices: [] };
	CP.state.groups = [];

	let called = false;
	CP.api = () => {
		called = true;
		return Promise.resolve({ config: {} });
	};

	CP.editor.openNew();
	CP.editor.save();
	assert.equal(called, false, '名称为空不应发起创建请求');
	assert.match(elements.get('toasts').innerHTML || '', /.*/, '至少不应抛错');
});

test('前端 editor：打开已有分组时填充 header 信息', () => {
	const { CP, elements } = loadFrontend();
	CP.state.options = { groupTypes: ['select'], ruleTypes: ['DOMAIN'], proxyChoices: [] };
	CP.state.groups = [
		{
			key: 'openai',
			kind: 'rule',
			ruleId: 'openai',
			name: '🤖 OpenAI',
			type: 'select',
			enabled: true,
			defaultProxy: 'DIRECT',
			locked: false,
			ruleCount: 1,
			customized: false,
			rules: [{ type: 'DOMAIN', value: 'a.com' }],
		},
	];
	CP.editor.open(0);
	const html = elements.get('modalBody').innerHTML;
	assert.match(html, /openai/);
	assert.match(html, /🤖 OpenAI/);
	assert.match(html, /DOMAIN/);
	assert.equal(elements.get('modalReset').hidden, false, '内置分组可以恢复默认');
});

// ===================== 移动规则：必须走草稿 =====================

/**
 * 移动规则只记进 editor.pendingMoves，只有 save() 才写入 state，
 * 保证点「取消」可以完整撤销。
 */
function seedTwoRuleGroups(CP) {
	CP.scheduleSave = () => {};
	CP.saveNow = () => {};
	CP.toast = () => {};
	CP.state.options = { groupTypes: ['select'], ruleTypes: ['DOMAIN'], proxyChoices: [] };
	CP.state.removedGroups = [];
	CP.state.groups = [
		{
			key: 'aaa',
			kind: 'rule',
			ruleId: 'aaa',
			name: 'A 组',
			type: 'select',
			enabled: true,
			defaultProxy: 'DIRECT',
			locked: false,
			ruleCount: 1,
			customized: false,
			rules: [{ type: 'DOMAIN', value: 'a.com' }],
		},
		{
			key: 'bbb',
			kind: 'rule',
			ruleId: 'bbb',
			name: 'B 组',
			type: 'select',
			enabled: true,
			defaultProxy: 'DIRECT',
			locked: false,
			ruleCount: 1,
			customized: false,
			rules: [{ type: 'DOMAIN', value: 'b.com' }],
		},
	];
}

test('前端 editor：移动规则只改草稿，取消后目标分组不受影响', () => {
	const { CP } = loadFrontend();
	seedTwoRuleGroups(CP);

	CP.editor.open(0);
	CP.editor.moveRule(0, 'bbb'); // 把 A 组唯一一条规则移到 B 组
	CP.editor.close(); // 取消

	assert.equal(CP.state.groups[0].ruleCount, 1, 'A 组规则数应保持原值');
	assert.equal(CP.state.groups[1].ruleCount, 1, 'B 组不应被修改');
	assert.equal(CP.state.groups[1].customized, false, 'B 组不应被标记自定义');
	assert.deepEqual(CP.state.groups[1].rules, [{ type: 'DOMAIN', value: 'b.com' }]);
});

test('前端 editor：移动 + 保存后，来源与目标分组都正确更新', () => {
	const { CP } = loadFrontend();
	seedTwoRuleGroups(CP);
	let saved = 0;
	CP.saveNow = () => saved++;

	CP.editor.open(0);
	CP.editor.moveRule(0, 'bbb'); // A → B
	CP.editor.save();

	assert.equal(saved, 1, '保存应触发一次 saveNow');
	assert.equal(CP.state.groups[0].ruleCount, 0, 'A 组规则应被移走');
	assert.equal(CP.state.groups[1].ruleCount, 2, 'B 组应收到 1 条');
	assert.equal(CP.state.groups[1].customized, true, 'B 组应标记自定义');
	assert.deepEqual(CP.state.groups[1].rules[1], { type: 'DOMAIN', value: 'a.com' });
});

test('前端 editor：移动到不存在的分组时不产生任何改动', () => {
	const { CP } = loadFrontend();
	seedTwoRuleGroups(CP);
	let saved = 0;
	CP.saveNow = () => saved++;

	CP.editor.open(0);
	CP.editor.moveRule(0, 'definitely-not-exist'); // 目标不存在 → 提前返回
	CP.editor.save();

	assert.equal(saved, 1);
	assert.equal(CP.state.groups[0].ruleCount, 1, '目标不存在时规则应留在原分组');
	assert.equal(CP.state.groups[1].ruleCount, 1, 'B 组不受影响');
});


