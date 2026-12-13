/**
 * 节点过滤与命名修正
 *
 * 顺序：
 *   1. 关键词排除
 *   2. 国内 / 国际开关
 *   3. 与内置策略 / 分组重名的节点改名，重名节点去重
 *
 * 第 3 步放在最后：只要任一过滤条件把所有节点都排除掉，就立即抛错 ——
 * 否则会产出一份「没有真实节点」的空壳配置，客户端能加载但一个节点都用不了。
 */

const { isDomestic } = require('../groups');
const logger = require('../logger');

const log = logger.create('converter');

/**
 * 归一化排除关键词用于匹配：去空白 → 转大写 → 丢弃空串。
 *
 * 空串是任意字符串的子串，若不剔除，一条误配置的关键词就会把全部节点排除干净。
 * 注意与 config/model.js 的 normalizeKeywordsForStore 的区别：
 *   那个用于持久化（去重 + 保留原大小写，用户写成 "ipv6" 就存 "ipv6"），
 *   这个用于匹配（统一转大写，节点名也转大写后比对）。两者刻意不同、不可混用。
 *
 * @param {Array} keywords
 * @returns {string[]}
 */
function toUpperKeywords(keywords) {
	return (Array.isArray(keywords) ? keywords : [])
		.map(k => String(k).trim().toUpperCase())
		.filter(Boolean);
}

/**
 * 按关键词排除节点。
 * 幂等：传入原始关键词列表或已归一化的列表均可，空列表 = 不过滤。
 * @param {Array} proxies
 * @param {Array} keywords
 */
function filterByExcludeKeywords(proxies, keywords) {
	const upperKeywords = toUpperKeywords(keywords);
	if (!upperKeywords.length) return proxies;
	return proxies.filter(p => {
		const upper = String(p.name || '').toUpperCase();
		return !upperKeywords.some(kw => upper.includes(kw));
	});
}

/**
 * 全部节点都被过滤规则排除时抛出。
 * 这是用户的过滤配置问题而非服务端故障，上层应据此返回 400 并给出可操作提示。
 */
class AllProxiesFilteredError extends Error {
	constructor(totalNodes, hint) {
		super(`全部 ${totalNodes} 个节点都被过滤条件排除，无法生成可用配置`);
		this.name = 'AllProxiesFilteredError';
		this.code = 'ALL_PROXIES_FILTERED';
		this.totalNodes = totalNodes;
		this.hint =
			hint || '请放宽「排除关键词」或「节点过滤」，或检查是否误填了会命中全部节点的关键词';
	}
}

/** 内核内置策略名：节点不能与之同名 */
const RESERVED_PROXY_NAMES = new Set(['DIRECT', 'REJECT', 'PASS', 'GLOBAL']);

/**
 * 处理两类会让 mihomo 报错或让节点「选不中」的命名问题：
 *
 * 1. 与内置策略 / 分组同名（`DIRECT` / `REJECT` / `🚀 节点选择` …）
 *    候选列表里会同时出现分组与这个节点，内核一律解析成分组 / 内置策略，
 *    于是该节点永远选不中，而配置看起来完全正常 —— 极难排查。
 *    重命名成 `DIRECT (节点)` 即可区分。
 *
 * 2. 重名
 *    mihomo 不允许代理重名。单份订阅内部的重名由 parseSubscriptionList 处理，
 *    但「直接传 proxies 数组」的调用路径（单测、脚本）不经过那里，
 *    所以这里再兜一次。
 *
 * @param {Array} proxies
 * @param {string[]} extraReserved 本次实际会生成的分组名（节点不能与之同名）
 * @returns {Array} 处理后的节点（原地修改 name）
 */
