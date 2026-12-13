/**
 * 配置模型：出厂目录 + 用户增量
 *
 * 出厂目录（catalog）完全由代码与 resources/ 推导：
 *   - BUILTIN_SPEC 里的内置分组
 *   - resources/rules/*.json 里的规则分组
 *  因此新增一个规则文件，重启后分组自动出现 —— 不需要任何「同步」操作。
 *
 * config/default.json 只存差异（用户动作）：
 *   removed   [key]                 从出厂目录里删掉的分组
 *   overrides { [key]: {…} }        与出厂不同的字段（名称 / 类型 / 开关 / 默认出口）
 *   custom    [{ id, name, … }]     用户自建的分组（不在出厂目录里）
 *
 * 生效清单 = catalog - removed + overrides + custom，每次读取实时合并。
 * 改过的规则（含自定义分组）单独存 config/rules.json（{ [ruleId]: string[] }）。
 *
 * 被 proxy-groups.js 硬编码引用的内置分组（select / auto / fallback）不可删除 / 改名。
 *
 * 本服务只做订阅转换：不保存订阅地址、不托管订阅内容。
 */

const { ruleManager, ALWAYS_ON_RULE_ID } = require('../rules');
const { normalizeRuleList, describeRules } = require('../rules/spec');
const store = require('./store');
const logger = require('../logger');

const log = logger.create('config');

/** 规则分组未配置时的兜底默认出口（与 proxy-groups.js 的分支一致） */
const DEFAULT_RULE_PROXY = '♻️ 自动选择';

/** 可选的分组类型 */
const GROUP_TYPES = ['select', 'url-test', 'fallback'];

/**
 * 内置分组：名字与类型是结构的一部分（规则与其它分组都引用它们），
 * 因此只允许改开关 / 默认出口。
 */
const BUILTIN_SPEC = {
	select: { name: '🚀 节点选择', type: 'select', defaultProxy: '♻️ 自动选择' },
	auto: { name: '♻️ 自动选择', type: 'url-test', defaultProxy: '♻️ 自动选择' },
	domestic: { name: '🇨🇳 中国大陆', type: 'select', defaultProxy: 'DIRECT' },
	regions: { name: '🌏 地区分组', type: 'url-test', defaultProxy: '♻️ 自动选择' },
	fallback: { name: '🐟 漏网之鱼', type: 'select', defaultProxy: '🚀 节点选择' },
};
/** 名称被生成器硬编码引用的内置分组：不可删除、不可改名、不可禁用 */
const LOCKED_BUILTINS = new Set(['select', 'auto', 'fallback']);

/**
 * 自定义分组 id 前缀。
 * id 同时也是规则分组标识：rules.json 以它为键，rulePlan 以它为 flag。
 * 前缀保证不会与 resources/rules/*.json 的文件名冲突。
 */
const CUSTOM_ID_PREFIX = 'custom-';
const CUSTOM_ID_RE = /^custom-[a-z0-9-]+$/;

/** 分组名长度上限（过长会在客户端里挤成一团） */
const MAX_GROUP_NAME_LENGTH = 40;

function isCustomId(value) {
	return CUSTOM_ID_RE.test(String(value == null ? '' : value).trim());
}

/** 下一个可用的自定义分组 id（custom-1、custom-2 …，跳过已占用的） */
function nextCustomId(raw) {
	const used = new Set(
		(Array.isArray(raw && raw.custom) ? raw.custom : [])
			.map(c => (c && c.id ? String(c.id) : ''))
			.filter(Boolean),
	);
	let n = 1;
	while (used.has(`${CUSTOM_ID_PREFIX}${n}`)) n++;
	return `${CUSTOM_ID_PREFIX}${n}`;
}

// ===================== 归一化 =====================

function normalizeNodeFilters(raw = {}) {
	return {
		hideDomestic: !!raw.hideDomestic,
		hideInternational: !!raw.hideInternational,
	};
}

