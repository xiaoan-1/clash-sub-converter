/**
 * Surge 输出（简化版）
 *
 * 与 convertToClash 共用同一套用户配置解析与节点过滤：
 * 过滤 / 分组策略必须与 Clash 输出一致，否则同一个订阅在两个入口会得到
 * 不同的节点集合与分组默认项，用户无从判断哪个才是自己要的。
 */

const { generateProxyGroups } = require('../groups');
const { ruleManager } = require('../rules');
const { resolveUserConfig, reservedGroupNames } = require('./options');
const { applyNodeFilters } = require('./node-filters');
const { filterRulesByExistingTargets } = require('./rules');
const { applyRuleOptionsToGroups, rulePlan } = require('./group-plan');
const logger = require('../logger');

const log = logger.create('converter');

/**
 * 生成单个节点的 Surge [Proxy] 行。
 * @returns {string|null} Surge 不支持该协议时返回 null
 */
function surgeProxyLine(proxy) {
	switch (proxy.type) {
		case 'ss':
			// Surge 原生 ss 语法；早期用 custom + 外部 snippet，既依赖第三方 URL
			// 又与新版本 Surge 不兼容，等于生成一份跑不起来的配置。
			return `${proxy.name} = ss, ${proxy.server}, ${proxy.port}, encrypt-method=${proxy.cipher}, password=${proxy.password}`;
		case 'trojan': {
			let line = `${proxy.name} = trojan, ${proxy.server}, ${proxy.port}, password=${proxy.password}`;
			if (proxy.sni) line += ', sni=' + proxy.sni;
			return line;
		}
		case 'hysteria2': {
			let line = `${proxy.name} = hysteria2, ${proxy.server}, ${proxy.port}, password=${proxy.password || proxy.auth || ''}`;
			if (proxy.sni) line += ', sni=' + proxy.sni;
			if (proxy['skip-cert-verify']) line += ', skip-cert-verify=true';
			return line;
		}
		case 'snell': {
			let line = `${proxy.name} = snell, ${proxy.server}, ${proxy.port}, psk=${proxy.psk}`;
			if (proxy.version) line += ', version=' + proxy.version;
			return line;
		}
		case 'socks5': {
			let line = `${proxy.name} = socks5, ${proxy.server}, ${proxy.port}`;
			if (proxy.username) line += ', username=' + proxy.username;
			if (proxy.password) line += ', password=' + proxy.password;
			if (proxy.tls) line += ', tls=true';
			if (proxy.sni) line += ', sni=' + proxy.sni;
			return line;
		}
		case 'http': {
			let line = `${proxy.name} = http, ${proxy.server}, ${proxy.port}`;
			if (proxy.username) line += ', username=' + proxy.username;
			if (proxy.password) line += ', password=' + proxy.password;
			if (proxy.tls) line += ', tls=true';
			if (proxy.sni) line += ', sni=' + proxy.sni;
			return line;
		}
		default:
			// 只输出语法确定的协议。vmess / vless / ssr / anytls / hysteria(v1) /
			// shadowquic 是 Surge 不支持的；tuic / wireguard 在 Surge 里的写法与
			// Clash 字段并不一一对应（WireGuard 是 section 引用语法），
			// 硬套会生成一份 Surge 加载不了的配置 —— 宁可少节点，也不给坏结果。
			return null;
	}
}

/**
 * @param {Array} proxies 已解析的节点
 * @param {Object} options 同 convertToClash
 * @returns {string} Surge 配置文本
 */
function convertToSurge(proxies, options = {}) {
	const { userGroups, nodeFilters, excludeKeywords } = resolveUserConfig(options);
	const activeProxies = applyNodeFilters(
		proxies,
		nodeFilters,
		excludeKeywords,
		reservedGroupNames(userGroups),
	);

	const lines = [];
	lines.push('#!name = ' + (options.name || 'Clash 订阅'));
	lines.push('');
	lines.push('[General]');
	lines.push('loglevel = notify');
	lines.push(
		'skip-proxy = 127.0.0.1, 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 100.64.0.0/10, localhost, *.local',
	);
	lines.push('dns-server = 223.5.5.5, 119.29.29.29');
	lines.push('');

	lines.push('[Proxy]');
	// 只收集真正写入 [Proxy] 的节点：Surge 不支持的协议被跳过，
	// 若分组仍引用它们会产生悬空引用，Surge 会因未知代理名报错。
	const surgeProxies = [];
	const skippedTypes = {};
	for (const proxy of activeProxies) {
		const line = surgeProxyLine(proxy);
		if (!line) {
			skippedTypes[proxy.type] = (skippedTypes[proxy.type] || 0) + 1;
			continue;
		}
		lines.push(line);
		surgeProxies.push(proxy);
	}
	if (Object.keys(skippedTypes).length) {
		// 不静默：用户看到「节点少了一大半」时，日志里能直接找到原因
		log.warn('Surge 不支持的协议已跳过', {
			skipped: skippedTypes,
			kept: surgeProxies.length,
			total: activeProxies.length,
		});
	}
	lines.push('');

	lines.push('[Proxy Group]');
	// 与 convertToClash 一致：先合并 include/exclude，避免孤儿分组
	const groupsInUse = applyRuleOptionsToGroups(userGroups, options.ruleOptions);
	const groups = generateProxyGroups(surgeProxies, {
		...(options.proxyGroupOptions || {}),
		userGroups: groupsInUse,
	});
	for (const group of groups) {
		const proxyList = group.proxies.join(', ');
		if (group.type === 'select') {
			lines.push(`${group.name} = select, ${proxyList}`);
		} else if (group.type === 'url-test') {
			lines.push(
				`${group.name} = url-test, ${proxyList}, url=${group.url || 'http://www.gstatic.com/generate_204'}, interval=${group.interval || 300}`,
			);
		}
	}
	lines.push('');

	lines.push('[Rule]');
	const plan = rulePlan(groupsInUse);
	const rawRules = ruleManager.generateRules({
		...(options.ruleOptions && options.ruleOptions.customRules
			? { customRules: options.ruleOptions.customRules }
			: {}),
		...plan.flags,
		ruleOverrides: plan.overrides,
		groupNames: plan.names,
		extraGroups: plan.extraGroups,
	});
	// 与 Clash 输出同一套收口：规则不能指向未生成的分组，
	// 否则 Surge 会因为未知代理名而报错（等同于内核拒绝加载）。
	const rules = filterRulesByExistingTargets(rawRules, groups).map(rule =>
		// Surge 的兜底规则是 FINAL，MATCH 是 Clash 的写法
		/^MATCH,/i.test(rule) ? rule.replace(/^MATCH,/i, 'FINAL,') : rule,
	);
	for (const rule of rules) lines.push(rule);

	return lines.join('\n');
}

module.exports = { convertToSurge };
