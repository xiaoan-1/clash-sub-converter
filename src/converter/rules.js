/**
 * 规则收口：丢弃 target 指向不存在分组的规则
 *
 * mihomo 对 `proxy not found` 是**零容忍**的 —— 一条规则指向已关闭的分组就会
 * 拒绝加载整份配置，用户看到的是「订阅完全不可用」，而配置看起来毫无异常。
 *
 * 分组缺失的典型来源：用户在配置页关掉了某个规则组。分组生成与规则生成各自
 * 判断开关，两边一旦不同步就会漏出悬空 target，因此这里以「实际生成的分组」
 * 为准做最终收口。
 */

const { ruleTargetOf } = require('../rules/spec');
const { RESERVED_PROXY_NAMES } = require('./node-filters');
const logger = require('../logger');

const log = logger.create('converter');

/**
 * @param {string[]} rules     形如 'DOMAIN-SUFFIX,t.me,💬 Telegram'
 * @param {Array} proxyGroups  实际生成的分组
 * @returns {string[]} 过滤后的规则
 */
function filterRulesByExistingTargets(rules, proxyGroups) {
	const valid = new Set([...proxyGroups.map(g => g.name), ...RESERVED_PROXY_NAMES]);

	// 出口由 ruleTargetOf 取（会跳过 no-resolve / src 这类修饰段），
	// 不能简单取最后一个逗号后的内容 —— 那对
	// `IP-CIDR,10.0.0.0/8,DIRECT,no-resolve` 会得出 no-resolve。
	const dropped = [];
	const kept = rules.filter(rule => {
		const text = String(rule);
		const target = ruleTargetOf(text);
		// 判定不出出口（如末段是 no-resolve 的无出口规则）→ 保留
		if (!target || valid.has(target)) return true;
		dropped.push(`${text} → ${target}`);
		return false;
	});

	if (dropped.length) {
		log.warn('规则指向不存在的分组，已移除（否则内核会拒绝加载整份配置）', {
			dropped: dropped.length,
			sample: dropped.slice(0, 5),
		});
	}
	return kept;
}

module.exports = { filterRulesByExistingTargets };