function normalizeFetch(raw = {}) {
	const userAgent =
		typeof raw.userAgent === 'string' && raw.userAgent.trim() ? raw.userAgent.trim() : 'auto';
	const customUserAgent =
		typeof raw.customUserAgent === 'string' ? raw.customUserAgent.trim() : '';
	return { userAgent, customUserAgent };
}

/**
 * 排除关键词的持久化归一化：去空白 / 去重 / **保留原大小写与顺序**。
 *
 * 注意与 converter/node-filters.js 的 toUpperKeywords 区别：
 *   这个用于写盘（用户写成 "ipv6" 就存 "ipv6"，不偷改输入），
 *   那个用于匹配（节点名与关键词都转大写后比对）。
 * 两者刻意不同：一个面向“所见即所得”，一个面向“大小写不敏感”。
 *
 * 空串会被剔除 —— 否则它会匹配任何节点名，把整份订阅过滤空。
 */
function normalizeKeywordsForStore(list) {
	const out = [];
	for (const raw of Array.isArray(list) ? list : []) {
		const kw = String(raw == null ? '' : raw).trim();
		if (!kw || out.includes(kw)) continue;
		out.push(kw);
	}
	return out;
}

// ===================== 分组描述 =====================

/** 规则文件的内置规则（文本数组） */
function defaultRulesOf(ruleId) {
	const rc = ruleManager.getById(ruleId);
	return rc && Array.isArray(rc.rules) ? rc.rules : [];
}

/** 分组的 key：规则分组用 ruleId，内置分组用 builtin */
function groupKey(entry = {}) {
	return entry.ruleId || entry.builtin || '';
}

/** 某分组的出厂默认（名称 / 类型 / 默认出口 / 规则） */
function defaultsOf(entry = {}) {
	if (entry.ruleId) {
		const rc = ruleManager.getById(entry.ruleId);
		if (!rc) return null;
		return {
			key: entry.ruleId,
			kind: 'rule',
			ruleId: entry.ruleId,
			name: rc.name,
			type: rc.type || 'select',
			enabled: true,
			defaultProxy: DEFAULT_RULE_PROXY,
			locked: false,
			rules: defaultRulesOf(entry.ruleId),
		};
	}

	const spec = BUILTIN_SPEC[entry.builtin];
	if (!spec) return null;
	return {
		key: entry.builtin,
		kind: 'builtin',
		builtin: entry.builtin,
		name: spec.name,
		type: spec.type,
		enabled: true,
		defaultProxy: spec.defaultProxy,
		locked: LOCKED_BUILTINS.has(entry.builtin),
		rules: [],
	};
}

/**
 * 出厂分组清单。
 *
 * 顺序以基线文件为准（部署人员在那里排定界面顺序）；
 * 资源里新增、基线里还没有的规则分组追加在末尾，供「同步内置分组」使用。
 */
function catalog() {
	const seen = new Set();
	const out = [];

	for (const entry of store.loadBaseline().groups || []) {
		const key = groupKey(entry);
		if (!key || seen.has(key)) continue;
		if (!defaultsOf(entry)) {
			log.warn('配置里的分组已无对应规则文件，忽略', { key });
			continue;
		}
		seen.add(key);

		const d = defaultsOf(entry);
		out.push({
			...d,
			name: entry.name || d.name,
			type: GROUP_TYPES.includes(entry.type) ? entry.type : d.type,
			enabled: d.locked ? true : entry.enabled !== false,
			defaultProxy: entry.defaultProxy || d.defaultProxy,
		});
	}

	for (const rc of ruleManager.getAll()) {
		if (rc.id === ALWAYS_ON_RULE_ID || seen.has(rc.id)) continue;
		seen.add(rc.id);
		out.push(defaultsOf({ ruleId: rc.id }));
	}

	return out;
}

/**
 * 规则覆盖归一化：rules.json 可能被手工改坏，坏数据一律忽略并回落内置规则，
 * 不能让一条坏规则把整个配置页弄成 500。
 * @returns {string[]|null} 没有覆盖 / 无效时返回 null
 */
function normalizeOverride(list) {
	if (!Array.isArray(list)) return null;
	try {
		return normalizeRuleList(list);
	} catch (err) {
		log.warn('规则覆盖无效，已忽略', { err: err.message });
		return null;
	}
}

