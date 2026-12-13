/**
 * 分组引用的完整性检查
 *
 * 生成完分组后必须过一遍这里，因为 mihomo 对两类引用错误是**零容忍**的 ——
 * 一旦命中就拒绝加载整份配置，用户看到的是「订阅完全不可用」，
 * 而从 YAML 上看不出任何异常：
 *
 *   loop is detected in ProxyGroup   分组之间循环引用
 *   proxy [xxx] not found            引用了不存在的分组 / 节点
 *
 * 本模块只做纯图算法：输入输出都是 groups 数组，不关心分组是怎么生成的。
 * 「怎么建分组」在 index.js，「建完后的安全检查」在这里。
 */

const logger = require('../logger');

const log = logger.create('groups');

/**
 * 内核内置的代理名，无需在 groups 中定义。
 * 出现在候选里是合法的，清理悬空引用时必须保留。
 */
const BUILTIN_PROXIES = new Set(['DIRECT', 'REJECT', 'PASS', 'GLOBAL']);

/**
 * 判断 from 是否（间接）引用 target。
 *
 * 用于环检测：若候选分组 p 能走回当前分组 g，把 p 放进 g 的候选就构成环。
 * 带 seen 集合防自身死循环。
 */
function referencesBack(from, target, byName, seen) {
	if (from === target) return true;
	if (seen.has(from)) return false;
	seen.add(from);
	const g = byName.get(from);
	if (!g || !Array.isArray(g.proxies)) return false;
	for (const p of g.proxies) {
		if (byName.has(p) && referencesBack(p, target, byName, seen)) return true;
	}
	return false;
}

/**
 * 断开分组之间的循环引用。
 *
 * 典型场景：`🚀 节点选择` 的候选含 `🇨🇳 中国大陆`，
 * 若中国大陆又列出 `🚀 节点选择`，两者互引成环。
 *
 * 处理方式：逐个分组检查它的每个「分组候选」，若该候选能走回本分组，
 * 就把这条引用移除（保留 DIRECT 兜底，避免分组变空）。
 *
 * @param {Array} groups
 * @returns {Array} 同一个数组（就地修正）
 */
function breakGroupCycles(groups) {
	const byName = new Map(groups.map(g => [g.name, g]));
	let removed = 0;

	for (const group of groups) {
		if (!Array.isArray(group.proxies)) continue;
		const before = group.proxies.length;
		group.proxies = group.proxies.filter(p => {
			if (!byName.has(p)) return true; // 不是分组引用，与环无关
			// p 能走回本分组 → 保留它就成环
			const cyclic = referencesBack(p, group.name, byName, new Set());
			if (cyclic) removed++;
			return !cyclic;
		});
		if (group.proxies.length === 0) group.proxies = ['DIRECT'];
		if (group.proxies.length !== before) {
			log.warn('分组存在循环引用，已移除造成环的候选', {
				group: group.name,
				removed: before - group.proxies.length,
			});
		}
	}

	if (removed) {
		log.warn('已断开分组循环引用（否则内核会拒绝加载整份配置）', { removed });
	}
	return groups;
}

/**
 * 移除对不存在分组的引用，并保证每个分组至少有一项。
 *
 * 宁可牺牲个别条目，也要保证输出始终能被客户端加载。
 *
 * @param {Array} groups
 * @param {string[]} [proxyNames] 实际存在的节点名（引用节点是合法的，不能误删）
 * @returns {Array} 同一个数组（就地修正）
 */
function sanitizeGroupRefs(groups, proxyNames = []) {
	const valid = new Set([...groups.map(g => g.name), ...BUILTIN_PROXIES, ...proxyNames]);

	for (const group of groups) {
		if (!Array.isArray(group.proxies)) continue;

		const kept = group.proxies.filter(p => valid.has(p));
		if (kept.length !== group.proxies.length) {
			const removed = group.proxies.filter(p => !valid.has(p));
			log.warn('分组中包含不存在的引用，已移除', {
				group: group.name,
				removed: removed.length,
				sample: removed.slice(0, 5),
			});
		}
		// 空分组同样会被内核拒绝，兜底为直连
		group.proxies = kept.length ? kept : ['DIRECT'];
	}
	// 必须在悬空引用清理之后做：先保证引用都存在，再判断是否成环
	return breakGroupCycles(groups);
}

module.exports = { BUILTIN_PROXIES, referencesBack, breakGroupCycles, sanitizeGroupRefs };
