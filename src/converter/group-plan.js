/**
 * 分组清单 → 规则生成参数 / OpenClash 覆盖合并
 *
 * 分组与规则必须基于同一份分组清单，否则会出现：
 *   - 分组被删了，规则还指向它 → 内核拒绝加载整份配置
 *   - 分组改了名，规则出口还是旧名 → 同样 proxy not found
 */

const { normalizeRuleList } = require('../rules/spec');
const logger = require('../logger');

const log = logger.create('converter');

/**
 * 把 OpenClash 的 include/exclude 同步到分组开关。
 *
 * 只能「关」不能「开」：配置页里被禁用的分组不会因为 OpenClash 没提到它而被重新打开。
 * 只在调用方传了 ruleOptions 时生效，避免覆盖配置页里的分组开关。
 */
function applyRuleOptionsToGroups(userGroups, ruleOptions) {
	if (!ruleOptions || !Object.keys(ruleOptions).length) return userGroups;
	return userGroups.map(g => {
		if (!g || !g.ruleId) return g; // 内置分组不参与
		const allow = ruleOptions[g.ruleId];
		if (allow === undefined) return g; // 不在本次覆盖范围内
		return { ...g, enabled: g.enabled !== false && allow !== false };
	});
}

/**
 * @param {Array} userGroups 生效分组清单
 * @returns {{flags:Object, overrides:Object, names:Object, extraGroups:Array}}
 *   flags       哪些规则分组启用（不在清单里的分组不会被生成，规则也一并关掉）
 *   overrides   用户在配置页改过的规则
 *   names       改过名的分组（规则出口必须用新名字）
 *   extraGroups 用户自建的分组定义（不在 resources/rules 里，规则由 overrides 提供）
 */
function rulePlan(userGroups = []) {
	const flags = {};
	const overrides = {};
	const names = {};
	const extraGroups = [];

	for (const g of userGroups) {
		if (!g || !g.ruleId) continue;
		flags[g.ruleId] = g.enabled !== false;
		if (g.name) names[g.ruleId] = g.name;
		if (g.custom) {
			// 自定义分组没有内置规则文件，规则全部来自配置
			extraGroups.push({ id: g.ruleId, name: g.name || g.ruleId, rules: [] });
		}
		if (Array.isArray(g.rules)) {
			try {
				// 配置里的规则可能是结构化对象（配置页）或文本（直接改配置文件）
				overrides[g.ruleId] = normalizeRuleList(g.rules);
			} catch (err) {
				log.warn('分组规则无效，已回退内置规则', { id: g.ruleId, err: err.message });
			}
		}
	}

	return { flags, overrides, names, extraGroups };
}

module.exports = { applyRuleOptionsToGroups, rulePlan };