/** 生效分组清单 = 出厂目录 - 已删除 + 用户覆盖 + 自定义分组 */
function effectiveGroups(raw, ruleOverrides = {}) {
	const removed = new Set(Array.isArray(raw.removed) ? raw.removed : []);
	const overrides = raw.overrides && typeof raw.overrides === 'object' ? raw.overrides : {};

	const out = catalog()
		.filter(d => d.locked || !removed.has(d.key))
		.map(d => {
			const o = overrides[d.key] && typeof overrides[d.key] === 'object' ? overrides[d.key] : {};
			const override = normalizeOverride(ruleOverrides[d.key]);
			const rules = override || d.rules;
			const name = String(o.name == null ? '' : o.name).trim();
			const proxy = String(o.defaultProxy == null ? '' : o.defaultProxy).trim();

			return {
				key: d.key,
				kind: d.kind,
				...(d.ruleId ? { ruleId: d.ruleId } : { builtin: d.builtin }),
				name: d.locked ? d.name : name || d.name,
				type: d.locked ? d.type : GROUP_TYPES.includes(o.type) ? o.type : d.type,
				// 未覆盖时沿用出厂默认（如 regions 出厂即关闭），不能一律视为开启
				enabled: d.locked ? true : o.enabled === undefined ? d.enabled : o.enabled !== false,
				defaultProxy: proxy || d.defaultProxy,
				locked: d.locked,
				ruleCount: rules.length,
				customized: Boolean(override) && override.join('\n') !== d.rules.join('\n'),
				rules: describeRules(rules),
			};
		});

	// 自定义分组追加在末尾，顺序即创建顺序
	const seen = new Set(out.map(g => g.key));
	for (const c of Array.isArray(raw.custom) ? raw.custom : []) {
		const id = String((c && c.id) || '').trim();
		if (!isCustomId(id) || seen.has(id)) continue;
		seen.add(id);

		const override = normalizeOverride(ruleOverrides[id]);
		const rules = override || [];
		out.push({
			key: id,
			kind: 'rule',
			ruleId: id,
			custom: true,
			name: String(c.name == null ? '' : c.name).trim() || id,
			type: GROUP_TYPES.includes(c.type) ? c.type : 'select',
			enabled: c.enabled !== false,
			defaultProxy: String(c.defaultProxy == null ? '' : c.defaultProxy).trim() || DEFAULT_RULE_PROXY,
			locked: false,
			ruleCount: rules.length,
			customized: Boolean(override),
			rules: describeRules(rules),
		});
	}

	return out;
}

/** 已删除的分组（供界面展示与恢复） */
function removedGroups(raw) {
	const removed = new Set(Array.isArray(raw.removed) ? raw.removed : []);
	return catalog()
		.filter(d => !d.locked && removed.has(d.key))
		.map(d => ({ key: d.key, name: d.name }));
}

// ===================== 对外接口 =====================

/** 读取生效配置（出厂目录 - 已删除 + 用户覆盖，实时合并） */
function readConfig() {
	const raw = store.loadCurrent();
	return {
		fetch: normalizeFetch(raw.fetch),
		nodeFilters: normalizeNodeFilters(raw.nodeFilters),
		excludeKeywords: normalizeKeywordsForStore(raw.excludeKeywords),
		groups: effectiveGroups(raw, store.loadRuleOverrides()),
		removedGroups: removedGroups(raw),
	};
}

/**
 * 保存配置 —— 只写差异。
 *
 *   config/default.json  removed + overrides（内置分组）+ custom（自建分组）
 *   config/rules.json    { [ruleId]: string[] }，只存与内置规则不同的分组
 *
 * 与出厂值相同的字段一律不落盘：出厂目录一变（改基线 / 加规则文件），
 * 未覆盖的部分自动跟着变。
 *
 * @param {Object} input 配置页回传的完整配置
 * @returns {Object} 保存后的生效配置
 */