function dedupeAndRenameReserved(proxies, extraReserved = []) {
	const reserved = new Set(extraReserved.map(String));
	const seen = new Set();
	const renamed = [];
	const dropped = [];

	const out = proxies.filter(p => {
		let name = String(p.name || '').trim();
		if (!name) return true; // 无名节点交给分组阶段兜底，不在这里丢

		// 内置策略大小写不敏感；分组名是中文 / emoji，精确匹配
		if (reserved.has(name) || RESERVED_PROXY_NAMES.has(name.toUpperCase())) {
			const next = `${name} (节点)`;
			if (!renamed.some(r => r.from === name)) renamed.push({ from: name, to: next });
			name = next;
			p.name = next;
		}

		if (seen.has(name)) {
			dropped.push(name);
			return false;
		}
		seen.add(name);
		return true;
	});

	if (renamed.length) {
		log.warn('节点名与内核内置策略重名，已重命名', {
			count: renamed.length,
			sample: renamed.slice(0, 5).map(r => `${r.from} → ${r.to}`),
		});
	}
	if (dropped.length) {
		log.warn('节点重名，已保留先出现的一个', {
			dropped: dropped.length,
			sample: dropped.slice(0, 5),
		});
	}
	return out;
}

/**
 * 按用户配置过滤节点。
 *
 * @param {Array} proxies
 * @param {Object} nodeFilters - { hideDomestic, hideInternational }
 * @param {Array} excludeKeywords
 * @param {string[]} reservedNames - 节点不能与之同名的分组名
 * @returns {Array} 过滤后的节点
 */
function applyNodeFilters(proxies, nodeFilters = {}, excludeKeywords = [], reservedNames = []) {
	const { hideDomestic = false, hideInternational = false } = nodeFilters;

	// 0. 关键词排除（空串会命中所有节点，由 filterByExcludeKeywords 内部剔除）
	const afterKeywords = filterByExcludeKeywords(proxies, excludeKeywords);
	let activeProxies = afterKeywords;

	// 0.5 国内 / 国际过滤（两个同时开启 = 无意义，回退为不过滤）
	if (hideDomestic && !hideInternational) {
		activeProxies = activeProxies.filter(p => !isDomestic(p.name));
	} else if (hideInternational && !hideDomestic) {
		activeProxies = activeProxies.filter(p => isDomestic(p.name));
	}

	// 逐阶段记录数量变化：节点「莫名少了」时，靠这一行就能定位是哪一步吃掉的
	const kwHit = toUpperKeywords(excludeKeywords).filter(kw =>
		proxies.some(p =>
			String(p.name || '')
				.toUpperCase()
				.includes(kw),
		),
	);
	log.debug('节点过滤', {
		in: proxies.length,
		afterKeywords: afterKeywords.length,
		hideDomestic,
		hideInternational,
		out: activeProxies.length,
		keywords: excludeKeywords.length,
		hitKeywords: kwHit.length ? kwHit : undefined,
	});

	if (afterKeywords.length !== proxies.length) {
		const kept = new Set(afterKeywords);
		const removed = proxies.filter(p => !kept.has(p));
		log.info('关键词过滤移除了节点', {
			removed: removed.length,
			sample: removed.slice(0, 15).map(p => p.name),
			hitKeywords: kwHit.length ? kwHit : undefined,
		});
	}

	if (proxies.length > 0 && activeProxies.length === 0) {
		const reasons = [];
		// 只列出「真的减少了节点」的条件：默认配置带了一批关键词与开关，
		// 把没起作用的也写进提示会把用户的排查方向带偏。
		if (afterKeywords.length < proxies.length && kwHit.length) {
			reasons.push(`排除关键词「${kwHit.join('、')}」`);
		}
		if (afterKeywords.length > 0) {
			if (hideDomestic && !hideInternational) reasons.push('隐藏国内节点');
			if (hideInternational && !hideDomestic) reasons.push('隐藏国际节点');
		}
		log.warn('全部节点被过滤条件排除', {
			nodes: proxies.length,
			reasons: reasons.length ? reasons : ['（未能定位具体条件）'],
		});
		throw new AllProxiesFilteredError(
			proxies.length,
			reasons.length ? `当前过滤条件（${reasons.join(' + ')}）排除了全部节点` : null,
		);
	}

	return dedupeAndRenameReserved(activeProxies, reservedNames);
}

module.exports = {
	RESERVED_PROXY_NAMES,
	dedupeAndRenameReserved,
	applyNodeFilters,
	toUpperKeywords,
	filterByExcludeKeywords,
};
