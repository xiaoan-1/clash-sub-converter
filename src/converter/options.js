/**
 * 转换选项解析
 *
 * options 显式传入的优先（脚本 / 单测可按请求覆盖），否则回退到配置文件。
 * Clash 与 Surge 共用，保证两个入口的过滤 / 分组策略一致。
 */

const { BUILTIN_GROUP_NAMES } = require('../groups');
const { ruleManager } = require('../rules');
const { readConfig } = require('../config/model');

/**
 * @param {Object} options
 * @returns {{userGroups:Array, nodeFilters:Object, excludeKeywords:Array}}
 */
function resolveUserConfig(options = {}) {
	const userConfig = readConfig();
	return {
		// 用 length 判断而不是 `||`：空数组是 truthy，会让 `userGroups: []`
		// 覆盖掉配置里的分组开关（表现为「配置页关掉的分组又冒出来」）。
		// 空数组应视为「未指定，走配置」。
		userGroups:
			Array.isArray(options.userGroups) && options.userGroups.length
				? options.userGroups
				: userConfig?.groups || [],
		// nodeFilters / excludeKeywords 用「是否传了」判断，不能用真值判断：
		// `{}`（两个开关都关）与 `[]`（清空关键词）都是调用方的明确意图，
		// 而 `||` 会把它们当成「未指定」而回退到配置，导致
		// 「请求里要求全部节点 / 不排除关键词」被配置里的默认值覆盖。
		nodeFilters:
			options.nodeFilters && typeof options.nodeFilters === 'object'
				? options.nodeFilters
				: userConfig?.nodeFilters || {},
		excludeKeywords: Array.isArray(options.excludeKeywords)
			? options.excludeKeywords
			: userConfig?.excludeKeywords || [],
	};
}

/**
 * 本次实际可能生成的分组名（内置分组 + 配置里的分组 + 规则文件默认名）。
 *
 * 节点与这些名字同名时会被内核解析成分组，节点永远选不中，
 * 因此提前收集起来交给 dedupeAndRenameReserved。
 */
function reservedGroupNames(userGroups) {
	const names = new Set(BUILTIN_GROUP_NAMES);
	for (const g of userGroups || []) {
		if (g && g.name) names.add(String(g.name));
	}
	for (const rc of ruleManager.getAll()) names.add(rc.name);
	return [...names];
}

module.exports = { resolveUserConfig, reservedGroupNames };