function saveConfig(input = {}) {
	const catalogMap = new Map(catalog().map(d => [d.key, d]));
	// 内置分组的出厂名；自定义分组不能与之重名（proxy-group 重名会互相覆盖）
	const builtinNames = new Set(catalog().map(d => d.name));

	const overrides = {};
	const ruleOverrides = {};
	const custom = [];
	const seen = new Set();
	const usedNames = new Map(); // name -> key

	for (const entry of Array.isArray(input.groups) ? input.groups : []) {
		if (!entry) continue;

		// ---------- 自定义分组 ----------
		if (entry.custom || isCustomId(entry.ruleId) || isCustomId(entry.key)) {
			const id = String(entry.ruleId || entry.key || entry.id || '').trim();
			if (!isCustomId(id) || seen.has(id)) continue;
			seen.add(id);

			const name = String(entry.name == null ? '' : entry.name).trim();
			if (!name) continue; // 无名分组直接丢弃
			if (name.length > MAX_GROUP_NAME_LENGTH) {
				throw new Error(`分组名「${name}」过长（最多 ${MAX_GROUP_NAME_LENGTH} 字）`);
			}
			if (builtinNames.has(name)) {
				throw new Error(`分组名「${name}」与内置分组重名`);
			}
			if (usedNames.has(name)) {
				throw new Error(`分组名「${name}」重复`);
			}
			usedNames.set(name, id);

			const item = { id, name };
			if (GROUP_TYPES.includes(entry.type) && entry.type !== 'select') item.type = entry.type;
			const proxy = String(entry.defaultProxy == null ? '' : entry.defaultProxy).trim();
			if (proxy) item.defaultProxy = proxy;
			if (entry.enabled === false) item.enabled = false;
			custom.push(item);

			// 自定义分组没有内置规则，有规则即视为自定义
			if (Array.isArray(entry.rules)) {
				const rules = normalizeRuleList(entry.rules);
				if (rules.length) ruleOverrides[id] = rules;
			}
			continue;
		}

		// ---------- 内置分组 ----------
		const key = groupKey(entry);
		if (!key || seen.has(key)) continue;

		const d = catalogMap.get(key);
		if (!d) {
			log.warn('提交的分组已无对应规则，已忽略', { key });
			continue;
		}
		seen.add(key);

		const item = {};
		if (!d.locked) {
			const name = String(entry.name == null ? '' : entry.name).trim();
			if (name && name !== d.name) {
				if (builtinNames.has(name) && name !== d.name) {
					throw new Error(`分组名「${name}」与其它内置分组重名`);
				}
				if (usedNames.has(name)) {
					throw new Error(`分组名「${name}」重复`);
				}
				item.name = name;
			}
			usedNames.set(name || d.name, key);
			if (entry.type && GROUP_TYPES.includes(entry.type) && entry.type !== d.type) {
				item.type = entry.type;
			}
			const enabled = entry.enabled === undefined ? d.enabled : entry.enabled !== false;
			if (enabled !== d.enabled) item.enabled = enabled;
		}
		const proxy = String(entry.defaultProxy == null ? '' : entry.defaultProxy).trim();
		if (proxy && proxy !== d.defaultProxy) item.defaultProxy = proxy;
		if (Object.keys(item).length) overrides[key] = item;

		// 规则单独存：只在偏离内置规则时落盘
		if (d.kind === 'rule' && Array.isArray(entry.rules)) {
			const rules = normalizeRuleList(entry.rules);
			if (rules.join('\n') !== d.rules.join('\n')) ruleOverrides[d.ruleId] = rules;
		}
	}

	// 删除清单：只记有效、非锁定、确实存在于出厂目录里的分组
	const removed = [];
	const removedSeen = new Set();
	for (const key of Array.isArray(input.removed) ? input.removed : []) {
		const d = catalogMap.get(key);
		if (!d || d.locked || removedSeen.has(key)) continue;
		removedSeen.add(key);
		removed.push(key);
	}

	const data = {
		fetch: normalizeFetch(input.fetch),
		nodeFilters: normalizeNodeFilters(input.nodeFilters),
		excludeKeywords: normalizeKeywordsForStore(input.excludeKeywords),
	};
	if (removed.length) data.removed = removed;
	if (Object.keys(overrides).length) data.overrides = overrides;
	if (custom.length) data.custom = custom;

	store.writeCurrent(data);

	// 没有自定义规则时直接删掉 rules.json，不留一个空对象文件
	if (Object.keys(ruleOverrides).length) store.writeRuleOverrides(ruleOverrides);
	else store.removeRuleOverrides();

	log.info('配置已保存', {
		path: store.CONFIG_PATH,
		rulesPath: store.RULES_PATH,
		removed: removed.length ? removed : undefined,
		overrides: Object.keys(overrides).length ? Object.keys(overrides) : undefined,
		custom: custom.length ? custom.map(c => c.id) : undefined,
		customized: Object.keys(ruleOverrides).length ? Object.keys(ruleOverrides) : undefined,
		excludeKeywords: normalizeKeywordsForStore(input.excludeKeywords).length,
		fetch: JSON.stringify(normalizeFetch(input.fetch)),
	});

	return readConfig();
}

