/**
 * Clash 配置组装：节点 → 分组 → 规则 → YAML
 *
 * 拆分明细：
 *   node-filters.js  节点过滤与命名修正
 *   rules.js         规则收口（丢弃指向不存在分组的规则）
 *   dns.js           源订阅 DNS 清理
 *   group-plan.js    分组清单 → 规则参数 / OpenClash 覆盖合并
 *   options.js       转换选项解析
 *   surge.js         Surge 输出
 */

const yaml = require('js-yaml');
const { generateProxyGroups, isDomestic } = require('../groups');
const { ruleManager } = require('../rules');
const { applyNodeFilters } = require('./node-filters');
const { filterRulesByExistingTargets } = require('./rules');
const { sanitizeClashDns } = require('./dns');
const { applyRuleOptionsToGroups, rulePlan } = require('./group-plan');
const { resolveUserConfig, reservedGroupNames } = require('./options');
const { convertToSurge } = require('./surge');
const logger = require('../logger');

const log = logger.create('converter');

/**
 * 输出的固定头部字段。
 *
 * 本服务只做「订阅 → 分组规则」这一段，端口 / 模式 / 控制接口都交给客户端
 * （OpenClash 导入后自己会写）。这里给的是 mihomo 的常规默认值。
 */
const CLASH_HEADER = {
	'mixed-port': 7890,
	'allow-lan': true,
	'bind-address': '*',
	mode: 'rule',
	'log-level': 'info',
	'external-controller': '127.0.0.1:46011',
};

/**
 * 将解析后的代理节点转换为完整的 Clash YAML 配置
 *
 * @param {Array} proxies - 代理节点数组
 * @param {Object} options
 *   - userGroups / nodeFilters / excludeKeywords：覆盖配置文件里的值
 *   - dns：源订阅自带的 dns 段（透传）
 *   - ruleOptions：OpenClash 的 include/exclude 解析结果
 * @returns {{yaml:string, totalNodes:number, filteredNodes:number, groups:Array<{name,type}>}}
 */
function convertToClash(proxies, options = {}) {
	const { dns = null, ruleOptions = {} } = options;

	const { userGroups, nodeFilters, excludeKeywords } = resolveUserConfig(options);
	log.debug('转换入参', {
		in: proxies.length,
		nodeFilters,
		excludeKeywords: excludeKeywords.length,
		userGroups: userGroups.length,
		dns: dns ? '透传源订阅 dns' : '无',
	});

	const activeProxies = applyNodeFilters(
		proxies,
		nodeFilters,
		excludeKeywords,
		reservedGroupNames(userGroups),
	);

	// 生成代理分组
	// 先把 include/exclude 合并进分组开关，否则关掉的规则组会留下孤儿分组
	const groupsInUse = applyRuleOptionsToGroups(userGroups, ruleOptions);
	const proxyGroups = generateProxyGroups(activeProxies, { userGroups: groupsInUse });

	// 生成规则：分组与规则必须用同一份分组清单
	//   - 配置页「删除 / 禁用」的分组没有生成，规则也要一并关掉
	//   - 配置页改了分组名，规则出口要跟着改（否则内核报 proxy not found）
	//   - OpenClash 的 include/exclude 已合并进 groupsInUse
	const plan = rulePlan(groupsInUse);
	const rawRules = ruleManager.generateRules({
		...plan.flags,
		ruleOverrides: plan.overrides,
		groupNames: plan.names,
		extraGroups: plan.extraGroups,
	});
	const rules = filterRulesByExistingTargets(rawRules, proxyGroups);

	const config = { ...CLASH_HEADER };

	// DNS 配置：透传源订阅，但清掉会让内核校验失败的字段
	const safeDns = sanitizeClashDns(dns);
	if (safeDns) config.dns = safeDns;

	config.proxies = activeProxies;
	config['proxy-groups'] = proxyGroups;
	config.rules = rules;

	const yamlStr = yaml.dump(config, {
		lineWidth: -1,
		noRefs: true,
		sortKeys: false,
		quotingType: "'",
		forceQuotes: false,
	});

	// 分组清单只需 name + type：调用方用它算「真实分组数」（排除两个系统条目）
	const summaryGroups = proxyGroups.map(g => ({ name: g.name, type: g.type }));
	// 系统规则展示（不可配置）
	summaryGroups.push({ name: '🏠 本地路由', type: 'system' });
	summaryGroups.push({ name: '🌐 GEOIP 国内直连', type: 'system' });

	log.info('Clash 配置生成完成', {
		totalNodes: proxies.length,
		filteredNodes: activeProxies.length,
		groups: proxyGroups.length,
		rules: rules.length,
		yamlBytes: logger.formatBytes(Buffer.byteLength(yamlStr, 'utf-8')),
		domestic: activeProxies.filter(p => isDomestic(p.name)).length,
	});

	return {
		yaml: yamlStr,
		totalNodes: proxies.length,
		filteredNodes: activeProxies.length,
		groups: summaryGroups,
	};
}

module.exports = { convertToClash, convertToSurge };