/**
 * 新建一个自定义分组（分配 id 后走 saveConfig）。
 *
 * @param {{name:string, type?:string, defaultProxy?:string, enabled?:boolean, rules?:Array}} input
 * @returns {{id:string, config:Object}}
 */
function createCustomGroup(input = {}) {
	const name = String(input.name == null ? '' : input.name).trim();
	if (!name) throw new Error('分组名称不能为空');
	if (name.length > MAX_GROUP_NAME_LENGTH) {
		throw new Error(`分组名「${name}」过长（最多 ${MAX_GROUP_NAME_LENGTH} 字）`);
	}

	const cfg = readConfig();
	if (cfg.groups.some(g => g.name === name)) {
		throw new Error(`分组名「${name}」已存在`);
	}

	const raw = store.loadCurrent();
	const id = nextCustomId(raw);

	const config = saveConfig({
		fetch: cfg.fetch,
		nodeFilters: cfg.nodeFilters,
		excludeKeywords: cfg.excludeKeywords,
		removed: cfg.removedGroups.map(g => g.key),
		groups: [
			...cfg.groups,
			{
				custom: true,
				ruleId: id,
				name,
				type: input.type,
				defaultProxy: input.defaultProxy,
				enabled: input.enabled,
				rules: Array.isArray(input.rules) ? input.rules : [],
			},
		],
	});

	return { id, config };
}

/** 恢复出厂设置：删掉 config/default.json 与 config/rules.json */
function resetConfig() {
	try {
		store.removeCurrent();
		store.removeRuleOverrides();
	} catch (err) {
		log.fail('重置配置失败', err, { path: store.CONFIG_PATH });
		throw err;
	}
	log.info('配置已重置为出厂默认', { path: store.CONFIG_PATH, rulesPath: store.RULES_PATH });
	return readConfig();
}

/**
 * 恢复已删除的分组（回到出厂目录里的位置与默认值）。
 * 不传 keys 表示全部恢复。
 *
 * @param {string[]} [keys]
 * @returns {{restored:string[], config:Object}}
 */
function restoreGroups(keys) {
	const raw = store.loadCurrent();
	const gone = removedGroups(raw);
	const targets =
		Array.isArray(keys) && keys.length ? gone.filter(g => keys.includes(g.key)) : gone;

	if (!targets.length) return { restored: [], config: readConfig() };

	const drop = new Set(targets.map(g => g.key));
	const config = saveConfig({
		...readConfig(),
		removed: gone.filter(g => !drop.has(g.key)).map(g => g.key),
	});

	log.info('已恢复删除的分组', { restored: [...drop] });
	return { restored: [...drop], config };
}

module.exports = {
	CONFIG_PATH: store.CONFIG_PATH,
	RULES_PATH: store.RULES_PATH,
	GROUP_TYPES,
	catalog,
	readConfig,
	saveConfig,
	resetConfig,
	restoreGroups,
	createCustomGroup,
	isCustomId,
};
